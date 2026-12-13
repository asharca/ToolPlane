import "server-only";
import { randomUUID } from "node:crypto";
import type {
  A2AContext,
  A2AEntryBinding,
  Conversation,
  Deployment,
  Prisma,
  Sandbox,
} from "@prisma/client";
import { db } from "@/lib/db";
import { getAgentSandboxAutoStopSettings } from "@/lib/admin/settings";
import {
  assertRuntimeOwner,
  trackRuntimeOperation,
} from "@/lib/runtime/ownership-state";
import {
  allowProcessRestart,
  killProcess,
  liveStatus,
  startProcess,
  stopProcess,
} from "@/lib/process/supervisor";
import { resolveSpawnSpec } from "@/lib/process/spawn-spec";
import { enqueueSandboxOperation } from "@/lib/sandboxes/lifecycle";
import {
  assertDockerVolumeExists,
  initializeDockerSessionWorkspace,
  createDockerVolume,
  digestDockerVolume,
  listDockerSandboxSessionMcpContainers,
  capturePiSessionState,
  restorePiSessionState,
  removeDockerSandboxRuntimeStrict,
  removeDockerSandboxSessionMcpContainers,
  removeDockerVolumeStrict,
  sandboxVolumeName,
  stopDockerSandboxContainer,
} from "@/lib/sandboxes/runtime";
import {
  AgentExecutionBusyError,
  withAgentExecutionLease,
  withAgentMaintenanceLease,
  withAgentSessionMaintenanceLease,
} from "./agent-execution-gate";
import { sandboxExecutionBusy } from "./sandbox-execution-gate";
import { requireAgentRevision } from "./revisions";
import { resolveAgentEnvironmentCredentials } from "./environment-credentials";
import { stopSessionMcp } from "@/lib/process/session-mcp";
import {
  agentSessionWorkspaceRoot,
  FLAT_SESSION_LAYOUT,
  isFlatSessionLayout,
  newSessionWorkspaceIsFlat,
} from "./session-paths";
import { materializeConversationAttachments } from "@/lib/attachments/work";
import { sandboxRuntimeStateRoot } from "./sandbox-runtime";
import { logSystemEvent } from "@/lib/observability/system";
import { conversationEntryFilter, entryConversationIds } from "./entry-kinds";

export type ConversationSandboxBusyCode =
  | "sandbox_access_active"
  | "sandbox_terminal_active"
  | "sandbox_work_active"
  | "workspace_deleting";

export class ConversationSandboxBusyError extends Error {
  constructor(
    readonly code: ConversationSandboxBusyCode,
    message: string,
  ) {
    super(message);
    this.name = "ConversationSandboxBusyError";
  }
}

export type AgentConversationSandboxInput = {
  workspaceId: string;
  agentId: string;
  conversationId?: string;
  contextId?: string;
};
export type AgentConversationSandbox = {
  sandboxId: string;
  deploymentId: string;
  readOnly?: boolean;
  workspaceRoot: string;
  workingDirectory: string;
  conversationId?: string;
  contextId?: string;
};
type ManagedConfig = Prisma.JsonObject & {
  managedBy: string;
  agentId: string;
  sourceSandboxId: string;
};
type AgentSessionBinding = {
  conversation: Conversation | null;
  context: (A2AContext & { entryBindings: A2AEntryBinding[] }) | null;
  sandbox: (Sandbox & { deployment: Deployment }) | null;
};
import {
  beginAgentConversationSandboxAccess,
  recordSandboxActivity,
  frozenSandboxes,
  sandboxAccesses as accesses,
  sandboxTerminalIdle as terminalIdle,
} from "@/lib/sandboxes/activity";
export { beginAgentConversationSandboxAccess } from "@/lib/sandboxes/activity";
function managed(config: Prisma.JsonValue | null): ManagedConfig | null {
  if (!config || typeof config !== "object" || Array.isArray(config))
    return null;
  if (
    config.managedBy !== "agent-conversation" ||
    typeof config.agentId !== "string" ||
    typeof config.sourceSandboxId !== "string"
  )
    return null;
  return {
    ...config,
    managedBy: config.managedBy,
    agentId: config.agentId,
    sourceSandboxId: config.sourceSandboxId,
  };
}
async function binding(
  tx: Prisma.TransactionClient,
  input: AgentConversationSandboxInput,
): Promise<AgentSessionBinding> {
  if (!input.conversationId && !input.contextId)
    throw new Error("Conversation or native context is required.");
  const agent = await tx.agent.findFirst({
    where: { id: input.agentId, workspaceId: input.workspaceId },
  });
  if (!agent) throw new Error("Agent not found in workspace.");
  const context = input.contextId
    ? await tx.a2AContext.findFirst({
        where: {
          id: input.contextId,
          workspaceId: input.workspaceId,
          agentId: input.agentId,
          targetKind: "local",
        },
        include: { entryBindings: true },
      })
    : null;
  if (input.contextId && !context)
    throw new Error("Conversation/context does not belong to this Agent.");
  const conversationIds = await entryConversationIds(
    tx,
    input,
    context?.entryBindings ?? [],
  );
  if (
    conversationIds.size > 1 ||
    (input.conversationId &&
      context &&
      !conversationIds.has(input.conversationId))
  )
    throw new Error("Native context is not bound to this conversation.");
  const conversationId = input.conversationId ?? [...conversationIds][0];
  const conversation = conversationId
    ? await tx.conversation.findFirst({
        where: {
          id: conversationId,
          agentId: input.agentId,
          agent: { workspaceId: input.workspaceId },
        },
      })
    : null;
  if (conversationId && !conversation)
    throw new Error("Conversation/context does not belong to this Agent.");
  const ids = [conversation?.sandboxId, context?.sandboxId].filter(
    (id): id is string => !!id,
  );
  if (new Set(ids).size > 1)
    throw new Error("Conversation/context sandbox mappings conflict.");
  const sandbox = ids[0]
    ? await tx.sandbox.findFirst({
        where: { id: ids[0], workspaceId: input.workspaceId },
        include: { deployment: true },
      })
    : null;
  if (
    ids.length &&
    (sandbox?.kind !== "docker" ||
      managed(sandbox.config)?.agentId !== input.agentId)
  )
    throw new Error("Conversation sandbox binding is invalid.");
  const config = sandbox?.config as Record<string, unknown> | null;
  if (
    config?.scope === "session" &&
    (config.ownerKind !== (conversation ? "conversation" : "context") ||
      config.ownerId !== (conversation?.id ?? context?.id))
  )
    throw new Error("Conversation sandbox binding is invalid.");
  return { conversation, context, sandbox };
}

function mapping(
  input: AgentConversationSandboxInput,
  found: AgentSessionBinding,
  sandbox: { id: string; deploymentId: string; config: Prisma.JsonValue },
): AgentConversationSandbox {
  const identity = {
    conversationId: found.conversation?.id,
    a2aContextId: found.context?.id ?? input.contextId,
  };
  const workspaceRoot = agentSessionWorkspaceRoot(
    identity,
    isFlatSessionLayout(sandbox.config),
  );
  return {
    sandboxId: sandbox.id,
    deploymentId: sandbox.deploymentId,
    workspaceRoot,
    workingDirectory: workspaceRoot,
    ...(identity.conversationId
      ? { conversationId: identity.conversationId }
      : {}),
    ...(identity.a2aContextId ? { contextId: identity.a2aContextId } : {}),
  };
}

export async function findAgentConversationSandbox(
  input: AgentConversationSandboxInput & { cleanup?: boolean },
): Promise<AgentConversationSandbox | null> {
  if (input.cleanup) assertRuntimeOwner();
  const found = await binding(db, input);
  if (!found.sandbox) return null;
  const result = mapping(input, found, found.sandbox);
  const config = found.sandbox.config as Record<string, unknown>;
  if (config.scope !== "session" && config.scope !== "agent")
    return {
      ...result,
      readOnly: true,
      workspaceRoot: "/workspace",
      workingDirectory: "/workspace",
    };
  return config.scope === "agent" || config.readOnly === true
    ? { ...result, readOnly: true }
    : result;
}

const SANDBOX_BIND_TX_OPTIONS = {
  maxWait: 30_000,
  timeout: 60_000,
} as const;

export async function ensureAgentConversationSandbox(
  input: AgentConversationSandboxInput & { signal?: AbortSignal },
): Promise<AgentConversationSandbox> {
  assertRuntimeOwner();
  input.signal?.throwIfAborted();
  const initial = await binding(db, input);
  const session = initial.conversation ?? initial.context;
  if (!session?.agentRevisionId || session.legacyRevisionUnresolved)
    throw new Error("Historical Agent sessions are read-only.");
  const revision = await requireAgentRevision(
    db,
    input.agentId,
    session.agentRevisionId,
  );
  const environment = revision.config.environment;
  const ownerKind = initial.conversation ? "conversation" : "context";
  const checkpointOwner = initial.conversation
    ? { conversationId: session.id }
    : { contextId: session.id };
  const authorize = () =>
    resolveAgentEnvironmentCredentials({
      ...input,
      conversationId: initial.conversation?.id,
      agentRevisionId: revision.id,
    });
  const existingSandbox = initial.sandbox;
  const initialConfig =
    existingSandbox?.config &&
    typeof existingSandbox.config === "object" &&
    !Array.isArray(existingSandbox.config)
      ? (existingSandbox.config as Record<string, unknown>)
      : null;
  if (
    existingSandbox &&
    [initial.conversation, initial.context].every(
      (owner) =>
        !owner ||
        (owner.agentRevisionId === revision.id &&
          !owner.legacyRevisionUnresolved),
    ) &&
    initialConfig?.scope === "session" &&
    initialConfig.readOnly !== true &&
    initialConfig.migrationArchive !== true &&
    initialConfig.agentRevisionId === revision.id &&
    !(
      initial.conversation &&
      Array.isArray(initialConfig.pendingWorkspaceDeletes) &&
      initialConfig.pendingWorkspaceDeletes.includes(initial.conversation.id)
    ) &&
    existingSandbox.deployment.status === "running" &&
    liveStatus(existingSandbox.deploymentId) === "running" &&
    !frozenSandboxes.has(existingSandbox.id)
  ) {
    const targetSandbox = existingSandbox;
    const release = beginAgentConversationSandboxAccess(targetSandbox.id);
    try {
      await Promise.all([
        assertDockerVolumeExists(sandboxVolumeName(targetSandbox.id)),
        authorize(),
      ]);
      const needsOwnerBind =
        (initial.conversation &&
          initial.conversation.sandboxId !== targetSandbox.id) ||
        (initial.context && initial.context.sandboxId !== targetSandbox.id);
      if (needsOwnerBind) {
        await db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${input.workspaceId} FOR UPDATE`;
          await tx.$queryRaw`SELECT id FROM "Agent" WHERE id = ${input.agentId} AND "workspaceId" = ${input.workspaceId} FOR UPDATE`;
          const latest = await binding(tx, input);
          for (const owner of [latest.conversation, latest.context]) {
            if (
              owner &&
              (owner.agentRevisionId !== revision.id ||
                owner.legacyRevisionUnresolved)
            )
              throw new Error("Session revision changed.");
          }
          if (latest.sandbox?.id !== targetSandbox.id)
            throw new Error("Conversation/context sandbox mappings changed.");
          if (latest.conversation && !latest.conversation.sandboxId)
            await tx.conversation.update({
              where: { id: latest.conversation.id },
              data: { sandboxId: targetSandbox.id },
            });
          if (latest.context && !latest.context.sandboxId)
            await tx.a2AContext.update({
              where: { id: latest.context.id },
              data: { sandboxId: targetSandbox.id },
            });
          if (latest.context && !latest.context.sandboxId)
            await tx.piSessionPackageSet.updateMany({
              where: { contextId: latest.context.id },
              data: { sandboxId: targetSandbox.id },
            });
        }, SANDBOX_BIND_TX_OPTIONS);
      }
      input.signal?.throwIfAborted();
      if (liveStatus(targetSandbox.deploymentId) === "running")
        return mapping(input, initial, targetSandbox);
    } finally {
      release();
    }
  }
  await authorize();
  const allocated = await db.$transaction(async (tx) => {
    // Workspace-first lock order shared with task, Work and package writes.
    await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${input.workspaceId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM "Agent" WHERE id = ${input.agentId} AND "workspaceId" = ${input.workspaceId} FOR UPDATE`;
    const current = await binding(tx, input);
    if (
      (current.conversation?.id ?? current.context?.id) !== session.id ||
      Boolean(current.conversation) !== (ownerKind === "conversation")
    )
      throw new Error("Session owner changed.");
    for (const owner of [current.conversation, current.context]) {
      if (
        owner &&
        (owner.agentRevisionId !== revision.id ||
          owner.legacyRevisionUnresolved)
      )
        throw new Error("Session revision changed.");
    }
    const oldConfig = current.sandbox?.config as Record<string, unknown> | null;
    if (
      current.conversation &&
      Array.isArray(oldConfig?.pendingWorkspaceDeletes) &&
      oldConfig.pendingWorkspaceDeletes.includes(current.conversation.id)
    )
      throw new Error(
        "Conversation sandbox deletion requires recovery; its saved mapping was retained.",
      );
    if (oldConfig?.readOnly === true && oldConfig?.migrationArchive !== true)
      throw new Error("Historical Agent sessions are read-only.");
    if (
      current.sandbox &&
      oldConfig?.scope !== "agent" &&
      oldConfig?.agentRevisionId !== revision.id
    )
      throw new Error("Session sandbox revision does not match.");
    const existing = await tx.sandbox.findFirst({
      where: sessionSandboxWhere(
        input.workspaceId,
        input.agentId,
        ownerKind,
        session.id,
      ),
      include: { deployment: true },
    });
    if (existing) {
      const config = existing.config as Record<string, unknown> | null;
      if (
        config?.readOnly === true ||
        typeof config?.agentRevisionId !== "string"
      )
        throw new Error("Historical Agent sessions are read-only.");
      if (config.agentRevisionId !== revision.id)
        throw new Error("Session sandbox revision does not match.");
      return existing;
    }
    const id = randomUUID();
    const flat = newSessionWorkspaceIsFlat({
      hasSandbox: Boolean(current.sandbox),
      checkpoint: await tx.piSessionCheckpoint.findUnique({
        where: checkpointOwner,
        select: { flatWorkspace: true },
      }),
    });
    const deployment = await tx.deployment.create({
      data: {
        workspaceId: input.workspaceId,
        name: `Session sandbox: ${session.id}`,
        source: "sandbox",
        sourceRef: environment.image,
        status: "copying",
        installCfg: {
          sandboxId: id,
          kind: "docker",
          image: environment.image,
          network: environment.network,
          volumeName: sandboxVolumeName(id),
          piVersion: environment.piVersion,
        },
      },
    });
    return tx.sandbox.create({
      data: {
        id,
        workspaceId: input.workspaceId,
        deploymentId: deployment.id,
        name: `Session ${session.id}`,
        slug: `agent-${id}`,
        kind: "docker",
        image: environment.image,
        network: environment.network,
        config: {
          managedBy: "agent-conversation",
          scope: "session",
          ownerKind,
          ownerId: session.id,
          agentId: input.agentId,
          sourceSandboxId: revision.config.sandboxTemplateId ?? "revision",
          agentRevisionId: revision.id,
          ...(flat ? { layout: FLAT_SESSION_LAYOUT } : {}),
        },
      },
      include: { deployment: true },
    });
  }, SANDBOX_BIND_TX_OPTIONS);
  const initializeSession = async (
    sandbox: { id: string },
    current: AgentSessionBinding,
    destination: AgentConversationSandbox,
  ) => {
    const checkpoint = await db.piSessionCheckpoint.findUnique({
      where: checkpointOwner,
    });
    let source: Parameters<typeof initializeDockerSessionWorkspace>[2];
    if (current.sandbox) {
      const old = current.sandbox;
      if (
        [
          "copying",
          "copy_failed",
          "deleting",
          "restoring",
          "restore_failed",
          "restore_cleanup_required",
        ].includes(old.deployment.status)
      )
        throw new Error(
          "Conversation sandbox requires recovery; its saved mapping was retained.",
        );
      await stopAgentSandboxSessionMcp(old.id, input.workspaceId);
      await killProcess(old.deploymentId, {
        preventRestart: true,
        finalStatus: "stopped",
      });
      await stopDockerSandboxContainer(old.id);
      const volumeName = sandboxVolumeName(old.id);
      source =
        (old.config as Record<string, unknown>).scope === "agent"
          ? {
              volumeName,
              directory: destination.workspaceRoot.slice("/workspace/".length),
            }
          : {
              volumeName,
              checksum: await digestDockerVolume(volumeName),
              sourceSandboxId: old.id,
            };
    } else if (!checkpoint && environment.initialSnapshot) {
      const snapshot = environment.initialSnapshot;
      const frozen = await db.sandboxSnapshot.findFirst({
        where: {
          id: snapshot.snapshotId,
          volumeName: snapshot.volumeName,
          status: "ready",
          sandboxId: revision.config.sandboxTemplateId ?? "",
          sandbox: { workspaceId: input.workspaceId },
        },
        include: { sandbox: { select: { config: true } } },
      });
      const config = frozen?.sandbox?.config as Record<string, unknown> | null;
      if (
        !frozen ||
        config?.readOnly === true ||
        (await digestDockerVolume(snapshot.volumeName)) !== snapshot.checksum
      )
        throw new Error(
          "Pinned environment snapshot is unavailable or its digest changed.",
        );
      source = {
        volumeName: snapshot.volumeName,
        checksum: snapshot.checksum,
      };
    }
    await initializeDockerSessionWorkspace(
      sandboxVolumeName(sandbox.id),
      destination.workspaceRoot.slice("/workspace/".length),
      source,
    );
    if (checkpoint)
      await restorePiSessionState(
        sandboxVolumeName(sandbox.id),
        sandboxRuntimeStateRoot(
          "pi-sdk",
          input.agentId,
          destination.workspaceRoot,
        ),
        checkpoint.archive,
      );
    if (current.conversation)
      await materializeConversationAttachments({
        workspaceId: input.workspaceId,
        conversationId: current.conversation.id,
        volumeName: sandboxVolumeName(sandbox.id),
        workspaceRoot: destination.workspaceRoot,
        ...(current.sandbox ? { preserveExisting: true } : {}),
      });
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${input.workspaceId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "Agent" WHERE id = ${input.agentId} AND "workspaceId" = ${input.workspaceId} FOR UPDATE`;
      const latest = await binding(tx, input);
      if (
        (latest.conversation?.id ?? latest.context?.id) !== session.id ||
        Boolean(latest.conversation) !== (ownerKind === "conversation")
      )
        throw new Error("Session owner changed.");
      for (const owner of [latest.conversation, latest.context]) {
        if (
          owner &&
          (owner.agentRevisionId !== revision.id ||
            owner.legacyRevisionUnresolved)
        )
          throw new Error("Session revision changed.");
      }
      if (latest.sandbox?.id !== current.sandbox?.id)
        throw new Error(
          "Conversation/context sandbox mappings changed during migration.",
        );
      if (latest.conversation) {
        const work = await tx.workSession.findFirst({
          where: {
            conversationId: latest.conversation.id,
            workspaceId: input.workspaceId,
            agentId: input.agentId,
          },
          select: { id: true },
        });
        await tx.conversation.update({
          where: { id: latest.conversation.id },
          data: { sandboxId: sandbox.id },
        });
        await tx.workSession.updateMany({
          where: {
            conversationId: latest.conversation.id,
            workspaceId: input.workspaceId,
            agentId: input.agentId,
          },
          data: { sandboxId: sandbox.id },
        });
        await tx.a2AContext.updateMany({
          where: {
            workspaceId: input.workspaceId,
            agentId: input.agentId,
            targetKind: "local",
            OR: [
              { sandboxId: null },
              ...(current.sandbox ? [{ sandboxId: current.sandbox.id }] : []),
            ],
            entryBindings: {
              some: conversationEntryFilter({
                conversation: latest.conversation.id,
                workSession: work?.id,
              }),
            },
          },
          data: { sandboxId: sandbox.id },
        });
      }
      if (latest.context)
        await tx.a2AContext.update({
          where: { id: latest.context.id },
          data: { sandboxId: sandbox.id },
        });
      // Only rows not yet bound: rewriting bound rows would lock the package
      // sets of the Agent's other running sessions.
      await tx.piSessionPackageSet.updateMany({
        where: {
          OR: [{ sandboxId: null }, { sandboxId: { not: sandbox.id } }],
          AND: {
            OR: [
              {
                conversation: {
                  agentId: input.agentId,
                  agent: { workspaceId: input.workspaceId },
                  sandboxId: sandbox.id,
                },
              },
              {
                context: {
                  agentId: input.agentId,
                  workspaceId: input.workspaceId,
                  targetKind: "local",
                  sandboxId: sandbox.id,
                },
              },
            ],
          },
        },
        data: { sandboxId: sandbox.id },
      });
      if (checkpoint)
        await tx.piSessionCheckpoint.delete({ where: { id: checkpoint.id } });
      if (
        current.sandbox &&
        (current.sandbox.config as Record<string, unknown>).migrationArchive !==
          true
      ) {
        const config = current.sandbox.config as Record<
          string,
          Prisma.JsonValue
        >;
        await tx.sandbox.update({
          where: { id: current.sandbox.id },
          data: {
            config: {
              ...config,
              readOnly: true,
              migrationArchive: true,
              retainedUntilAgentDeletion: true,
              migratedToSandboxId: sandbox.id,
            } as Prisma.InputJsonValue,
          },
        });
      }
    }, SANDBOX_BIND_TX_OPTIONS);
  };
  const bindExistingOwners = async () =>
    db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${input.workspaceId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "Agent" WHERE id = ${input.agentId} AND "workspaceId" = ${input.workspaceId} FOR UPDATE`;
      const latest = await binding(tx, input);
      for (const owner of [latest.conversation, latest.context]) {
        if (
          owner &&
          (owner.agentRevisionId !== revision.id ||
            owner.legacyRevisionUnresolved)
        )
          throw new Error("Session revision changed.");
      }
      if (latest.sandbox?.id !== allocated.id)
        throw new Error("Conversation/context sandbox mappings changed.");
      if (latest.conversation && !latest.conversation.sandboxId)
        await tx.conversation.update({
          where: { id: latest.conversation.id },
          data: { sandboxId: allocated.id },
        });
      if (latest.context && !latest.context.sandboxId)
        await tx.a2AContext.update({
          where: { id: latest.context.id },
          data: { sandboxId: allocated.id },
        });
      if (latest.context && !latest.context.sandboxId)
        await tx.piSessionPackageSet.updateMany({
          where: { contextId: latest.context.id },
          data: { sandboxId: allocated.id },
        });
    }, SANDBOX_BIND_TX_OPTIONS);
  if (
    initial.sandbox?.id === allocated.id &&
    allocated.deployment.status === "running" &&
    liveStatus(allocated.deploymentId) === "running" &&
    // A lifecycle operation (start, stop, delete) is running: wait in its queue.
    !frozenSandboxes.has(allocated.id)
  ) {
    const release = beginAgentConversationSandboxAccess(allocated.id);
    try {
      await assertDockerVolumeExists(sandboxVolumeName(allocated.id));
      await authorize();
      await bindExistingOwners();
      input.signal?.throwIfAborted();
      if (liveStatus(allocated.deploymentId) === "running")
        return mapping(input, initial, allocated);
    } finally {
      release();
    }
  }
  const result = await enqueueSandboxOperation(
    input.workspaceId,
    allocated.id,
    async () => {
      input.signal?.throwIfAborted();
      const sandbox = await db.sandbox.findFirstOrThrow({
        where: { id: allocated.id, workspaceId: input.workspaceId },
        include: { deployment: true },
      });
      if (sandbox.deployment.status === "copying") {
        await createDockerVolume(sandboxVolumeName(sandbox.id));
        await db.deployment.update({
          where: { id: sandbox.deploymentId },
          data: { status: "provisioning" },
        });
      } else if (
        [
          "copy_failed",
          "deleting",
          "reclaiming",
          "restoring",
          "restore_failed",
          "restore_cleanup_required",
        ].includes(sandbox.deployment.status)
      ) {
        throw new Error(
          "Conversation sandbox requires recovery; its saved mapping was retained.",
        );
      }
      await assertDockerVolumeExists(sandboxVolumeName(sandbox.id));
      const current = await binding(db, input);
      const destination = mapping(input, current, sandbox);
      if (current.sandbox?.id !== sandbox.id) {
        if (current.sandbox) {
          const published = await enqueueSandboxOperation(
            input.workspaceId,
            current.sandbox.id,
            async () => {
              await initializeSession(sandbox, current, destination);
              return true;
            },
          );
          if (!published) throw new Error("Workspace is being deleted.");
        } else await initializeSession(sandbox, current, destination);
      } else {
        await bindExistingOwners();
      }
      input.signal?.throwIfAborted();
      const environmentVariables = await authorize();
      if (liveStatus(sandbox.deploymentId) !== "running") {
        const deployment = await db.deployment.findUniqueOrThrow({
          where: { id: sandbox.deploymentId },
        });
        const spec = resolveSpawnSpec(deployment);
        if (spec.kind !== "sandbox")
          throw new Error("Invalid session sandbox deployment.");
        spec.env = environmentVariables;
        allowProcessRestart(deployment.id);
        await startProcess(deployment.id, spec, {
          awaitReady: true,
          workspaceId: input.workspaceId,
        });
      }
      await recordSandboxActivity(sandbox.id);
      return destination;
    },
  );
  if (!result) throw new Error("Workspace is being deleted.");
  return result;
}
export async function stopAgentSandboxSessionMcp(
  sandboxId: string,
  workspaceId: string,
): Promise<void> {
  assertRuntimeOwner();
  const [conversations, contexts] = await Promise.all([
    db.conversation.findMany({ where: { sandboxId, agent: { workspaceId } } }),
    db.a2AContext.findMany({
      where: { sandboxId, workspaceId, targetKind: "local" },
    }),
  ]);
  for (const session of conversations) {
    if (session.agentRevisionId && !session.legacyRevisionUnresolved)
      await stopSessionMcp({
        workspaceId,
        agentId: session.agentId,
        agentRevisionId: session.agentRevisionId,
        conversationId: session.id,
      });
  }
  for (const session of contexts) {
    if (
      session.agentRevisionId &&
      session.agentId &&
      !session.legacyRevisionUnresolved
    )
      await stopSessionMcp({
        workspaceId: session.workspaceId,
        agentId: session.agentId,
        agentRevisionId: session.agentRevisionId,
        a2aContextId: session.id,
      });
  }
  const attached = await listDockerSandboxSessionMcpContainers(sandboxId);
  if (attached.length > 0) {
    for (const container of attached) {
      if (container.processId) await stopProcess(container.processId);
    }
    await removeDockerSandboxSessionMcpContainers(sandboxId);
  }
}

type ManagedSandboxRemoval = {
  /**
   * Checkpoint the Pi session and keep the conversation instead of deleting it.
   * With `usedBefore`, idle reclaim defers to a sandbox used since then or with
   * an open terminal; without it, an explicit release reports the terminal as busy.
   */
  reclaim?: { usedBefore?: number };
  cleanup?: () => Promise<void>;
};

async function removeManagedSandbox(
  sandboxId: string,
  workspaceId: string,
  options: ManagedSandboxRemoval = {},
): Promise<void> {
  const result = await enqueueSandboxOperation(
    workspaceId,
    sandboxId,
    async () => {
      const sandbox = await db.sandbox.findFirst({
        where: { id: sandboxId, workspaceId },
        include: {
          snapshots: true,
          deployment: true,
          workSessions: {
            where: {
              status: { in: ["queued", "running"] },
            },
            take: 1,
          },
          a2aContexts: {
            include: { tasks: { where: { completedAt: null }, take: 1 } },
          },
        },
      });
      if (!sandbox) return true;
      const config = managed(sandbox.config);
      if (!config) throw new Error("Not a managed conversation sandbox.");
      if (accesses.get(sandbox.id)?.active)
        throw new ConversationSandboxBusyError(
          "sandbox_access_active",
          "Conversation sandbox has active file or terminal access.",
        );
      if (
        sandbox.workSessions.length ||
        sandbox.a2aContexts.some((context) => context.tasks.length)
      )
        throw new ConversationSandboxBusyError(
          "sandbox_work_active",
          "Conversation sandbox still has queued or active work; cancel it before deletion.",
        );
      const reclaim = options.reclaim !== undefined;
      const idleBefore = options.reclaim?.usedBefore;
      const status = reclaim ? "reclaiming" : "deleting";
      const continuing = sandbox.deployment.status === status;
      const lastActivity = Math.max(
        sandbox.lastActiveAt.getTime(),
        accesses.get(sandboxId)?.usedAt ?? 0,
      );
      if (!continuing && idleBefore !== undefined && lastActivity >= idleBefore)
        return true;
      if (
        !continuing &&
        (liveStatus(sandbox.deploymentId) === "running" ||
          sandbox.deployment.status === "running")
      ) {
        if (!(await terminalIdle(sandbox.deploymentId))) {
          if (idleBefore !== undefined) {
            await recordSandboxActivity(sandboxId);
            return true;
          }
          throw new ConversationSandboxBusyError(
            "sandbox_terminal_active",
            "Conversation sandbox has active terminal sessions.",
          );
        }
      }
      if (reclaim && !continuing) {
        if (
          config.scope !== "session" ||
          typeof config.ownerId !== "string" ||
          (config.ownerKind !== "conversation" &&
            config.ownerKind !== "context")
        )
          throw new Error("Invalid session sandbox owner.");
        const identity =
          config.ownerKind === "conversation"
            ? { conversationId: config.ownerId }
            : { a2aContextId: config.ownerId };
        const checkpointOwner =
          config.ownerKind === "conversation"
            ? { conversationId: config.ownerId }
            : { contextId: config.ownerId };
        await stopAgentSandboxSessionMcp(sandboxId, workspaceId);
        await killProcess(sandbox.deploymentId, {
          preventRestart: true,
          finalStatus: "stopped",
        });
        await stopDockerSandboxContainer(sandboxId);
        const archive = await capturePiSessionState(
          sandboxVolumeName(sandboxId),
          sandboxRuntimeStateRoot(
            "pi-sdk",
            config.agentId,
            agentSessionWorkspaceRoot(identity, isFlatSessionLayout(config)),
          ),
        );
        await db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${workspaceId} FOR UPDATE`;
          await tx.$queryRaw`SELECT id FROM "Agent" WHERE id = ${config.agentId} AND "workspaceId" = ${workspaceId} FOR UPDATE`;
          const current = await binding(tx, {
            workspaceId,
            agentId: config.agentId,
            conversationId: identity.conversationId,
            contextId: identity.a2aContextId,
          });
          if (current.sandbox?.id !== sandboxId)
            throw new Error("Session sandbox binding changed during reclaim.");
          await tx.piSessionCheckpoint.upsert({
            where: checkpointOwner,
            create: {
              ...checkpointOwner,
              archive,
              flatWorkspace: isFlatSessionLayout(config),
            },
            update: { archive, flatWorkspace: isFlatSessionLayout(config) },
          });
          await tx.deployment.update({
            where: { id: sandbox.deploymentId },
            data: { status },
          });
        });
      } else {
        if (
          options.cleanup &&
          config.scope === "session" &&
          config.ownerKind === "conversation"
        ) {
          await db.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${workspaceId} FOR UPDATE`;
            await tx.$queryRaw`SELECT id FROM "Agent" WHERE id = ${config.agentId} AND "workspaceId" = ${workspaceId} FOR UPDATE`;
            await tx.sandbox.update({
              where: { id: sandboxId },
              data: {
                config: {
                  ...config,
                  deleteConversation: true,
                } as Prisma.InputJsonValue,
              },
            });
            await tx.deployment.update({
              where: { id: sandbox.deploymentId },
              data: { status },
            });
          });
        } else {
          await db.deployment.update({
            where: { id: sandbox.deploymentId },
            data: { status },
          });
        }
        await stopAgentSandboxSessionMcp(sandbox.id, workspaceId);
        await killProcess(sandbox.deploymentId, {
          preventRestart: true,
          finalStatus: status,
        });
      }
      for (const snapshot of sandbox.snapshots)
        await removeDockerVolumeStrict(snapshot.volumeName);
      await removeDockerSandboxRuntimeStrict(
        sandbox.id,
        sandboxVolumeName(sandbox.id),
      );
      await options.cleanup?.();
      await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${workspaceId} FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM "Agent" WHERE id = ${config.agentId} AND "workspaceId" = ${workspaceId} FOR UPDATE`;
        await tx.conversation.updateMany({
          where: { sandboxId, agentId: config.agentId },
          data: { sandboxId: null },
        });
        await tx.a2AContext.updateMany({
          where: { sandboxId, agentId: config.agentId, workspaceId },
          data: { sandboxId: null },
        });
        await tx.piSessionPackageSet.updateMany({
          where: { sandboxId },
          data: { sandboxId: null },
        });
        await tx.deployment.delete({ where: { id: sandbox.deploymentId } });
      });
      accesses.delete(sandbox.id);
      return true;
    },
  );
  if (!result)
    throw new ConversationSandboxBusyError(
      "workspace_deleting",
      "Workspace is being deleted.",
    );
}

export async function deleteAgentConversationSandboxes(
  input: { workspaceId: string; agentId: string; conversationId?: string },
  afterCleanup?: () => Promise<void>,
): Promise<void> {
  assertRuntimeOwner();
  const runScoped = <T>(fn: () => Promise<T>) =>
    input.conversationId
      ? withAgentSessionMaintenanceLease(
          input.agentId,
          input.conversationId,
          fn,
        )
      : withAgentMaintenanceLease(input.agentId, fn);
  await runScoped(() =>
    trackRuntimeOperation(async () => {
      if (input.conversationId) {
        const found = await binding(db, {
          ...input,
          conversationId: input.conversationId,
        });
        const conversation = found.conversation;
        const cleanup =
          afterCleanup ??
          (async () => {
            await db.conversation.deleteMany({
              where: {
                id: input.conversationId,
                agentId: input.agentId,
                agent: { workspaceId: input.workspaceId },
              },
            });
          });
        if (conversation?.agentRevisionId)
          await stopSessionMcp({
            workspaceId: input.workspaceId,
            agentId: input.agentId,
            conversationId: conversation.id,
            agentRevisionId: conversation.agentRevisionId,
          });
        if (conversation) {
          const work = await db.workSession.findFirst({
            where: {
              conversationId: conversation.id,
              workspaceId: input.workspaceId,
              agentId: input.agentId,
            },
            select: { id: true },
          });
          const contexts = await db.a2AContext.findMany({
            where: {
              workspaceId: input.workspaceId,
              agentId: input.agentId,
              targetKind: "local",
              sandboxId: found.sandbox?.id,
              entryBindings: {
                some: conversationEntryFilter({
                  conversation: conversation.id,
                  workSession: work?.id,
                }),
              },
            },
          });
          for (const context of contexts)
            if (context.agentRevisionId)
              await stopSessionMcp({
                workspaceId: input.workspaceId,
                agentId: input.agentId,
                a2aContextId: context.id,
                agentRevisionId: context.agentRevisionId,
              });
        }
        // Include unpublished provisioning attempts. The archive itself is retained.
        const owned = await db.sandbox.findFirst({
          where: sessionSandboxWhere(
            input.workspaceId,
            input.agentId,
            "conversation",
            input.conversationId,
          ),
          select: { id: true },
        });
        if (owned)
          await removeManagedSandbox(owned.id, input.workspaceId, { cleanup });
        else await cleanup();
        return;
      }
      const sandboxes = await db.sandbox.findMany({
        where: {
          workspaceId: input.workspaceId,
          config: { path: ["managedBy"], equals: "agent-conversation" },
        },
      });
      for (const sandbox of sandboxes)
        if (managed(sandbox.config)?.agentId === input.agentId)
          await removeManagedSandbox(sandbox.id, input.workspaceId);
      await afterCleanup?.();
    }),
  );
}

export async function deleteAgentContextSandbox(input: {
  workspaceId: string;
  agentId: string;
  contextId: string;
}): Promise<void> {
  assertRuntimeOwner();
  const context = await db.a2AContext.findFirst({
    where: {
      id: input.contextId,
      workspaceId: input.workspaceId,
      agentId: input.agentId,
    },
    include: { sandbox: true },
  });
  if (!context) return;
  // A context may still point at its Agent's legacy shared sandbox. Only a
  // session sandbox the context owns is removed below; another Agent's
  // managed sandbox is never accepted.
  const sandboxOwner = context.sandbox
    ? managed(context.sandbox.config)?.agentId
    : undefined;
  if (sandboxOwner !== undefined && sandboxOwner !== input.agentId)
    throw new Error("Invalid context sandbox.");
  if (context.agentRevisionId)
    await stopSessionMcp({
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      a2aContextId: context.id,
      agentRevisionId: context.agentRevisionId,
    });
  const owned = await db.sandbox.findFirst({
    where: sessionSandboxWhere(
      input.workspaceId,
      input.agentId,
      "context",
      context.id,
    ),
    select: { id: true },
  });
  if (owned)
    await withAgentSessionMaintenanceLease(input.agentId, context.id, () =>
      removeManagedSandbox(owned.id, input.workspaceId),
    );
}

const RECLAIMABLE_SANDBOX_STATUSES = [
  "running",
  "stopped",
  "error",
  "reclaiming",
];

/** A2A tasks that still own their session's runtime. */
export const activeSessionTaskWhere: Prisma.A2ATaskWhereInput = {
  OR: [
    { completedAt: null },
    { nativeOperationId: { not: null }, state: { in: [1, 2, 3, 6, 8] } },
  ],
};

export type SessionSandboxOwner = {
  kind: "conversation" | "context";
  id: string;
};

/** Database prefilter for {@link canReclaimSessionSandbox}; owner identity is checked per row. */
export function reclaimableSessionSandboxWhere(
  ownerKind: SessionSandboxOwner["kind"],
): Prisma.SandboxWhereInput {
  return {
    kind: "docker",
    deployment: { status: { in: RECLAIMABLE_SANDBOX_STATUSES } },
    AND: [
      { config: { path: ["managedBy"], equals: "agent-conversation" } },
      { config: { path: ["scope"], equals: "session" } },
      { config: { path: ["ownerKind"], equals: ownerKind } },
    ],
  };
}

/** The owner's own writable session sandbox: never a legacy archive, VM computer or attached sandbox. */
export function ownsSessionSandbox(
  owner: SessionSandboxOwner,
  sandbox: { kind: string; config: Prisma.JsonValue },
): boolean {
  const config = managed(sandbox.config);
  return (
    sandbox.kind === "docker" &&
    config?.scope === "session" &&
    config.ownerKind === owner.kind &&
    config.ownerId === owner.id &&
    config.readOnly !== true
  );
}

export function canReclaimSessionSandbox(
  owner: SessionSandboxOwner,
  sandbox: {
    kind: string;
    config: Prisma.JsonValue;
    deployment: { status: string };
  },
): boolean {
  return (
    ownsSessionSandbox(owner, sandbox) &&
    RECLAIMABLE_SANDBOX_STATUSES.includes(sandbox.deployment.status)
  );
}

/**
 * Releases a conversation's or unbound A2A context's session sandbox now
 * through the idle reclaim path: the Pi session is checkpointed, container and
 * volume are removed, and the next turn re-provisions and restores it.
 * Returns false when none is bound.
 */
export async function reclaimAgentSessionSandbox(input: {
  workspaceId: string;
  agentId: string;
  owner: SessionSandboxOwner;
}): Promise<boolean> {
  assertRuntimeOwner();
  return withAgentSessionMaintenanceLease(input.agentId, input.owner.id, () =>
    trackRuntimeOperation(async () => {
      const { sandbox } = await binding(db, {
        workspaceId: input.workspaceId,
        agentId: input.agentId,
        ...(input.owner.kind === "conversation"
          ? { conversationId: input.owner.id }
          : { contextId: input.owner.id }),
      });
      if (!sandbox || !canReclaimSessionSandbox(input.owner, sandbox))
        return false;
      await removeManagedSandbox(sandbox.id, input.workspaceId, {
        reclaim: {},
      });
      return true;
    }),
  );
}

function sessionSandboxWhere(
  workspaceId: string,
  agentId: string,
  ownerKind: string,
  ownerId: string,
): Prisma.SandboxWhereInput {
  return {
    workspaceId,
    AND: [
      { config: { path: ["managedBy"], equals: "agent-conversation" } },
      { config: { path: ["scope"], equals: "session" } },
      { config: { path: ["agentId"], equals: agentId } },
      { config: { path: ["ownerKind"], equals: ownerKind } },
      { config: { path: ["ownerId"], equals: ownerId } },
    ],
  };
}

export async function stopIdleAgentConversationSandboxes(): Promise<void> {
  assertRuntimeOwner();
  const { enabled: autoStopEnabled } = await getAgentSandboxAutoStopSettings();
  const idleBefore = Date.now() - 15 * 60_000;
  const reclaimBefore = Date.now() - 7 * 24 * 60 * 60_000;
  const sandboxes = await db.sandbox.findMany({
    where: {
      config: { path: ["managedBy"], equals: "agent-conversation" },
      OR: [
        {
          deployment: {
            status: { in: ["archiving", "stopping", "reclaiming"] },
          },
        },
        {
          deployment: { status: "deleting" },
          config: { path: ["deleteConversation"], equals: true },
        },
        {
          lastActiveAt: { lt: new Date(idleBefore) },
          deployment: { status: "running" },
        },
        {
          lastActiveAt: { lt: new Date(reclaimBefore) },
          deployment: { status: { in: ["stopped", "error"] } },
        },
      ],
    },
    include: {
      deployment: true,
      workSessions: {
        where: { status: { in: ["queued", "running"] } },
        take: 1,
      },
      a2aContexts: {
        include: { tasks: { where: activeSessionTaskWhere, take: 1 } },
      },
    },
  });
  for (const sandbox of sandboxes) {
    const config = managed(sandbox.config);
    if (
      config?.scope === "agent" &&
      config.readOnly === true &&
      sandbox.deployment.status === "archiving"
    ) {
      await enqueueSandboxOperation(
        sandbox.workspaceId,
        sandbox.id,
        async () => {
          await stopAgentSandboxSessionMcp(sandbox.id, sandbox.workspaceId);
          await killProcess(sandbox.deploymentId, {
            preventRestart: true,
            finalStatus: "archiving",
          });
          await stopDockerSandboxContainer(sandbox.id);
          await db.deployment.update({
            where: { id: sandbox.deploymentId },
            data: { status: "stopped" },
          });
        },
      ).catch((error) =>
        logSystemEvent("maintenance.sandboxes.archive_failed", {
          domain: "runtime",
          deploymentId: sandbox.deploymentId,
          error,
        }),
      );
      continue;
    }
    if (
      config?.scope !== "session" ||
      config.readOnly === true ||
      typeof config.ownerId !== "string" ||
      sandboxExecutionBusy(sandbox.id) ||
      accesses.get(sandbox.id)?.active ||
      sandbox.workSessions.length ||
      sandbox.a2aContexts.some((context) => context.tasks.length > 0)
    )
      continue;
    if (
      sandbox.deployment.status === "deleting" &&
      config.deleteConversation === true &&
      config.ownerKind === "conversation"
    ) {
      const conversationId = config.ownerId;
      await withAgentSessionMaintenanceLease(
        config.agentId,
        conversationId,
        async () => {
          const work = await db.workSession.findFirst({
            where: {
              workspaceId: sandbox.workspaceId,
              agentId: config.agentId,
              conversationId,
            },
            select: { id: true },
          });
          if (work) {
            // Work deletion calls back into this lifecycle module to remove the volume.
            // Load the Work cleanup path only when recovering its durable delete intent.
            const { deleteWorkSession } = await import("@/lib/work/sessions");
            await deleteWorkSession(sandbox.workspaceId, work.id);
          } else {
            await deleteAgentConversationSandboxes({
              workspaceId: sandbox.workspaceId,
              agentId: config.agentId,
              conversationId,
            });
          }
        },
      ).catch((error) => {
        if (!(error instanceof AgentExecutionBusyError))
          logSystemEvent("maintenance.sandboxes.delete_failed", {
            domain: "runtime",
            deploymentId: sandbox.deploymentId,
            error,
          });
      });
      continue;
    }
    await withAgentExecutionLease(
      { agentId: config.agentId, sessionId: config.ownerId, wait: false },
      async () => {
        const usedAt = Math.max(
          sandbox.lastActiveAt.getTime(),
          accesses.get(sandbox.id)?.usedAt ?? 0,
        );
        if (
          sandbox.deployment.status === "reclaiming" ||
          (["running", "stopped", "error"].includes(
            sandbox.deployment.status,
          ) &&
            usedAt < reclaimBefore)
        ) {
          await removeManagedSandbox(sandbox.id, sandbox.workspaceId, {
            reclaim: { usedBefore: reclaimBefore },
          });
        } else if (
          sandbox.deployment.status === "stopping" ||
          (sandbox.deployment.status === "running" &&
            autoStopEnabled &&
            usedAt < idleBefore)
        ) {
          await enqueueSandboxOperation(
            sandbox.workspaceId,
            sandbox.id,
            async () => {
              if (accesses.get(sandbox.id)?.active) return;
              if (sandbox.deployment.status !== "stopping") {
                if ((accesses.get(sandbox.id)?.usedAt ?? 0) >= idleBefore)
                  return;
                if (!(await terminalIdle(sandbox.deploymentId))) {
                  await recordSandboxActivity(sandbox.id);
                  return;
                }
              }
              await db.deployment.update({
                where: { id: sandbox.deploymentId },
                data: { status: "stopping" },
              });
              await stopAgentSandboxSessionMcp(sandbox.id, sandbox.workspaceId);
              await killProcess(sandbox.deploymentId, {
                finalStatus: "stopping",
              });
              await stopDockerSandboxContainer(sandbox.id);
              await db.deployment.update({
                where: { id: sandbox.deploymentId },
                data: { status: "stopped" },
              });
            },
          );
        }
      },
    ).catch((error) => {
      if (!(error instanceof AgentExecutionBusyError))
        logSystemEvent("maintenance.sandboxes.session_failed", {
          domain: "runtime",
          deploymentId: sandbox.deploymentId,
          error,
        });
    });
  }
}
