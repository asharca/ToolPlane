import "server-only";
import {
  workspaceAccessWhere,
  workspaceScopeWhere,
  type WorkspaceScope,
} from "@/lib/workspace/scope";
import { posix } from "node:path";
import { Prisma, type WorkSessionStatus } from "@prisma/client";
import { TERMINAL } from "@/lib/a2a/model";
import { db } from "@/lib/db";
import { defaultConversationRuntimeSession } from "@/lib/agents/conversation-mutations";
import { conversationTitleFromParts } from "@/lib/agents/conversation-title";
import {
  acquireConversationOperation,
  conversationOperationKey,
} from "@/lib/agents/conversation-operations";
import { deleteAgentConversationSandboxes } from "@/lib/agents/conversation-sandbox";
import {
  AgentExecutionBusyError,
  withAgentSessionDraftLease,
  withAgentSessionMaintenanceLease,
} from "@/lib/agents/agent-execution-gate";
import { deleteWorkspaceAttachmentFile } from "@/lib/attachments/storage";
import { AgentRevisionConfigSchema } from "@/lib/agents/revision-types";
import { resolveModelContext } from "@/lib/agents/model";
import type { ReasoningEffort } from "@/lib/agents/constants";
import type { ExecutableAgentRuntimeKind } from "@/lib/agents/runtime-kind";
import { selectNewSessionRevision } from "@/lib/agents/evolution/rollout-selection";
import { resolveAgentPiPackages } from "@/lib/agents/resolve";
import type {
  LoadedAgentPiPackages,
  ResolvedAgentPiPackage,
} from "@/lib/agents/resolve";
import type { ComposerReference } from "./composer-types";
import { resolveSubmittedAgentReferences } from "./agent-references";
import {
  claimWorkAttachments,
  workMessageParts,
  type PreparedWorkAttachment,
} from "@/lib/attachments/work";
import {
  canTransitionWorkSession,
  isWorkSessionReadOnly,
  READ_ONLY_WORK_SESSION_STATUSES,
} from "./state-machine";
import { insertWorkSession, updateWorkSessionStatus } from "./lifecycle";
import { workFailureText } from "./failures";
import type { AgentModelOverride } from "@/lib/agents/chat-body";
import {
  AGENT_MODEL_OVERRIDE_PART,
  resolveAgentModelOverride,
} from "@/lib/agents/turn-model";

type CreateWorkSessionInput = {
  workspaceId: string;
  a2aActorId?: string;
  uploadedById?: string;
  agentId: string;
  sandboxId?: string;
  task: string;
  acceptanceCriteria?: string;
  workingDirectory?: string;
  attachments?: PreparedWorkAttachment[];
  references?: ComposerReference[];
  reasoningEffort?: ReasoningEffort;
  modelOverride?: AgentModelOverride;
  scopedTokenId?: string;
  /** A conversation this user prewarmed from the composer; reused only if still claimable. */
  prewarmedConversationId?: string;
};

function withSnapshotScopedToken(
  snapshot: unknown,
  scopedTokenId: string | null | undefined,
): Prisma.InputJsonValue {
  const base =
    snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)
      ? { ...(snapshot as Record<string, unknown>) }
      : {};
  if (scopedTokenId) {
    base.scopedTokenId = scopedTokenId;
  } else {
    delete base.scopedTokenId;
  }
  return base as Prisma.InputJsonValue;
}

/** A prewarmed draft is reused while fresh; older drafts are only reaped. */
const PREWARM_REUSE_MS = 10 * 60_000;
const PREWARM_CLAIM_MS = 20 * 60_000;
const PREWARM_REAP_MS = 30 * 60_000;
const PREWARM_MAX_PER_USER = 4;

/** Everything a new Work session pins before its conversation exists. */
async function planNewWorkSession(
  tx: Prisma.TransactionClient,
  input: { workspaceId: string; agentId: string; sandboxId?: string },
) {
  const agent = await tx.agent.findFirst({
    where: { id: input.agentId, workspaceId: input.workspaceId },
    select: {
      id: true,
      workspaceId: true,
      providerId: true,
      model: true,
      runtimeKind: true,
      systemPrompt: true,
      maxSteps: true,
      servers: { select: { deploymentId: true } },
      skills: { select: { installedSkillId: true } },
      toolkits: {
        select: {
          toolkitId: true,
          toolkit: {
            select: {
              servers: { select: { deploymentId: true } },
              skills: { select: { installedSkillId: true } },
            },
          },
        },
      },
      knowledgeBases: { select: { knowledgeBaseId: true } },
      sandboxes: {
        where: { sandbox: { workspaceId: input.workspaceId } },
        select: {
          sandboxId: true,
          isDefault: true,
          sandbox: { select: { kind: true, network: true, config: true } },
        },
      },
    },
  });
  if (agent?.runtimeKind !== "pi-sdk") return null;
  const revision = await selectNewSessionRevision(tx, agent.id);
  const config = revision.config;
  const pinnedProvider =
    config.providerId && config.model
      ? await tx.modelProvider.findFirst({
          where: { id: config.providerId, workspaceId: input.workspaceId },
          include: { modelRecords: { where: { modelId: config.model } } },
        })
      : null;
  const modelContext =
    pinnedProvider && config.model
      ? resolveModelContext(pinnedProvider, config.model)
      : null;
  if (agent.sandboxes.length !== 1) return null;
  const link = agent.sandboxes[0];
  if (
    !link ||
    link.sandboxId !== config.sandboxTemplateId ||
    (input.sandboxId && input.sandboxId !== link.sandboxId) ||
    link.sandbox.kind !== "docker" ||
    link.sandbox.network === "none" ||
    (link.sandbox.config &&
      typeof link.sandbox.config === "object" &&
      !Array.isArray(link.sandbox.config) &&
      link.sandbox.config.readOnly === true)
  )
    return null;
  agent.providerId = config.providerId;
  agent.model = config.model;
  agent.systemPrompt = config.systemPrompt;
  agent.maxSteps = config.maxSteps;
  const pinnedPackages: NonNullable<LoadedAgentPiPackages["piPackages"]> = [];
  const [installs, releases] = config.packages.length
    ? await Promise.all([
        tx.marketInstall.findMany({
          where: {
            id: { in: config.packages.map((pin) => pin.marketInstallId) },
            targetWorkspaceId: input.workspaceId,
          },
          include: { listing: true },
        }),
        tx.marketRelease.findMany({
          where: { id: { in: config.packages.map((pin) => pin.releaseId) } },
        }),
      ])
    : [[], []];
  const installsById = new Map(
    installs.map((install) => [install.id, install]),
  );
  const releasesById = new Map(
    releases.map((release) => [release.id, release]),
  );
  for (const pin of config.packages) {
    const marketInstall = installsById.get(pin.marketInstallId);
    const release = releasesById.get(pin.releaseId);
    if (
      marketInstall?.listing.status !== "published" ||
      (marketInstall.status !== "ready" &&
        marketInstall.status !== "uninstalled") ||
      !release ||
      release.checksum !== pin.integrity ||
      release.listingId !== marketInstall.listingId
    )
      throw new Error("PI_PACKAGE_UNAVAILABLE");
    pinnedPackages.push({
      marketInstallId: pin.marketInstallId,
      marketInstall,
      releaseId: pin.releaseId,
      release,
    });
  }
  const piPackages = resolveAgentPiPackages({
    ...agent,
    agentRevisionId: revision.id,
    piPackages: pinnedPackages,
  });
  return {
    agent,
    revision,
    config,
    modelContext,
    sandboxId: link.sandboxId,
    piPackages,
    installsById,
  };
}
type NewWorkSessionPlan = NonNullable<
  Awaited<ReturnType<typeof planNewWorkSession>>
>;

async function createSessionConversation(
  tx: Prisma.TransactionClient,
  { agent, revision, piPackages, installsById }: NewWorkSessionPlan,
  data: {
    title: string | null;
    reasoningEffort: ReasoningEffort | null;
    prewarmedById?: string;
  },
) {
  const conversation = await tx.conversation.create({
    data: {
      agentId: agent.id,
      agentRevisionId: revision.id,
      legacyRevisionUnresolved: false,
      title: data.title,
      ...(data.reasoningEffort
        ? { reasoningEffort: data.reasoningEffort }
        : {}),
      ...(data.prewarmedById ? { prewarmedById: data.prewarmedById } : {}),
    },
  });
  await tx.piSessionPackageSet.create({
    data: {
      conversationId: conversation.id,
      packages: {
        create: piPackages.map((pkg) => ({
          marketInstallId: pkg.marketInstallId,
          releaseId: pkg.releaseId,
          checksum: pkg.checksum,
          resourceMap: (installsById.get(pkg.marketInstallId)?.resourceMap ??
            {}) as Prisma.InputJsonValue,
        })),
      },
    },
  });
  return tx.conversation.update({
    where: { id: conversation.id },
    data: defaultConversationRuntimeSession(agent.id, conversation.id),
  });
}

/** Atomically turns this user's fresh, unused draft into the session's conversation. */
async function claimPrewarmedConversation(
  tx: Prisma.TransactionClient,
  input: {
    conversationId: string;
    agentId: string;
    agentRevisionId: string;
    userId: string;
    title: string | null;
    reasoningEffort: ReasoningEffort | null;
  },
) {
  const claimed = await tx.conversation.updateMany({
    where: {
      id: input.conversationId,
      agentId: input.agentId,
      agentRevisionId: input.agentRevisionId,
      prewarmedById: input.userId,
      createdAt: { gt: new Date(Date.now() - PREWARM_CLAIM_MS) },
      workSession: null,
      messages: { none: {} },
    },
    data: {
      prewarmedById: null,
      title: input.title,
      reasoningEffort: input.reasoningEffort,
    },
  });
  if (claimed.count !== 1) return null;
  return tx.conversation.findUniqueOrThrow({
    where: { id: input.conversationId },
  });
}

/**
 * Creates (or reuses) a hidden draft conversation for the user's next Work
 * session with this Agent. The caller starts its sandbox; the first message
 * claims the draft, and unclaimed drafts are reaped with their sandbox.
 */
export async function prewarmWorkConversation(input: {
  workspaceId: string;
  agentId: string;
  userId: string;
}): Promise<string | null> {
  return db.$transaction(async (tx) => {
    const plan = await planNewWorkSession(tx, input);
    if (!plan) return null;
    const now = Date.now();
    const existing = await tx.conversation.findFirst({
      where: {
        agentId: plan.agent.id,
        agentRevisionId: plan.revision.id,
        prewarmedById: input.userId,
        createdAt: { gt: new Date(now - PREWARM_REUSE_MS) },
        workSession: null,
        messages: { none: {} },
      },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (existing) return existing.id;
    const drafts = await tx.conversation.count({
      where: {
        prewarmedById: input.userId,
        createdAt: { gt: new Date(now - PREWARM_REAP_MS) },
      },
    });
    if (drafts >= PREWARM_MAX_PER_USER) return null;
    const conversation = await createSessionConversation(tx, plan, {
      title: null,
      reasoningEffort: null,
      prewarmedById: input.userId,
    });
    return conversation.id;
  });
}

/** The user's own unclaimed draft for this Agent, while sending can still claim it. */
export function findClaimablePrewarmedConversation(input: {
  agentId: string;
  conversationId: string;
  userId: string;
}) {
  return db.conversation.findFirst({
    where: {
      id: input.conversationId,
      agentId: input.agentId,
      prewarmedById: input.userId,
      createdAt: { gt: new Date(Date.now() - PREWARM_CLAIM_MS) },
      workSession: null,
      messages: { none: {} },
    },
    select: { id: true },
  });
}

/** Unclaimed drafts past the claim window can no longer be used; remove them. */
export async function reapPrewarmedConversations(): Promise<void> {
  const stale = await db.conversation.findMany({
    where: {
      prewarmedById: { not: null },
      createdAt: { lt: new Date(Date.now() - PREWARM_REAP_MS) },
    },
    select: {
      id: true,
      agentId: true,
      agent: { select: { workspaceId: true } },
    },
    take: 20,
  });
  for (const draft of stale) {
    try {
      await deleteAgentConversationSandboxes(
        {
          workspaceId: draft.agent.workspaceId,
          agentId: draft.agentId,
          conversationId: draft.id,
        },
        async () => {
          await db.conversation.deleteMany({
            where: { id: draft.id, prewarmedById: { not: null } },
          });
        },
      );
    } catch (error) {
      // A busy Agent keeps its draft until a later pass; others still proceed.
      if (!(error instanceof AgentExecutionBusyError)) throw error;
    }
  }
}

export type WorkSessionTransitionResult =
  | { ok: true; changed: boolean; status: WorkSessionStatus }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "invalid_input" }
  | { ok: false; reason: "invalid_transition"; status: WorkSessionStatus };

export type WorkSessionDeleteErrorCode = "work_active";

export class WorkSessionDeleteError extends Error {
  constructor(
    readonly code: WorkSessionDeleteErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WorkSessionDeleteError";
  }
}

const workSessionClientInclude = {
  a2aActor: { select: { name: true } },
  agent: {
    select: {
      id: true,
      workspaceId: true,
      name: true,
      runtimeKind: true,
      retiredAt: true,
    },
  },
  agentRevision: {
    select: { id: true, agentId: true, version: true, config: true },
  },
  sandbox: {
    select: {
      id: true,
      name: true,
      kind: true,
      deploymentId: true,
      deployment: { select: { status: true } },
    },
  },
  conversation: {
    include: {
      messages: {
        where: { supersededAt: null },
        orderBy: [{ createdAt: "asc" as const }, { id: "asc" as const }],
      },
    },
  },
} satisfies Prisma.WorkSessionInclude;

const workSessionSummaryBaseInclude = {
  agent: {
    select: { id: true, name: true, runtimeKind: true, retiredAt: true },
  },
  agentRevision: {
    select: { id: true, agentId: true, version: true, config: true },
  },
} as const satisfies Prisma.WorkSessionInclude;
const workSessionSummaryInclude = {
  ...workSessionSummaryBaseInclude,
  sandbox: {
    select: {
      id: true,
      name: true,
      kind: true,
      deploymentId: true,
      deployment: { select: { status: true } },
    },
  },
} as const satisfies Prisma.WorkSessionInclude;
const workSessionExecutionSelect = {
  agentId: true,
  agentRevisionId: true,
  legacyRevisionUnresolved: true,
  runtimeKind: true,
  runtimeSnapshot: true,
  status: true,
  conversationId: true,
  agent: { select: { runtimeKind: true, retiredAt: true } },
  agentRevision: {
    select: { id: true, agentId: true, version: true, config: true },
  },
  conversation: {
    select: { agentRevisionId: true, legacyRevisionUnresolved: true },
  },
} satisfies Prisma.WorkSessionSelect;

export function normalizeWorkDirectory(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 1_000 || value.includes("\0"))
    return null;
  const input =
    value
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\/(?:opt\/data\/workspace|workspace)(?:\/|$)/, "") || ".";
  if (input.startsWith("/")) return null;
  const normalized = posix.normalize(input);
  if (normalized === ".." || normalized.startsWith("../")) return null;
  return normalized === "." ? "." : normalized.replace(/^\.\//, "");
}

export function workSessionWorkingDirectory(
  value: Prisma.JsonValue | null,
): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return ".";
  return (
    normalizeWorkDirectory(
      (value as { workingDirectory?: unknown }).workingDirectory,
    ) ?? "."
  );
}
export function workSessionRevisionMetadata(
  session: {
    status: WorkSessionStatus;
    agentId: string;
    agentRevisionId: string | null;
    legacyRevisionUnresolved: boolean;
    runtimeKind: string;
    runtimeSnapshot: unknown;
    agent: { runtimeKind: string; retiredAt: Date | null };
    agentRevision: {
      id: string;
      agentId: string;
      version?: number;
      config: unknown;
    } | null;
    conversation?: {
      agentRevisionId: string | null;
      legacyRevisionUnresolved: boolean;
    };
  },
  parsedRevisionCache?: Map<
    string,
    ReturnType<typeof AgentRevisionConfigSchema.safeParse>
  >,
) {
  const revision = session.agentRevision;
  const validRevision =
    revision &&
    revision.id === session.agentRevisionId &&
    revision.agentId === session.agentId;
  let parsed = null;
  if (validRevision) {
    const cached = parsedRevisionCache?.get(revision.id);
    if (cached) {
      parsed = cached;
    } else {
      parsed = AgentRevisionConfigSchema.safeParse(revision.config);
      parsedRevisionCache?.set(revision.id, parsed);
    }
  }
  const config = parsed?.success ? parsed.data : null;
  const saved =
    session.runtimeSnapshot && typeof session.runtimeSnapshot === "object"
      ? (session.runtimeSnapshot as Record<string, unknown>)
      : {};
  const snapshotMatches =
    config &&
    saved.providerId === config.providerId &&
    saved.model === config.model;
  return {
    agentRevisionId: session.agentRevisionId,
    agentRevisionVersion: revision?.version ?? null,
    legacyRevisionUnresolved: session.legacyRevisionUnresolved,
    readOnly:
      isWorkSessionReadOnly(session.status) ||
      session.runtimeKind !== "pi-sdk" ||
      session.legacyRevisionUnresolved ||
      !config ||
      session.agent.runtimeKind !== session.runtimeKind ||
      config.runtimeKind !== session.runtimeKind ||
      Boolean(session.agent.retiredAt) ||
      Boolean(
        session.conversation &&
          (session.conversation.legacyRevisionUnresolved ||
            session.conversation.agentRevisionId !== session.agentRevisionId),
      ),
    runtimeKind: config?.runtimeKind ?? session.runtimeKind,
    modelName:
      snapshotMatches && typeof saved.modelName === "string"
        ? saved.modelName
        : (config?.model ??
          (typeof saved.model === "string" ? saved.model : null)),
    contextWindow:
      snapshotMatches &&
      typeof saved.contextWindow === "number" &&
      saved.contextWindow > 0
        ? saved.contextWindow
        : null,
    contextWindowEstimated:
      !snapshotMatches || saved.contextWindowEstimated !== false,
  };
}

export function assertWorkPiPackageSnapshot(
  _runtimeKind: ExecutableAgentRuntimeKind,
  value: unknown,
  piPackages: readonly ResolvedAgentPiPackage[],
): void {
  const saved =
    value && typeof value === "object" && "piPackages" in value
      ? value.piPackages
      : null;
  if (
    !Array.isArray(saved) ||
    saved.length !== piPackages.length ||
    !saved.every((item, index) => {
      const current = piPackages[index];
      return (
        item &&
        typeof item === "object" &&
        item.marketInstallId === current.marketInstallId &&
        item.releaseId === current.releaseId &&
        item.checksum === current.checksum &&
        item.mcpBindingsChecksum === current.mcpBindingsChecksum
      );
    })
  )
    throw new Error("PI_SDK_PACKAGE_SET_CHANGED");
}

export async function createWorkSession(input: CreateWorkSessionInput) {
  const task = input.task.trim();
  const attachments = input.attachments ?? [];
  const { uploadedById } = input;
  if (
    (!task && !attachments.length && !input.references?.length) ||
    task.length > 20_000 ||
    (attachments.length && !uploadedById)
  )
    return null;
  const title = conversationTitleFromParts([
    {
      type: "text",
      text:
        task ||
        input.references?.[0]?.label ||
        input.attachments?.[0]?.name ||
        "",
    },
  ]);
  const workingDirectory = normalizeWorkDirectory(
    input.workingDirectory ?? ".",
  );
  if (!workingDirectory) return null;
  const acceptanceCriteria =
    input.acceptanceCriteria?.trim().slice(0, 20_000) || null;
  return db.$transaction(async (tx) => {
    const plan = await planNewWorkSession(tx, input);
    if (!plan) return null;
    const { agent, revision, config, modelContext, sandboxId, piPackages } =
      plan;
    if (input.modelOverride)
      await resolveAgentModelOverride(
        input.workspaceId,
        input.modelOverride,
        agent.runtimeKind,
        tx,
      );
    const references = await resolveSubmittedAgentReferences(
      tx,
      {
        workspaceId: input.workspaceId,
        agentId: agent.id,
        agentRevisionId: revision.id,
      },
      config,
      input.references,
    );
    const reasoningEffort =
      input.reasoningEffort && input.reasoningEffort !== "default"
        ? input.reasoningEffort
        : null;
    // Attachments are copied while a new workspace initializes; a prewarmed
    // workspace is already initialized, so those turns start a fresh session.
    const draft =
      input.prewarmedConversationId && input.a2aActorId && !attachments.length
        ? await claimPrewarmedConversation(tx, {
            conversationId: input.prewarmedConversationId,
            agentId: agent.id,
            agentRevisionId: revision.id,
            userId: input.a2aActorId,
            title,
            reasoningEffort,
          })
        : null;
    const conversation =
      draft ??
      (await createSessionConversation(tx, plan, { title, reasoningEffort }));
    if (attachments.length && uploadedById) {
      await claimWorkAttachments(tx, {
        workspaceId: input.workspaceId,
        userId: uploadedById,
        conversationId: conversation.id,
        attachments,
      });
    }
    await tx.message.create({
      data: {
        conversationId: conversation.id,
        role: "user",
        parts: [
          ...workMessageParts(task, attachments, references),
          ...(input.modelOverride
            ? [{ type: AGENT_MODEL_OVERRIDE_PART, data: input.modelOverride }]
            : []),
        ],
        textCharacters:
          task.length +
          references.reduce((total, item) => total + item.text.length, 0),
      },
    });
    return insertWorkSession(tx, "queued", {
      workspaceId: input.workspaceId,
      agentId: agent.id,
      agentRevisionId: revision.id,
      legacyRevisionUnresolved: false,
      sandboxId: draft?.sandboxId ?? null,
      conversationId: conversation.id,
      a2aActorId: input.a2aActorId,
      task,
      title,
      acceptanceCriteria,
      runtimeKind: agent.runtimeKind,
      runtimeSnapshot: {
        agentRevisionId: revision.id,
        providerId: agent.providerId,
        model: agent.model,
        modelName: modelContext?.modelName ?? config.model,
        contextWindow: modelContext?.maxTokens ?? null,
        contextWindowEstimated: modelContext?.estimated ?? true,
        systemPrompt: agent.systemPrompt,
        agentMaxSteps: agent.maxSteps,
        ...(agent.runtimeKind === "pi-sdk"
          ? {
              piPackages: piPackages.map(
                ({
                  marketInstallId,
                  releaseId,
                  checksum,
                  mcpBindingsChecksum,
                }) => ({
                  marketInstallId,
                  releaseId,
                  checksum,
                  ...(mcpBindingsChecksum ? { mcpBindingsChecksum } : {}),
                }),
              ),
            }
          : {}),
        deploymentIds: config.mcpGrants.map((grant) => grant.deploymentId),
        installedSkillIds: config.skills.map((skill) => skill.installedSkillId),
        knowledgeBaseIds: config.knowledgeBaseIds,
        sandboxId,
        workingDirectory,
        ...(input.scopedTokenId ? { scopedTokenId: input.scopedTokenId } : {}),
      },
    });
  });
}

export function cancelWorkSession(workspaceId: string, workSessionId: string) {
  const now = new Date();
  return db.$transaction(async (tx): Promise<WorkSessionTransitionResult> => {
    const cancelling = await updateWorkSessionStatus(
      tx,
      { id: workSessionId, workspaceId, status: "running" },
      { status: "cancelling", cancelRequestedAt: now },
    );
    if (cancelling.count) {
      return { ok: true, changed: true, status: "cancelling" };
    }
    const stopped = await updateWorkSessionStatus(
      tx,
      {
        id: workSessionId,
        workspaceId,
        status: { in: ["queued", "waiting_user"] },
      },
      {
        status: "idle",
        error: null,
        waitingQuestion: null,
        cancelRequestedAt: now,
        completedAt: now,
      },
    );
    if (stopped.count) return { ok: true, changed: true, status: "idle" };
    const current = await tx.workSession.findFirst({
      where: { id: workSessionId, workspaceId },
      select: { status: true },
    });
    if (!current) return { ok: false, reason: "not_found" };
    if (current.status === "cancelling" || current.status === "cancelled") {
      return {
        ok: true,
        changed: false,
        status: current.status,
      };
    }
    return { ok: false, reason: "invalid_transition", status: current.status };
  });
}

export async function finalizeWorkSessionCancellation(
  workspaceId: string,
  workSessionId: string,
) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id=${workspaceId} FOR UPDATE`;
    const work = await tx.workSession.findFirst({
      where: { id: workSessionId, workspaceId, status: "cancelling" },
      select: { agentId: true },
    });
    if (!work) return false;
    const active = await tx.$queryRaw<{ id: string }[]>`
      SELECT root.id FROM "A2AEntryBinding" binding
      JOIN "A2AContext" ctx ON ctx.id = binding."contextId"
      JOIN "A2ATask" root ON root."contextId" = ctx.id AND root."parentTaskId" IS NULL
      WHERE binding.kind = 'work' AND binding."sourceId" = ${workSessionId}
        AND ctx."workspaceId" = ${workspaceId} AND ctx."agentId" = ${work.agentId}
        AND (root.state NOT IN (${Prisma.join(TERMINAL)}) OR EXISTS (
          SELECT 1 FROM "A2ATask" child
          JOIN "A2AContext" child_ctx ON child_ctx.id = child."contextId"
          WHERE child."rootTaskId" = root.id AND child_ctx."workspaceId" = ${workspaceId}
            AND child.state NOT IN (${Prisma.join(TERMINAL)})
        )) LIMIT 1`;
    if (active.length) return false;
    const result = await updateWorkSessionStatus(
      tx,
      { id: workSessionId, workspaceId, status: "cancelling" },
      {
        status: "idle",
        error: null,
        waitingQuestion: null,
        completedAt: new Date(),
      },
    );
    return result.count === 1;
  });
}

// Admission must commit before deletion can take the session maintenance lease;
// otherwise a concurrent input could requeue a session being removed.
async function withWorkSessionInputLease(
  workspaceId: string,
  workSessionId: string,
  update: (
    tx: Prisma.TransactionClient,
  ) => Promise<WorkSessionTransitionResult>,
): Promise<WorkSessionTransitionResult> {
  const work = await db.workSession.findFirst({
    where: { id: workSessionId, workspaceId },
    select: { agentId: true, conversationId: true, status: true },
  });
  if (!work) return { ok: false, reason: "not_found" };
  try {
    return await withAgentSessionDraftLease(
      work.agentId,
      work.conversationId,
      () => db.$transaction(update),
    );
  } catch (error) {
    if (!(error instanceof AgentExecutionBusyError)) throw error;
    return { ok: false, reason: "invalid_transition", status: work.status };
  }
}

export async function resumeWorkSession(
  scope: WorkspaceScope,
  workSessionId: string,
  options?: { scopedTokenId?: string | null },
): Promise<WorkSessionTransitionResult> {
  return withWorkSessionInputLease(scope.id, workSessionId, async (tx) => {
    const work = await tx.workSession.findFirst({
      where: { id: workSessionId, workspace: workspaceScopeWhere(scope) },
      select: workSessionExecutionSelect,
    });
    if (!work) return { ok: false, reason: "not_found" } as const;
    if (work.status !== "failed" || workSessionRevisionMetadata(work).readOnly)
      return {
        ok: false,
        reason: "invalid_transition",
        status: work.status,
      } as const;
    const prevSnapshot =
      options?.scopedTokenId !== undefined
        ? (
            await tx.workSession.findUnique({
              where: { id: workSessionId },
              select: { runtimeSnapshot: true },
            })
          )?.runtimeSnapshot
        : undefined;
    const updated = await updateWorkSessionStatus(
      tx,
      {
        id: workSessionId,
        workspace: workspaceScopeWhere(scope),
        status: "failed",
        runtimeKind: work.runtimeKind,
        agentRevisionId: work.agentRevisionId,
        legacyRevisionUnresolved: false,
        agent: { runtimeKind: work.runtimeKind, retiredAt: null },
        conversation: {
          agentRevisionId: work.agentRevisionId,
          legacyRevisionUnresolved: false,
        },
      },
      {
        status: "queued",
        a2aActorId: scope.actorUserId,
        result: null,
        error: null,
        waitingQuestion: null,
        completedAt: null,
        cancelRequestedAt: null,
        ...(options?.scopedTokenId !== undefined
          ? {
              runtimeSnapshot: withSnapshotScopedToken(
                prevSnapshot,
                options.scopedTokenId,
              ),
            }
          : {}),
      },
    );
    return updated.count === 1
      ? ({ ok: true, changed: true, status: "queued" } as const)
      : ({
          ok: false,
          reason: "invalid_transition",
          status: work.status,
        } as const);
  });
}

export async function appendWorkSessionInput(
  workspaceId: string,
  workSessionId: string,
  input: string,
  options: {
    a2aActorId?: string;
    uploadedById?: string;
    attachments?: PreparedWorkAttachment[];
    references?: ComposerReference[];
    reasoningEffort?: ReasoningEffort;
    modelOverride?: AgentModelOverride;
    scopedTokenId?: string | null;
  } = {},
): Promise<WorkSessionTransitionResult> {
  const text = input.trim();
  const attachments = options.attachments ?? [];
  const { uploadedById } = options;
  if (
    (!text && !attachments.length && !options.references?.length) ||
    text.length > 20_000 ||
    (attachments.length && !uploadedById)
  )
    return { ok: false, reason: "invalid_input" };

  return withWorkSessionInputLease(workspaceId, workSessionId, async (tx) => {
    const work = await tx.workSession.findFirst({
      where: { id: workSessionId, workspaceId },
      select: workSessionExecutionSelect,
    });
    if (!work) return { ok: false, reason: "not_found" } as const;
    if (!work.agentRevision || workSessionRevisionMetadata(work).readOnly)
      return {
        ok: false,
        reason: "invalid_transition",
        status: work.status,
      } as const;
    if (!canTransitionWorkSession(work.status, "queued")) {
      return {
        ok: false,
        reason: "invalid_transition",
        status: work.status,
      } as const;
    }
    if (options.modelOverride)
      await resolveAgentModelOverride(
        workspaceId,
        options.modelOverride,
        work.runtimeKind,
        tx,
      );
    const references = await resolveSubmittedAgentReferences(
      tx,
      {
        workspaceId,
        agentId: work.agentId,
        agentRevisionId: work.agentRevision.id,
      },
      AgentRevisionConfigSchema.parse(work.agentRevision.config),
      options.references,
    );

    const prevSnapshot =
      options.scopedTokenId !== undefined
        ? (
            await tx.workSession.findUnique({
              where: { id: workSessionId },
              select: { runtimeSnapshot: true },
            })
          )?.runtimeSnapshot
        : undefined;
    const updated = await updateWorkSessionStatus(
      tx,
      { id: workSessionId, workspaceId, status: work.status },
      {
        status: "queued",
        ...(options.a2aActorId ? { a2aActorId: options.a2aActorId } : {}),
        result: null,
        artifacts: [],
        error: null,
        waitingQuestion: null,
        completedAt: null,
        cancelRequestedAt: null,
        ...(options.scopedTokenId !== undefined
          ? {
              runtimeSnapshot: withSnapshotScopedToken(
                prevSnapshot,
                options.scopedTokenId,
              ),
            }
          : {}),
      },
    );
    if (updated.count !== 1) {
      return {
        ok: false,
        reason: "invalid_transition",
        status: work.status,
      } as const;
    }
    if (options.reasoningEffort) {
      await tx.conversation.update({
        where: { id: work.conversationId },
        data: {
          reasoningEffort:
            options.reasoningEffort === "default"
              ? null
              : options.reasoningEffort,
        },
      });
    }
    if (attachments.length && uploadedById) {
      await claimWorkAttachments(tx, {
        workspaceId,
        userId: uploadedById,
        conversationId: work.conversationId,
        attachments,
      });
    }
    await tx.message.create({
      data: {
        conversationId: work.conversationId,
        role: "user",
        parts: [
          ...workMessageParts(text, attachments, references),
          ...(options.modelOverride
            ? [{ type: AGENT_MODEL_OVERRIDE_PART, data: options.modelOverride }]
            : []),
        ],
        textCharacters:
          text.length +
          references.reduce((total, item) => total + item.text.length, 0),
      },
    });
    return { ok: true, changed: true, status: "queued" } as const;
  });
}

export async function listWorkSessions(
  workspaceId: string,
  agentId?: string,
  options?: { includeSandbox?: boolean; limit?: number },
) {
  const includeSandbox = options?.includeSandbox ?? true;
  const where: Prisma.WorkSessionWhereInput = {
    workspaceId,
    status: { notIn: READ_ONLY_WORK_SESSION_STATUSES },
    ...(agentId ? { agentId } : {}),
  };
  const orderBy: Prisma.WorkSessionOrderByWithRelationInput[] = [
    { createdAt: "desc" },
    { id: "desc" },
  ];
  const take = options?.limit ?? 200;
  const sessions = includeSandbox
    ? await db.workSession.findMany({
        omit: { uiProjection: true, uiLease: true },
        where,
        orderBy,
        take,
        include: workSessionSummaryInclude,
      })
    : (
        await db.workSession.findMany({
          omit: { uiProjection: true, uiLease: true },
          where,
          orderBy,
          take,
          include: workSessionSummaryBaseInclude,
        })
      ).map((session) => ({
        ...session,
        sandbox: null as Prisma.WorkSessionGetPayload<{
          include: typeof workSessionSummaryInclude;
        }>["sandbox"],
      }));
  const parsedRevisionCache = new Map<
    string,
    ReturnType<typeof AgentRevisionConfigSchema.safeParse>
  >();
  return sessions.map((session) => ({
    ...session,
    error: workFailureText(session.error),
    ...workSessionRevisionMetadata(session, parsedRevisionCache),
  }));
}

export async function getWorkSession(
  workspaceId: string,
  workSessionId: string,
  agentId?: string,
  conversationId?: string,
) {
  const session = await db.workSession.findFirst({
    omit: { uiProjection: true, uiLease: true },
    where: {
      id: workSessionId,
      workspaceId,
      ...(agentId ? { agentId } : {}),
      ...(conversationId ? { conversationId } : {}),
    },
    include: workSessionClientInclude,
  });
  return session
    ? {
        ...session,
        error: workFailureText(session.error),
        ...workSessionRevisionMetadata(session),
      }
    : null;
}

export async function getWorkSessionForUser(
  userId: string,
  workSessionId: string,
) {
  const session = await db.workSession.findFirst({
    omit: { uiProjection: true, uiLease: true },
    where: {
      id: workSessionId,
      workspace: workspaceAccessWhere(userId),
    },
    include: workSessionClientInclude,
  });
  return session &&
    session.agent.workspaceId === session.workspaceId &&
    session.agentId === session.conversation.agentId
    ? {
        ...session,
        error: workFailureText(session.error),
        ...workSessionRevisionMetadata(session),
      }
    : null;
}

export async function deleteWorkSession(
  workspaceId: string,
  workSessionId: string,
): Promise<boolean> {
  const target = await db.workSession.findFirst({
    where: {
      id: workSessionId,
      workspaceId,
      agent: { workspaceId },
      conversation: { agent: { workspaceId } },
    },
    select: {
      agentId: true,
      conversationId: true,
      conversation: { select: { agentId: true, runtimeSessionKey: true } },
    },
  });
  if (!target || target.agentId !== target.conversation.agentId) return false;
  const releaseOperation = acquireConversationOperation(
    conversationOperationKey({
      id: target.conversationId,
      runtimeSessionKey: target.conversation.runtimeSessionKey,
    }),
    "delete",
  );
  if (!releaseOperation) throw new AgentExecutionBusyError();
  try {
    return await withAgentSessionMaintenanceLease(
      target.agentId,
      target.conversationId,
      async () => {
        const work = await db.workSession.findFirst({
          where: {
            id: workSessionId,
            workspaceId,
            agentId: target.agentId,
            agent: { workspaceId },
            conversation: {
              agentId: target.agentId,
              agent: { workspaceId },
            },
          },
          select: { conversationId: true, status: true },
        });
        if (!work) return false;
        if (
          !["idle", "completed", "failed", "cancelled", "archived"].includes(
            work.status,
          )
        )
          throw new WorkSessionDeleteError(
            "work_active",
            "Work is queued or running. Stop it before deleting the conversation.",
          );
        await deleteAgentConversationSandboxes(
          {
            workspaceId,
            agentId: target.agentId,
            conversationId: work.conversationId,
          },
          async () => {
            const attachments = await db.workspaceAttachment.findMany({
              where: {
                workspaceId,
                conversationId: work.conversationId,
                status: "ready",
              },
              select: { storagePath: true },
            });
            for (const attachment of attachments)
              await deleteWorkspaceAttachmentFile(
                workspaceId,
                attachment.storagePath,
              );
            await db.conversation.delete({
              where: { id: work.conversationId },
            });
          },
        );
        return true;
      },
    );
  } finally {
    releaseOperation();
  }
}
