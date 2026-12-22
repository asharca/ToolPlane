import "server-only";
import type { Deployment } from "@prisma/client";
import { db } from "@/lib/db";
import {
  runMcpDeploymentCall,
  type McpDeploymentLease,
} from "@/lib/workspace/mcp-operation";
import { mcpDefinitionChecksum } from "@/lib/process/mcp-definition";
import { liveMcpRuntimeSnapshot, startProcess } from "@/lib/process/supervisor";
import { mcpRpc } from "@/lib/process/mcp-client";
import type { McpRpcOptions } from "@/lib/process/mcp-client";
import { redactMcpToolCatalogResult } from "@/lib/process/mcp-tool-catalog";
import type { McpToolDefinition } from "@/lib/process/mcp-tool-catalog";
import { mcpHeaderSecrets } from "@/lib/process/mcp-header-secrets";
import {
  assertAssistantRemoteDeployment,
  remoteMcpConnectionIdentity,
} from "./classification";
import { resolveMcpConnectionSpawnSpec } from "@/lib/process/mcp-credentials";
import {
  readSessionToolCatalog,
  storeSessionToolCatalog,
  type SessionToolCatalogIdentity,
} from "@/lib/process/session-mcp-tool-catalog";
import type { SpawnSpec } from "@/lib/process/spawn-spec";

export type PinnedRemoteMcpContext = {
  workspaceId: string;
  deploymentId: string;
  definitionChecksum: string;
};

/** The tools/call dispatch boundary was never reached; no remote effect is possible. */
export class McpToolNotDispatchedError extends Error {
  constructor(cause: unknown) {
    super(
      cause instanceof Error
        ? cause.message
        : "Remote MCP call refused before dispatch",
      { cause },
    );
    this.name = "McpToolNotDispatchedError";
  }
}

type RemoteSpec = Extract<SpawnSpec, { kind: "remote" }>;
type PinnedConnection = {
  deployment: Deployment;
  spec: RemoteSpec;
  secrets: string[];
};

async function resolvePinnedSpec(
  context: PinnedRemoteMcpContext,
): Promise<RemoteSpec> {
  const { spec } = await resolveMcpConnectionSpawnSpec({
    ...context,
    expectedDefinitionChecksum: context.definitionChecksum,
  });
  if (spec.kind !== "remote") throw new Error("ASSISTANT_REMOTE_MCP_REQUIRED");
  return spec;
}

async function startPinnedConnection(
  lease: McpDeploymentLease,
  context: PinnedRemoteMcpContext,
  spec: RemoteSpec,
) {
  const live = liveMcpRuntimeSnapshot(context.deploymentId);
  // A rotated OAuth token replaces the bridge that calls may still be using.
  if (
    live &&
    live.remoteConnectionIdentity !== remoteMcpConnectionIdentity(spec)
  )
    await lease.drainCalls();
  await startProcess(context.deploymentId, spec, {
    workspaceId: context.workspaceId,
  });
}

async function connectPinnedRemote(
  lease: McpDeploymentLease,
  context: PinnedRemoteMcpContext,
): Promise<PinnedConnection> {
  const deployment = await db.deployment.findFirst({
    where: { id: context.deploymentId, workspaceId: context.workspaceId },
  });
  if (
    !deployment ||
    mcpDefinitionChecksum(deployment) !== context.definitionChecksum
  )
    throw new Error("MCP_DEFINITION_CHANGED");
  assertAssistantRemoteDeployment(deployment);
  const spec = await resolvePinnedSpec(context);
  const identity = remoteMcpConnectionIdentity(spec);
  const before = liveMcpRuntimeSnapshot(deployment.id);
  if (!spec.oauth && before && before.remoteConnectionIdentity !== identity)
    throw new Error("MCP_CONNECTION_RESTART_REQUIRED");
  await startPinnedConnection(lease, context, spec);
  if (
    liveMcpRuntimeSnapshot(deployment.id)?.remoteConnectionIdentity !== identity
  )
    throw new Error("MCP_CONNECTION_UNAVAILABLE");
  return { deployment, spec, secrets: mcpHeaderSecrets(spec.headers) };
}

async function runPinnedRemoteCall<P, T>(
  context: PinnedRemoteMcpContext,
  prepare: (lease: McpDeploymentLease) => Promise<P>,
  call: (prepared: P) => Promise<T>,
): Promise<T> {
  const result = await runMcpDeploymentCall(
    context.workspaceId,
    context.deploymentId,
    prepare,
    call,
  );
  if (!result.accepted) throw new Error("MCP_CONNECTION_UNAVAILABLE");
  return result.value;
}

/** Listings are per endpoint and credential, so rotation never reuses one. */
function pinnedCatalogIdentity(
  context: PinnedRemoteMcpContext,
  spec: RemoteSpec,
): SessionToolCatalogIdentity {
  return {
    deploymentId: context.deploymentId,
    definitionChecksum: context.definitionChecksum,
    runtimeImageDigest: null,
    runtimeFilesChecksum: null,
    spec,
    inAgentSandbox: false,
  };
}

async function readPinnedRemoteToolCatalog(
  context: PinnedRemoteMcpContext,
  { spec, secrets }: PinnedConnection,
  options: McpRpcOptions,
): Promise<McpToolDefinition[]> {
  const { deploymentId } = context;
  const tools: unknown[] = [];
  const seenCursors = new Set<string>();
  const runtime = liveMcpRuntimeSnapshot(deploymentId);
  if (!runtime) throw new Error("MCP_CONNECTION_UNAVAILABLE");
  const deadline = Date.now() + 15_000;
  let remainingBytes = 4_000_000;
  let cursor: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    options.signal?.throwIfAborted();
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw new Error("MCP_CATALOG_LIMIT_EXCEEDED");
    let responseBytes = 0;
    const result = await mcpRpc(
      deploymentId,
      "tools/list",
      cursor === undefined ? {} : { cursor },
      Math.min(5_000, remainingMs),
      {
        ...options,
        maxResponseBytes: Math.min(
          options.maxResponseBytes ?? remainingBytes,
          remainingBytes,
        ),
        onResponseBytes: (bytes) => {
          responseBytes = bytes;
          options.onResponseBytes?.(bytes);
        },
      },
    );
    const after = liveMcpRuntimeSnapshot(deploymentId);
    if (
      !after ||
      after.generation !== runtime.generation ||
      after.port !== runtime.port ||
      after.remoteConnectionIdentity !== runtime.remoteConnectionIdentity
    )
      throw new Error("MCP_CONNECTION_RESTART_REQUIRED");
    if (!result || !Array.isArray(result.tools))
      throw new Error("MCP_CATALOG_INVALID");
    remainingBytes -=
      responseBytes || Buffer.byteLength(JSON.stringify(result), "utf8");
    if (remainingBytes < 0 || result.tools.length > 1_000 - tools.length) {
      throw new Error("MCP_CATALOG_LIMIT_EXCEEDED");
    }
    tools.push(...result.tools);
    if (result.nextCursor === undefined) {
      const catalog = redactMcpToolCatalogResult(tools, secrets);
      if (!catalog.ok) throw new Error("MCP_CATALOG_INVALID");
      storeSessionToolCatalog(
        pinnedCatalogIdentity(context, spec),
        catalog.tools,
      );
      return catalog.tools;
    }
    const nextCursor = result.nextCursor;
    if (
      typeof nextCursor !== "string" ||
      !nextCursor ||
      nextCursor.length > 4_000 ||
      seenCursors.has(nextCursor)
    )
      throw new Error("MCP_CATALOG_PAGINATION_INVALID");
    if (page === 9 || tools.length >= 1_000 || remainingBytes === 0) {
      throw new Error("MCP_CATALOG_LIMIT_EXCEEDED");
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  throw new Error("MCP_CATALOG_LIMIT_EXCEEDED");
}

/** Protocol discovery only: no tool invocation and no grant widening. */
export async function listPinnedRemoteMcpTools(
  context: PinnedRemoteMcpContext,
  options: McpRpcOptions = {},
) {
  return runPinnedRemoteCall(
    context,
    (lease) => connectPinnedRemote(lease, context),
    (connection) =>
      readPinnedRemoteToolCatalog(context, connection, {
        ...options,
        callbackContext: context,
      }),
  );
}

/** Explicit approved tool invocation against the checked live remote launch, never a stdio gateway. */
export async function callPinnedRemoteMcpTool(
  context: PinnedRemoteMcpContext,
  name: string,
  args: Record<string, unknown>,
  approvedToolNames: readonly string[],
  options: McpRpcOptions = {},
  beforeCall?: () => Promise<void>,
): Promise<Record<string, unknown> | null> {
  let dispatched = false;
  try {
    return await runPinnedRemoteCall(
      context,
      async (lease) => {
        const connection = await connectPinnedRemote(lease, context);
        const { deployment } = connection;
        if (
          !approvedToolNames.includes(name) ||
          (deployment.mcpToolExposure === "allowlist" &&
            !deployment.mcpAllowedTools.includes(name))
        )
          throw new Error("MCP_TOOL_FORBIDDEN");
        // The turn listed this connection's tools before the model saw them.
        const tools =
          (await readSessionToolCatalog(
            pinnedCatalogIdentity(context, connection.spec),
          )) ??
          (await readPinnedRemoteToolCatalog(context, connection, {
            ...options,
            // The listing belongs to the connection, not to one end user.
            upstreamAuthorization: undefined,
            callbackContext: context,
          }));
        if (!tools.some((tool) => tool.name === name))
          throw new Error("MCP_TOOL_UNAVAILABLE");
        const live = await db.deployment.findFirst({
          where: { id: deployment.id, workspaceId: context.workspaceId },
        });
        if (
          !live ||
          mcpDefinitionChecksum(live) !== context.definitionChecksum ||
          (live.mcpToolExposure === "allowlist" &&
            !live.mcpAllowedTools.includes(name))
        )
          throw new Error("MCP_GRANT_REVOKED");
        const spec = await resolvePinnedSpec(context);
        if (spec.oauth) await startPinnedConnection(lease, context, spec);
        if (
          liveMcpRuntimeSnapshot(live.id)?.remoteConnectionIdentity !==
          remoteMcpConnectionIdentity(spec)
        )
          throw new Error("MCP_CONNECTION_RESTART_REQUIRED");
        await beforeCall?.();
        options.signal?.throwIfAborted();
        return { deploymentId: live.id, timeoutMs: spec.timeoutMs };
      },
      ({ deploymentId, timeoutMs }) => {
        dispatched = true;
        return mcpRpc(
          deploymentId,
          "tools/call",
          { name, arguments: args },
          timeoutMs,
          {
            ...options,
            callbackContext: {
              deploymentId,
              workspaceId: context.workspaceId,
            },
          },
        );
      },
    );
  } catch (error) {
    if (!dispatched) throw new McpToolNotDispatchedError(error);
    throw error;
  }
}
