import "server-only";
import { Role, SendMessageRequest } from "@a2a-js/sdk";
import type { Prisma, WorkSessionStatus } from "@prisma/client";
import { db } from "@/lib/db";
import {
  resolveWorkspaceScope,
  workspaceScopeWhere,
  type WorkspaceScope,
} from "@/lib/workspace/scope";
import { logSystemEvent } from "@/lib/observability/system";
import { TERMINAL } from "@/lib/a2a/model";
import { isManageableAgent } from "@/lib/agents/action-access";
import {
  AgentExecutionBusyError,
  withAgentSessionMaintenanceLease,
} from "@/lib/agents/agent-execution-gate";
import { SandboxExecutionBusyError } from "@/lib/agents/sandbox-execution-gate";
import {
  acquireConversationOperation,
  assertChannelConversationIdle,
  CHANNEL_TURN_ENTRY_KINDS,
  ConversationOperationError,
  conversationOperationKey,
} from "@/lib/agents/conversation-operations";
import {
  activeSessionTaskWhere,
  canReclaimSessionSandbox,
  ConversationSandboxBusyError,
  deleteAgentConversationSandboxes,
  ownsSessionSandbox,
  reclaimableSessionSandboxWhere,
  reclaimAgentSessionSandbox,
} from "@/lib/agents/conversation-sandbox";
import { ENTRY_KINDS, conversationEntryFilter } from "@/lib/agents/entry-kinds";
import {
  deleteIdleAgentContexts,
  idleAgentContextWhere,
} from "@/lib/agents/execution/worker";
import { deleteWorkspaceAttachmentFile } from "@/lib/attachments/storage";
import { SandboxActiveAccessError } from "@/lib/sandboxes/lifecycle";
import { deleteWorkSession, WorkSessionDeleteError } from "./sessions";

export const WORK_CLEANUP_KINDS = ["work", "channel", "a2a"] as const;
export type WorkCleanupKind = (typeof WORK_CLEANUP_KINDS)[number];
export type WorkCleanupAction = "release" | "delete";
export type WorkCleanupFailureCode =
  | "not_found"
  | "not_eligible"
  | "work_active"
  | "sandbox_busy"
  | "forbidden"
  | "failed";

const WORK_CLEANUP_PREVIEW_LIMIT = 500;
export const WORK_CLEANUP_BATCH_LIMIT = 20;
export const WORK_CLEANUP_MAX_IDLE_DAYS = 365;

/** The statuses DELETE /api/v1/work-sessions/[id] accepts. */
const CLEANABLE_STATUSES: WorkSessionStatus[] = [
  "idle",
  "completed",
  "failed",
  "cancelled",
  "archived",
];
const ACTIVE_STATUSES: WorkSessionStatus[] = [
  "queued",
  "running",
  "waiting_user",
  "cancelling",
];

type WorkCleanupInput = {
  scope: WorkspaceScope;
  agentId: string;
  action: WorkCleanupAction;
  idleDays: number;
};
type CleanupTarget = { kind: WorkCleanupKind; id: string };
type Candidate = CleanupTarget & {
  title: string | null;
  lastActiveAt: Date;
  hasSandbox: boolean;
};
/** Oldest candidates of one kind, at most one past the preview limit. */
type KindPreview = { candidates: Candidate[]; skipped: number; more: boolean };
type CleanupResult = WorkCleanupFailureCode | null;

const sandboxSelect = {
  kind: true,
  config: true,
  deployment: { select: { status: true } },
} satisfies Prisma.SandboxSelect;

/** Last activity before this instant is eligible; 0 days admits anything not running. */
function activityCutoff(idleDays: number): Date {
  return new Date(Date.now() - idleDays * 24 * 60 * 60_000);
}

function oldestFirst(a: Candidate, b: Candidate): number {
  return (
    a.lastActiveAt.getTime() - b.lastActiveAt.getTime() ||
    (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

function limited(candidates: Candidate[], skipped: number): KindPreview {
  candidates.sort(oldestFirst);
  return {
    candidates: candidates.slice(0, WORK_CLEANUP_PREVIEW_LIMIT + 1),
    skipped,
    more: candidates.length > WORK_CLEANUP_PREVIEW_LIMIT,
  };
}

/**
 * Channel and A2A history belongs to the whole Agent, not to one member's Work:
 * cleaning it needs the same Agent management authority as its settings.
 */
async function agentManageScope(
  scope: WorkspaceScope,
  agentId: string,
): Promise<WorkspaceScope<"agents"> | null> {
  const [manage, manageable] = await Promise.all([
    resolveWorkspaceScope({ id: scope.id }, scope.actorUserId, "agents"),
    isManageableAgent(scope.id, agentId),
  ]);
  return manage && manageable ? manage : null;
}

// Work

/** Work sessions of this Agent the actor may delete through the single DELETE route. */
function agentWorkWhere(
  scope: WorkspaceScope,
  agentId: string,
): Prisma.WorkSessionWhereInput {
  return {
    workspaceId: scope.id,
    workspace: workspaceScopeWhere(scope),
    agentId,
    agent: { workspaceId: scope.id },
    conversation: { agentId },
  };
}

/** Last activity is the Work record's last write: turns, status, title and input all touch it. */
async function previewWork(
  input: WorkCleanupInput,
  cutoff: Date,
): Promise<KindPreview> {
  const { scope, agentId, action } = input;
  const contexts = await db.a2AContext.findMany({
    where: {
      workspaceId: scope.id,
      agentId,
      targetKind: "local",
      tasks: { some: activeSessionTaskWhere },
    },
    select: { entryBindings: { select: { sourceId: true } } },
  });
  // Entry sources are conversation or Work IDs; both are globally unique.
  const busySources = [
    ...new Set(
      contexts.flatMap((context) =>
        context.entryBindings.map((entry) => entry.sourceId),
      ),
    ),
  ];
  const busy: Prisma.WorkSessionWhereInput | null = busySources.length
    ? {
        OR: [
          { id: { in: busySources } },
          { conversationId: { in: busySources } },
        ],
      }
    : null;
  const due: Prisma.WorkSessionWhereInput[] = [
    agentWorkWhere(scope, agentId),
    { updatedAt: { lt: cutoff } },
    ...(action === "release"
      ? [
          {
            conversation: {
              sandbox: { is: reclaimableSessionSandboxWhere("conversation") },
            },
          },
        ]
      : []),
  ];
  const [rows, skipped] = await Promise.all([
    db.workSession.findMany({
      where: {
        AND: [
          ...due,
          { status: { in: CLEANABLE_STATUSES } },
          ...(busy ? [{ NOT: busy }] : []),
        ],
      },
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: WORK_CLEANUP_PREVIEW_LIMIT + 1,
      select: {
        id: true,
        title: true,
        updatedAt: true,
        conversationId: true,
        conversation: { select: { sandbox: { select: sandboxSelect } } },
      },
    }),
    db.workSession.count({
      where: {
        AND: [
          ...due,
          {
            OR: [
              { status: { notIn: CLEANABLE_STATUSES } },
              ...(busy ? [busy] : []),
            ],
          },
        ],
      },
    }),
  ]);
  const candidates: Candidate[] = [];
  for (const row of rows) {
    const owner = { kind: "conversation", id: row.conversationId } as const;
    const sandbox = row.conversation.sandbox;
    if (
      action === "release" &&
      !(sandbox && canReclaimSessionSandbox(owner, sandbox))
    )
      continue;
    candidates.push({
      kind: "work",
      id: row.id,
      title: row.title,
      lastActiveAt: row.updatedAt,
      hasSandbox: Boolean(sandbox && ownsSessionSandbox(owner, sandbox)),
    });
  }
  return {
    ...limited(candidates, skipped),
    more: rows.length > WORK_CLEANUP_PREVIEW_LIMIT,
  };
}

type CheckedWork =
  | { code: WorkCleanupFailureCode }
  | { conversationId: string; runtimeSessionKey: string | null };

async function checkWork(
  input: WorkCleanupInput,
  cutoff: Date,
  workSessionId: string,
): Promise<CheckedWork> {
  const work = await db.workSession.findFirst({
    where: {
      AND: [agentWorkWhere(input.scope, input.agentId), { id: workSessionId }],
    },
    select: {
      status: true,
      updatedAt: true,
      conversationId: true,
      conversation: {
        select: {
          runtimeSessionKey: true,
          sandbox: { select: sandboxSelect },
        },
      },
    },
  });
  if (!work) return { code: "not_found" };
  if (ACTIVE_STATUSES.includes(work.status)) return { code: "work_active" };
  if (!CLEANABLE_STATUSES.includes(work.status) || work.updatedAt >= cutoff)
    return { code: "not_eligible" };
  const openTask = await db.a2AContext.findFirst({
    where: {
      workspaceId: input.scope.id,
      agentId: input.agentId,
      targetKind: "local",
      entryBindings: {
        some: conversationEntryFilter({
          conversation: work.conversationId,
          workSession: workSessionId,
        }),
      },
      tasks: { some: activeSessionTaskWhere },
    },
    select: { id: true },
  });
  if (openTask) return { code: "work_active" };
  const sandbox = work.conversation.sandbox;
  if (
    input.action === "release" &&
    !(
      sandbox &&
      canReclaimSessionSandbox(
        { kind: "conversation", id: work.conversationId },
        sandbox,
      )
    )
  )
    return { code: "not_eligible" };
  return {
    conversationId: work.conversationId,
    runtimeSessionKey: work.conversation.runtimeSessionKey,
  };
}

async function cleanupWork(
  input: WorkCleanupInput,
  cutoff: Date,
  workSessionId: string,
): Promise<CleanupResult> {
  const target = await checkWork(input, cutoff, workSessionId);
  if ("code" in target) return target.code;
  // Re-check under the session lease: the Work may have resumed since.
  const underLease = (operation: () => Promise<boolean>) =>
    withAgentSessionMaintenanceLease<CleanupResult>(
      input.agentId,
      target.conversationId,
      async () => {
        const current = await checkWork(input, cutoff, workSessionId);
        if ("code" in current) return current.code;
        if (await operation()) return null;
        return input.action === "delete" ? "not_found" : "not_eligible";
      },
    );
  if (input.action === "delete")
    return underLease(() => deleteWorkSession(input.scope.id, workSessionId));
  const releaseOperation = acquireConversationOperation(
    conversationOperationKey({
      id: target.conversationId,
      runtimeSessionKey: target.runtimeSessionKey,
    }),
    "release",
  );
  if (!releaseOperation) throw new AgentExecutionBusyError();
  try {
    return await underLease(() =>
      reclaimAgentSessionSandbox({
        workspaceId: input.scope.id,
        agentId: input.agentId,
        owner: { kind: "conversation", id: target.conversationId },
      }),
    );
  } finally {
    releaseOperation();
  }
}

// Messaging-channel conversations

/** This Agent's channel conversations; public API and Work conversations have their own owners. */
function agentChannelWhere(
  scope: WorkspaceScope<"agents">,
  agentId: string,
): Prisma.ConversationWhereInput {
  return {
    agentId,
    agent: { workspaceId: scope.id, workspace: workspaceScopeWhere(scope) },
    runtimeSessionKey: { startsWith: "channel:" },
    publicApiConversation: { is: null },
    workSession: { is: null },
  };
}

/** Newest message before the cutoff; without messages, the selection or creation time. */
function channelIdleWhere(cutoff: Date): Prisma.ConversationWhereInput {
  return {
    messages: { none: { createdAt: { gte: cutoff } } },
    OR: [
      { messages: { some: {} } },
      { channelSelectedAt: { lt: cutoff } },
      { channelSelectedAt: null, createdAt: { lt: cutoff } },
    ],
  };
}

/** Conversations with an unfinished channel turn, as assertChannelConversationIdle sees them. */
async function busyChannelConversations(
  workspaceId: string,
): Promise<Set<string>> {
  const contexts = await db.a2AContext.findMany({
    where: {
      workspaceId,
      entryBindings: { some: { kind: { in: CHANNEL_TURN_ENTRY_KINDS } } },
      tasks: { some: { state: { notIn: TERMINAL } } },
    },
    select: {
      entryBindings: {
        where: { kind: { in: CHANNEL_TURN_ENTRY_KINDS } },
        select: { sourceId: true },
      },
    },
  });
  return new Set(
    contexts.flatMap((context) =>
      context.entryBindings.map((entry) => entry.sourceId),
    ),
  );
}

async function previewChannels(
  manage: WorkspaceScope<"agents">,
  input: WorkCleanupInput,
  cutoff: Date,
): Promise<KindPreview> {
  const where: Prisma.ConversationWhereInput = {
    AND: [
      agentChannelWhere(manage, input.agentId),
      channelIdleWhere(cutoff),
      ...(input.action === "release"
        ? [{ sandbox: { is: reclaimableSessionSandboxWhere("conversation") } }]
        : []),
    ],
  };
  const [rows, newest, busy] = await Promise.all([
    db.conversation.findMany({
      where,
      select: {
        id: true,
        title: true,
        createdAt: true,
        channelSelectedAt: true,
        sandbox: { select: sandboxSelect },
      },
    }),
    db.message.groupBy({
      by: ["conversationId"],
      where: { conversation: where },
      _max: { createdAt: true },
    }),
    busyChannelConversations(manage.id),
  ]);
  const lastMessageAt = new Map(
    newest.map((row) => [row.conversationId, row._max.createdAt]),
  );
  const candidates: Candidate[] = [];
  let skipped = 0;
  for (const row of rows) {
    if (busy.has(row.id)) {
      skipped += 1;
      continue;
    }
    const owner = { kind: "conversation", id: row.id } as const;
    if (
      input.action === "release" &&
      !(row.sandbox && canReclaimSessionSandbox(owner, row.sandbox))
    )
      continue;
    candidates.push({
      kind: "channel",
      id: row.id,
      title: row.title,
      lastActiveAt:
        lastMessageAt.get(row.id) ?? row.channelSelectedAt ?? row.createdAt,
      hasSandbox: Boolean(
        row.sandbox && ownsSessionSandbox(owner, row.sandbox),
      ),
    });
  }
  return limited(candidates, skipped);
}

type CheckedChannel =
  | { code: WorkCleanupFailureCode }
  | { runtimeSessionKey: string | null };

async function checkChannel(
  manage: WorkspaceScope<"agents">,
  input: WorkCleanupInput,
  cutoff: Date,
  conversationId: string,
): Promise<CheckedChannel> {
  const where: Prisma.ConversationWhereInput = {
    AND: [agentChannelWhere(manage, input.agentId), { id: conversationId }],
  };
  const conversation = await db.conversation.findFirst({
    where,
    select: { runtimeSessionKey: true, sandbox: { select: sandboxSelect } },
  });
  if (!conversation) return { code: "not_found" };
  try {
    await assertChannelConversationIdle(conversationId, manage.id);
  } catch (error) {
    if (!(error instanceof ConversationOperationError)) throw error;
    return { code: error.code === "busy" ? "work_active" : "not_found" };
  }
  const due = await db.conversation.count({
    where: { AND: [where, channelIdleWhere(cutoff)] },
  });
  if (!due) return { code: "not_eligible" };
  if (
    input.action === "release" &&
    !(
      conversation.sandbox &&
      canReclaimSessionSandbox(
        { kind: "conversation", id: conversationId },
        conversation.sandbox,
      )
    )
  )
    return { code: "not_eligible" };
  return { runtimeSessionKey: conversation.runtimeSessionKey };
}

/**
 * Releases or deletes one channel conversation under the channel routing lock.
 * Routing looks conversations up by key, so the next inbound message after a
 * delete starts a new conversation.
 */
async function cleanupChannel(
  manage: WorkspaceScope<"agents">,
  input: WorkCleanupInput,
  cutoff: Date,
  conversationId: string,
): Promise<CleanupResult> {
  const target = await checkChannel(manage, input, cutoff, conversationId);
  if ("code" in target) return target.code;
  const releaseOperation = acquireConversationOperation(
    conversationOperationKey({
      id: conversationId,
      runtimeSessionKey: target.runtimeSessionKey,
    }),
    input.action,
  );
  // A channel turn holds this lock for its whole run.
  if (!releaseOperation) return "work_active";
  try {
    return await withAgentSessionMaintenanceLease<CleanupResult>(
      input.agentId,
      conversationId,
      async () => {
        const current = await checkChannel(
          manage,
          input,
          cutoff,
          conversationId,
        );
        if ("code" in current) return current.code;
        if (input.action === "release")
          return (await reclaimAgentSessionSandbox({
            workspaceId: manage.id,
            agentId: input.agentId,
            owner: { kind: "conversation", id: conversationId },
          }))
            ? null
            : "not_eligible";
        let deleted = false;
        await deleteAgentConversationSandboxes(
          { workspaceId: manage.id, agentId: input.agentId, conversationId },
          async () => {
            const attachments = await db.workspaceAttachment.findMany({
              where: {
                workspaceId: manage.id,
                conversationId,
                status: "ready",
              },
              select: { storagePath: true },
            });
            const removed = await db.conversation.deleteMany({
              where: {
                AND: [
                  agentChannelWhere(manage, input.agentId),
                  { id: conversationId },
                ],
              },
            });
            deleted = removed.count === 1;
            if (!deleted) return;
            for (const attachment of attachments)
              await deleteWorkspaceAttachmentFile(
                manage.id,
                attachment.storagePath,
              );
          },
        );
        return deleted ? null : "not_found";
      },
    );
  } finally {
    releaseOperation();
  }
}

// Inbound A2A contexts

/** Unexpired local contexts of this Agent listed by the A2A console: no ordinary entry binds them. */
function agentContextWhere(
  scope: WorkspaceScope<"agents">,
  agentId: string,
): Prisma.A2AContextWhereInput {
  return {
    workspaceId: scope.id,
    workspace: workspaceScopeWhere(scope),
    agentId,
    agent: { workspaceId: scope.id },
    targetKind: "local",
    expiresAt: { gt: new Date() },
    entryBindings: { none: { kind: { in: [...ENTRY_KINDS] } } },
    tasks: { some: {} },
  };
}

/** Newest task status and the context's creation both before the cutoff. */
function contextIdleWhere(cutoff: Date): Prisma.A2AContextWhereInput {
  return {
    createdAt: { lt: cutoff },
    tasks: { none: { statusAt: { gte: cutoff } } },
  };
}

/** The console title: the first task's opening user text. */
function contextTitle(request: Prisma.JsonValue): string | null {
  const message = SendMessageRequest.fromJSON(request).message;
  const text =
    message?.role === Role.ROLE_USER
      ? message.parts.find((part) => part.content?.$case === "text")?.content
          ?.value
      : undefined;
  return typeof text === "string" && text.trim()
    ? text.trim().slice(0, 120)
    : null;
}

async function previewContexts(
  manage: WorkspaceScope<"agents">,
  input: WorkCleanupInput,
  cutoff: Date,
): Promise<KindPreview> {
  const due: Prisma.A2AContextWhereInput = {
    AND: [
      agentContextWhere(manage, input.agentId),
      contextIdleWhere(cutoff),
      ...(input.action === "release"
        ? [{ sandbox: { is: reclaimableSessionSandboxWhere("context") } }]
        : []),
    ],
  };
  const where: Prisma.A2AContextWhereInput = {
    AND: [due, idleAgentContextWhere],
  };
  const [rows, newest, skipped] = await Promise.all([
    db.a2AContext.findMany({
      where,
      select: { id: true, createdAt: true, sandbox: { select: sandboxSelect } },
    }),
    db.a2ATask.groupBy({
      by: ["contextId"],
      where: { context: where },
      _max: { statusAt: true },
    }),
    db.a2AContext.count({
      where: { AND: [due, { NOT: idleAgentContextWhere }] },
    }),
  ]);
  const lastStatusAt = new Map(
    newest.map((row) => [row.contextId, row._max.statusAt]),
  );
  const candidates: Candidate[] = [];
  for (const row of rows) {
    const owner = { kind: "context", id: row.id } as const;
    if (
      input.action === "release" &&
      !(row.sandbox && canReclaimSessionSandbox(owner, row.sandbox))
    )
      continue;
    candidates.push({
      kind: "a2a",
      id: row.id,
      title: null,
      lastActiveAt: lastStatusAt.get(row.id) ?? row.createdAt,
      hasSandbox: Boolean(
        row.sandbox && ownsSessionSandbox(owner, row.sandbox),
      ),
    });
  }
  const preview = limited(candidates, skipped);
  const firstTasks = await db.a2ATask.findMany({
    where: {
      contextId: { in: preview.candidates.map((candidate) => candidate.id) },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    distinct: ["contextId"],
    select: { contextId: true, request: true },
  });
  const titles = new Map(
    firstTasks.map((task) => [task.contextId, contextTitle(task.request)]),
  );
  for (const candidate of preview.candidates)
    candidate.title = titles.get(candidate.id) ?? null;
  return preview;
}

async function checkContext(
  manage: WorkspaceScope<"agents">,
  input: WorkCleanupInput,
  cutoff: Date,
  contextId: string,
): Promise<CleanupResult> {
  const where: Prisma.A2AContextWhereInput = {
    AND: [agentContextWhere(manage, input.agentId), { id: contextId }],
  };
  const context = await db.a2AContext.findFirst({
    where,
    select: { sandbox: { select: sandboxSelect } },
  });
  if (!context) return "not_found";
  const [idle, due] = await Promise.all([
    db.a2AContext.count({ where: { AND: [where, idleAgentContextWhere] } }),
    db.a2AContext.count({ where: { AND: [where, contextIdleWhere(cutoff)] } }),
  ]);
  if (!idle) return "work_active";
  if (!due) return "not_eligible";
  if (
    input.action === "release" &&
    !(
      context.sandbox &&
      canReclaimSessionSandbox(
        { kind: "context", id: contextId },
        context.sandbox,
      )
    )
  )
    return "not_eligible";
  return null;
}

/** Delete is the expiry reaper's teardown; a peer reusing the id sees an expired context. */
async function cleanupContext(
  manage: WorkspaceScope<"agents">,
  input: WorkCleanupInput,
  cutoff: Date,
  contextId: string,
): Promise<CleanupResult> {
  const code = await checkContext(manage, input, cutoff, contextId);
  if (code) return code;
  return withAgentSessionMaintenanceLease<CleanupResult>(
    input.agentId,
    contextId,
    async () => {
      const current = await checkContext(manage, input, cutoff, contextId);
      if (current) return current;
      if (input.action === "release")
        return (await reclaimAgentSessionSandbox({
          workspaceId: manage.id,
          agentId: input.agentId,
          owner: { kind: "context", id: contextId },
        }))
          ? null
          : "not_eligible";
      await deleteIdleAgentContexts(
        [{ id: contextId, workspaceId: manage.id, agentId: input.agentId }],
        agentContextWhere(manage, input.agentId),
      );
      const remaining = await db.a2AContext.count({
        where: { id: contextId, workspaceId: manage.id },
      });
      if (!remaining) return null;
      return (await checkContext(manage, input, cutoff, contextId)) ?? "failed";
    },
  );
}

// Batch entry points

export async function previewWorkSessionCleanup(
  input: WorkCleanupInput & { kinds: WorkCleanupKind[] },
) {
  const cutoff = activityCutoff(input.idleDays);
  const manage = input.kinds.some((kind) => kind !== "work")
    ? await agentManageScope(input.scope, input.agentId)
    : null;
  const previews = await Promise.all(
    input.kinds.map((kind) => {
      if (kind === "work") return previewWork(input, cutoff);
      if (!manage) return null;
      return kind === "channel"
        ? previewChannels(manage, input, cutoff)
        : previewContexts(manage, input, cutoff);
    }),
  );
  const merged = previews
    .flatMap((preview) => preview?.candidates ?? [])
    .sort(oldestFirst);
  return {
    action: input.action,
    idleDays: input.idleDays,
    candidates: merged
      .slice(0, WORK_CLEANUP_PREVIEW_LIMIT)
      .map((candidate) => ({
        ...candidate,
        lastActiveAt: candidate.lastActiveAt.toISOString(),
      })),
    skipped: previews.reduce(
      (sum, preview) => sum + (preview?.skipped ?? 0),
      0,
    ),
    truncated:
      merged.length > WORK_CLEANUP_PREVIEW_LIMIT ||
      previews.some((preview) => preview?.more),
    unavailableKinds: input.kinds.filter((_, index) => !previews[index]),
  };
}

/** Runs each target sequentially; one target's failure never stops the batch. */
export async function executeWorkSessionCleanup(
  input: WorkCleanupInput & { targets: CleanupTarget[] },
) {
  const cutoff = activityCutoff(input.idleDays);
  const manage = input.targets.some((target) => target.kind !== "work")
    ? await agentManageScope(input.scope, input.agentId)
    : null;
  const succeeded: CleanupTarget[] = [];
  const failed: (CleanupTarget & { code: WorkCleanupFailureCode })[] = [];
  for (const { kind, id } of input.targets) {
    let code: CleanupResult;
    try {
      if (kind === "work") code = await cleanupWork(input, cutoff, id);
      else if (!manage) code = "forbidden";
      else if (kind === "channel")
        code = await cleanupChannel(manage, input, cutoff, id);
      else code = await cleanupContext(manage, input, cutoff, id);
    } catch (error) {
      if (
        error instanceof WorkSessionDeleteError &&
        error.code === "work_active"
      ) {
        code = "work_active";
      } else if (
        error instanceof ConversationSandboxBusyError ||
        error instanceof SandboxExecutionBusyError ||
        error instanceof SandboxActiveAccessError ||
        error instanceof AgentExecutionBusyError
      ) {
        code = "sandbox_busy";
      } else {
        logSystemEvent("work.cleanup.session_failed", {
          domain: "agent",
          level: "error",
          workspaceId: input.scope.id,
          agentId: input.agentId,
          attributes: { kind, targetId: id, action: input.action },
          error,
        });
        code = "failed";
      }
    }
    if (code) failed.push({ kind, id, code });
    else succeeded.push({ kind, id });
  }
  return { succeeded, failed };
}
