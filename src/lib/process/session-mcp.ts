import type { AgentRuntimeTokenPayload } from "@/lib/agents/runtime-access";
import "server-only";
import { createHash } from "node:crypto";
import { db } from "@/lib/db";
import { AgentRevisionConfigSchema } from "@/lib/agents/revision-types";
import { assertMarketReleasesExecutable } from "@/lib/pi-packages/revocation";
import { assertAgentEnvironmentCredentialReferences } from "@/lib/agents/environment-credentials";
import { assertRuntimeOwner } from "@/lib/runtime/ownership-state";
import { resolveMcpConnectionSpawnSpec } from "./mcp-credentials";
import {
  mcpDefinitionChecksum,
  assertSessionMcpRecipePinned,
  mcpRuntimeFilesChecksum,
  mcpRuntimeFilesIdentity,
  mcpRunsInAgentSandbox,
} from "./mcp-definition";
import { agentSandboxWorkspaceArgs } from "./sandbox";
import {
  dockerSandboxRuntimeUser,
  sandboxVolumeName,
} from "@/lib/sandboxes/runtime";
import { ensureAgentConversationSandbox } from "@/lib/agents/conversation-sandbox";
import {
  startProcess,
  stopProcess,
  liveMcpRuntimeSnapshot,
  mcpRuntimeCredentialIdentity,
} from "./supervisor";
import { listMcpTools, mcpRpc } from "./mcp-client";
import {
  readSessionToolCatalog,
  storeSessionToolCatalog,
  type SessionToolCatalogIdentity,
} from "./session-mcp-tool-catalog";
import { mcpToolCallDeadlineMs } from "./mcp-tool-timeout";
import {
  sessionMcpPackageLaunch,
  validateSessionMcpRuntimeImage,
} from "./mcp-runtime-image";
import { remoteMcpConnectionIdentity } from "@/lib/remote-mcp/classification";
import {
  runMcpDeploymentCall,
  type McpDeploymentLease,
} from "@/lib/workspace/mcp-operation";
import {
  sessionEndUserHeaders,
  sessionExternalAllowedDeploymentIds,
} from "@/lib/external-apps/mcp-identity";
import type { SessionMcpContext } from "./session-mcp-context";

export type { SessionMcpContext } from "./session-mcp-context";

/** Stable across executor recovery, but never shared across execution sessions. */
export function sessionMcpProcessId(
  context: SessionMcpContext,
  deploymentId: string,
  inAgentSandbox = false,
): string {
  if (Boolean(context.conversationId) === Boolean(context.a2aContextId))
    throw new Error("MCP_SESSION_REQUIRED");
  return `session-mcp-${createHash("sha256")
    .update(
      JSON.stringify([
        context.workspaceId,
        context.agentId,
        context.agentRevisionId,
        context.conversationId ?? null,
        context.a2aContextId ?? null,
        deploymentId,
        ...(inAgentSandbox ? ["agent-sandbox"] : []),
      ]),
    )
    .digest("hex")}`;
}

async function authorizeSession(context: SessionMcpContext, stopping = false) {
  assertRuntimeOwner(stopping);
  if (Boolean(context.conversationId) === Boolean(context.a2aContextId))
    throw new Error("MCP_SESSION_REQUIRED");
  const sessionWhere = {
    agentId: context.agentId,
    agentRevisionId: context.agentRevisionId,
    legacyRevisionUnresolved: false,
  };
  const [agent, session, revision] = await Promise.all([
    db.agent.findFirst({
      where: {
        id: context.agentId,
        workspaceId: context.workspaceId,
        ...(stopping
          ? {}
          : {
              retiredAt: null,
              runtimeKind: { in: ["pi-sdk"] },
              workspace: { status: "active" },
            }),
      },
      select: { id: true, runtimeKind: true },
    }),
    context.conversationId
      ? db.conversation.findFirst({
          where: { ...sessionWhere, id: context.conversationId },
          select: { id: true },
        })
      : db.a2AContext.findFirst({
          where: {
            ...sessionWhere,
            id: context.a2aContextId,
            workspaceId: context.workspaceId,
            ...(stopping ? {} : { expiresAt: { gt: new Date() } }),
          },
          select: { id: true },
        }),
    db.agentRevision.findFirst({
      where: { id: context.agentRevisionId, agentId: context.agentId },
      select: { config: true },
    }),
  ]);
  if (!agent || !session) throw new Error("MCP_SESSION_FORBIDDEN");
  if (!revision) throw new Error("MCP_REVISION_FORBIDDEN");
  const config = AgentRevisionConfigSchema.parse(revision.config);
  if (!stopping && config.runtimeKind !== agent.runtimeKind)
    throw new Error("MCP_REVISION_FORBIDDEN");
  if (!stopping) {
    await Promise.all([
      assertMarketReleasesExecutable(
        db,
        config.packages.map((entry) => entry.releaseId),
      ),
      assertAgentEnvironmentCredentialReferences(
        db,
        context.workspaceId,
        context.agentId,
        config.environment.credentialReferences,
      ),
    ]);
  }
  return config;
}

async function authorizeSessionMcpRequest(
  context: SessionMcpContext,
  deploymentId: string,
  requireToolGrant = true,
  requestedToolName?: string,
) {
  const [revision, binding, deployment, runtimeFilesChecksum] =
    await Promise.all([
      authorizeSession(context),
      db.agentServer.findUnique({
        where: {
          agentId_deploymentId: { agentId: context.agentId, deploymentId },
        },
      }),
      db.deployment.findFirst({
        where: { id: deploymentId, workspaceId: context.workspaceId },
      }),
      mcpRuntimeFilesChecksum(db, deploymentId),
    ]);
  const grant = revision.mcpGrants.find(
    (entry) => entry.deploymentId === deploymentId,
  );
  if (!grant || !binding || !deployment) throw new Error("MCP_GRANT_REVOKED");
  if (grant.definitionChecksum !== mcpDefinitionChecksum(deployment))
    throw new Error("MCP_DEFINITION_CHANGED");
  if (grant.runtimeFilesChecksum !== runtimeFilesChecksum)
    throw new Error("MCP_RUNTIME_FILES_CHANGED");
  const hasRuntimeConfigFiles =
    runtimeFilesChecksum !== mcpRuntimeFilesIdentity([]);
  const allowed = new Set(
    grant.allowedToolNames.filter(
      (name) =>
        binding.allowedToolNames.includes(name) &&
        (deployment.mcpToolExposure !== "allowlist" ||
          deployment.mcpAllowedTools.includes(name)),
    ),
  );
  if (
    (requireToolGrant && allowed.size === 0) ||
    (requestedToolName !== undefined && !allowed.has(requestedToolName))
  )
    throw new Error("MCP_TOOL_FORBIDDEN");
  const { spec } = await resolveMcpConnectionSpawnSpec({
    workspaceId: context.workspaceId,
    deploymentId,
    expectedDefinitionChecksum: grant.definitionChecksum,
  });
  if (
    spec.kind !== "remote" &&
    (spec.kind !== "bridge" ||
      spec.command !== "docker" ||
      spec.args[0] !== "run")
  )
    throw new Error("MCP_SESSION_RECIPE_UNSUPPORTED");
  const inAgentSandbox =
    spec.kind === "bridge" && mcpRunsInAgentSandbox(deployment);
  return {
    revision,
    grant,
    deployment,
    hasRuntimeConfigFiles,
    allowed,
    spec,
    inAgentSandbox,
    toolDeadlineMs: mcpToolCallDeadlineMs(revision, deploymentId),
  };
}

type AuthorizedSessionMcp = Awaited<
  ReturnType<typeof authorizeSessionMcpRequest>
>;

async function resolveSessionMcp(
  lease: McpDeploymentLease,
  context: SessionMcpContext,
  deploymentId: string,
  requireToolGrant = true,
  requestedToolName?: string,
  authorized?: AuthorizedSessionMcp,
) {
  const {
    grant,
    deployment,
    hasRuntimeConfigFiles,
    allowed,
    spec,
    inAgentSandbox,
    toolDeadlineMs,
  } =
    authorized ??
    (await authorizeSessionMcpRequest(
      context,
      deploymentId,
      requireToolGrant,
      requestedToolName,
    ));
  if (spec.kind === "bridge") {
    assertSessionMcpRecipePinned(deployment);
    if (!grant.runtimeImageDigest)
      throw new Error("MCP_IMMUTABLE_IMAGE_REQUIRED");
    await validateSessionMcpRuntimeImage(
      grant.runtimeImageDigest,
      grant.definitionChecksum,
    );
    const imageIndex = spec.image ? spec.args.indexOf(spec.image) : -1;
    if (imageIndex < 0) throw new Error("MCP_SESSION_RECIPE_UNSUPPORTED");
    spec.args[imageIndex] = grant.runtimeImageDigest;
    spec.image = grant.runtimeImageDigest;
    const launch = sessionMcpPackageLaunch(deployment);
    if (launch)
      spec.args.splice(
        imageIndex + 1,
        spec.args.length - imageIndex - 1,
        ...launch.args,
      );
    if (inAgentSandbox) {
      const sandbox = await ensureAgentConversationSandbox({
        workspaceId: context.workspaceId,
        agentId: context.agentId,
        conversationId: context.conversationId,
        contextId: context.a2aContextId,
      });
      if (sandbox.readOnly) throw new Error("MCP_SANDBOX_UNAVAILABLE");
      spec.args = agentSandboxWorkspaceArgs(
        spec.args,
        imageIndex,
        {
          sandboxId: sandbox.sandboxId,
          volume: sandboxVolumeName(sandbox.sandboxId),
          user: await dockerSandboxRuntimeUser(sandbox.sandboxId),
          workspaceRoot: sandbox.workspaceRoot,
        },
        hasRuntimeConfigFiles && spec.configWorkingDirectory === true,
      );
    }
  }
  const processId =
    spec.kind === "remote"
      ? deploymentId
      : sessionMcpProcessId(context, deploymentId, inAgentSandbox);
  if (spec.kind === "bridge") {
    // Placement is a live deployment setting: retire the sidecar from the other
    // placement so a toggle takes effect on the next request.
    const otherPlacement = sessionMcpProcessId(
      context,
      deploymentId,
      !inAgentSandbox,
    );
    if (liveMcpRuntimeSnapshot(otherPlacement)) {
      await lease.drainCalls();
      await stopProcess(otherPlacement);
    }
  }
  const credentialIdentity = mcpRuntimeCredentialIdentity(spec);
  // Starting replaces a live connection whose OAuth token rotated.
  const live = liveMcpRuntimeSnapshot(processId);
  if (live && live.credentialIdentity !== credentialIdentity)
    await lease.drainCalls();
  await startProcess(processId, spec, {
    workspaceId: context.workspaceId,
    configSourceDeploymentId: deploymentId,
    expectedConfigChecksum: grant.runtimeFilesChecksum,
  });
  // startProcess is idempotent: a surviving process must not keep using rotated
  // or removed secrets under a freshly authorized session request.
  const snapshot = liveMcpRuntimeSnapshot(processId);
  if (snapshot?.credentialIdentity !== credentialIdentity)
    throw new Error("MCP_CONNECTION_RESTART_REQUIRED");
  if (
    spec.kind === "remote" &&
    snapshot?.remoteConnectionIdentity !== remoteMcpConnectionIdentity(spec)
  )
    throw new Error("MCP_CONNECTION_RESTART_REQUIRED");
  return {
    allowed,
    processId,
    spec,
    inAgentSandbox,
    toolDeadlineMs,
  };
}

async function recheckSessionMcpBeforeEffect(
  lease: McpDeploymentLease,
  context: SessionMcpContext,
  deploymentId: string,
  requestedToolName: string,
  previous: Awaited<ReturnType<typeof resolveSessionMcp>>,
) {
  const verified = await authorizeSessionMcpRequest(
    context,
    deploymentId,
    true,
    requestedToolName,
  );
  if (verified.inAgentSandbox !== previous.inAgentSandbox) {
    return resolveSessionMcp(
      lease,
      context,
      deploymentId,
      true,
      requestedToolName,
    );
  }
  const expectedProcessId =
    verified.spec.kind === "remote"
      ? deploymentId
      : sessionMcpProcessId(context, deploymentId, verified.inAgentSandbox);
  if (expectedProcessId !== previous.processId) {
    return resolveSessionMcp(
      lease,
      context,
      deploymentId,
      true,
      requestedToolName,
    );
  }
  const snapshot = liveMcpRuntimeSnapshot(expectedProcessId);
  if (!snapshot) {
    return resolveSessionMcp(
      lease,
      context,
      deploymentId,
      true,
      requestedToolName,
    );
  }
  if (
    snapshot.credentialIdentity !== mcpRuntimeCredentialIdentity(verified.spec)
  )
    throw new Error("MCP_CONNECTION_RESTART_REQUIRED");
  if (
    verified.spec.kind === "remote" &&
    snapshot.remoteConnectionIdentity !==
      remoteMcpConnectionIdentity(verified.spec)
  )
    throw new Error("MCP_CONNECTION_RESTART_REQUIRED");
  return {
    processId: expectedProcessId,
    toolDeadlineMs: verified.toolDeadlineMs,
  };
}

async function runSessionMcpCall<P, T>(
  context: SessionMcpContext,
  deploymentId: string,
  prepare: (lease: McpDeploymentLease) => Promise<P>,
  call: (prepared: P) => Promise<T>,
): Promise<T> {
  const result = await runMcpDeploymentCall(
    context.workspaceId,
    deploymentId,
    prepare,
    call,
  );
  if (!result.accepted) throw new Error("MCP_SESSION_FORBIDDEN");
  return result.value;
}

function sessionToolCatalogIdentity(
  deploymentId: string,
  authorized: AuthorizedSessionMcp,
): SessionToolCatalogIdentity | undefined {
  const { grant, spec, inAgentSandbox } = authorized;
  if (spec.kind === "bridge" && !grant.runtimeImageDigest) return undefined;
  return {
    deploymentId,
    definitionChecksum: grant.definitionChecksum,
    runtimeImageDigest:
      spec.kind === "bridge" ? (grant.runtimeImageDigest ?? null) : null,
    runtimeFilesChecksum: grant.runtimeFilesChecksum,
    spec,
    inAgentSandbox,
  };
}

/**
 * Lists through the server's initialized primary process. Discovery needs no
 * client callbacks, so it must not pay for a fresh per-request MCP process.
 */
async function listLiveSessionTools(
  processId: string,
  identity: SessionToolCatalogIdentity | undefined,
  persistCatalog: boolean,
  deploymentId?: string,
) {
  const tools = await listMcpTools(processId, {
    persistCatalog,
    ...(deploymentId ? { deploymentId } : {}),
  });
  if (identity) storeSessionToolCatalog(identity, tools);
  return tools;
}

function listAuthorizedLiveTools(
  context: SessionMcpContext,
  deploymentId: string,
) {
  return runSessionMcpCall(
    context,
    deploymentId,
    async (lease) => {
      const authorized = await authorizeSessionMcpRequest(
        context,
        deploymentId,
      );
      const runtime = await resolveSessionMcp(
        lease,
        context,
        deploymentId,
        true,
        undefined,
        authorized,
      );
      return { authorized, processId: runtime.processId };
    },
    async ({ authorized, processId }) => {
      const tools = await listLiveSessionTools(
        processId,
        sessionToolCatalogIdentity(deploymentId, authorized),
        // A shared remote connection is the deployment itself: keep its catalog
        // current so grant sync can publish the next revision.
        processId === deploymentId,
        deploymentId,
      );
      return tools.filter((tool) => authorized.allowed.has(tool.name));
    },
  );
}

const REMOTE_CATALOG_REFRESH_MS = 5 * 60_000;
const remoteCatalogRefreshes = new Map<string, number>();

/**
 * A remote server can change its tools under the same definition, so a cached
 * listing is refreshed after the session starts, at most once per interval.
 */
function refreshRemoteSessionTools(
  context: SessionMcpContext,
  deploymentId: string,
) {
  const last = remoteCatalogRefreshes.get(deploymentId);
  if (last !== undefined && Date.now() - last < REMOTE_CATALOG_REFRESH_MS)
    return;
  remoteCatalogRefreshes.set(deploymentId, Date.now());
  void listAuthorizedLiveTools(context, deploymentId).catch(() =>
    remoteCatalogRefreshes.delete(deploymentId),
  );
}

/** Discovery is protocol evidence only; it never invokes any business tool. */
export async function listSessionMcpTools(
  context: SessionMcpContext,
  deploymentId: string,
) {
  // A cached listing is a read: it never queues behind another session's tool
  // call on the same deployment.
  const authorized = await authorizeSessionMcpRequest(context, deploymentId);
  const identity = sessionToolCatalogIdentity(deploymentId, authorized);
  const cached = identity && (await readSessionToolCatalog(identity));
  if (cached) {
    // A starting or stopped server never blocks discovery; the session's
    // first tool call waits for its start in the deployment queue.
    if (authorized.spec.kind === "remote")
      refreshRemoteSessionTools(context, deploymentId);
    else if (
      !liveMcpRuntimeSnapshot(
        sessionMcpProcessId(context, deploymentId, authorized.inAgentSandbox),
      )
    )
      void warmSessionMcp(context, deploymentId).catch(() => undefined);
    return cached.filter((tool) => authorized.allowed.has(tool.name));
  }
  return listAuthorizedLiveTools(context, deploymentId);
}

/** Pre-start an authorized session MCP server in parallel with Pi startup. */
export async function warmSessionMcp(
  context: SessionMcpContext,
  deploymentId: string,
  detachedOnly = false,
): Promise<void> {
  await runSessionMcpCall(
    context,
    deploymentId,
    async (lease) => {
      const authorized = await authorizeSessionMcpRequest(
        context,
        deploymentId,
      );
      // An agent-sandbox placement mounts the session sandbox admission creates.
      if (detachedOnly && authorized.inAgentSandbox) return;
      await resolveSessionMcp(
        lease,
        context,
        deploymentId,
        true,
        undefined,
        authorized,
      );
    },
    async () => undefined,
  );
}

/**
 * Starts every MCP server the session's revision grants. Before sandbox
 * admission only servers that do not mount the session sandbox can start.
 */
export async function warmRevisionSessionMcps(
  context: SessionMcpContext,
  detachedOnly = false,
): Promise<void> {
  const revision = await db.agentRevision.findFirst({
    where: { id: context.agentRevisionId, agentId: context.agentId },
    select: { config: true },
  });
  if (!revision) return;
  const { mcpGrants } = AgentRevisionConfigSchema.parse(revision.config);
  const allowedIds = await sessionExternalAllowedDeploymentIds(
    context,
    mcpGrants.map((grant) => grant.deploymentId),
  );
  const activeGrants = allowedIds
    ? mcpGrants.filter((grant) => allowedIds.includes(grant.deploymentId))
    : mcpGrants;
  await Promise.allSettled(
    activeGrants.map((grant) =>
      warmSessionMcp(context, grant.deploymentId, detachedOnly),
    ),
  );
}

export async function callSessionMcpTool(
  context: SessionMcpContext,
  deploymentId: string,
  name: string,
  args: Record<string, unknown>,
  callbacks?: { token: AgentRuntimeTokenPayload; signal: AbortSignal },
) {
  return runSessionMcpCall(
    context,
    deploymentId,
    async (lease) => {
      const authorized = await authorizeSessionMcpRequest(
        context,
        deploymentId,
        true,
        name,
      );
      const runtime = await resolveSessionMcp(
        lease,
        context,
        deploymentId,
        true,
        name,
        authorized,
      );
      const identity = sessionToolCatalogIdentity(deploymentId, authorized);
      const tools =
        (identity && (await readSessionToolCatalog(identity))) ??
        (await listLiveSessionTools(
          runtime.processId,
          identity,
          false,
          deploymentId,
        ));
      if (!tools.some((tool) => tool.name === name))
        throw new Error("MCP_TOOL_UNAVAILABLE");
      const upstreamHeaders = await sessionEndUserHeaders(
        context,
        authorized.deployment,
      );
      const fresh = await recheckSessionMcpBeforeEffect(
        lease,
        context,
        deploymentId,
        name,
        runtime,
      );
      return { ...fresh, upstreamHeaders };
    },
    async (runtime) => {
      const result = await mcpRpc(
        runtime.processId,
        "tools/call",
        { name, arguments: args },
        runtime.toolDeadlineMs,
        {
          deploymentId,
          ...(runtime.upstreamHeaders
            ? { upstreamHeaders: runtime.upstreamHeaders }
            : {}),
          signal: callbacks?.signal,
          callbackContext: {
            deploymentId,
            workspaceId: context.workspaceId,
            session: context,
            token: callbacks?.token,
          },
        },
      );
      if (!result) throw new Error("MCP_TOOL_EXECUTION_UNKNOWN");
      return result;
    },
  );
}

/** Explicit composer reads only; this is not an arbitrary JSON-RPC gateway. */
export async function sessionMcpRequest(
  context: SessionMcpContext,
  deploymentId: string,
  method: string,
  params?: Record<string, unknown>,
) {
  if (
    ![
      "prompts/list",
      "prompts/get",
      "resources/list",
      "resources/templates/list",
      "resources/read",
    ].includes(method)
  )
    throw new Error("MCP_METHOD_FORBIDDEN");
  return runSessionMcpCall(
    context,
    deploymentId,
    async (lease) => {
      const authorized = await authorizeSessionMcpRequest(
        context,
        deploymentId,
        false,
      );
      const upstreamHeaders = await sessionEndUserHeaders(
        context,
        authorized.deployment,
      );
      const runtime = await resolveSessionMcp(
        lease,
        context,
        deploymentId,
        false,
        undefined,
        authorized,
      );
      return { ...runtime, upstreamHeaders };
    },
    async (runtime) => {
      const result = await mcpRpc(
        runtime.processId,
        method,
        params,
        runtime.toolDeadlineMs,
        {
          deploymentId,
          ...(runtime.upstreamHeaders
            ? { upstreamHeaders: runtime.upstreamHeaders }
            : {}),
          callbackContext: {
            deploymentId,
            workspaceId: context.workspaceId,
            session: context,
          },
        },
      );
      if (!result) throw new Error("MCP_RESOURCE_UNAVAILABLE");
      return result;
    },
  );
}

/** Stop sidecars only. Session work volumes and user files remain untouched. */
export async function stopSessionMcp(
  context: SessionMcpContext,
): Promise<void> {
  const revision = await authorizeSession(context, true);
  await Promise.all(
    revision.mcpGrants.flatMap((grant) =>
      [false, true].map((inAgentSandbox) =>
        stopProcess(
          sessionMcpProcessId(context, grant.deploymentId, inAgentSandbox),
        ),
      ),
    ),
  );
}
