import "server-only";
import { selectNewSessionRevision } from "@/lib/agents/evolution/rollout-selection";
import { getTransportSettings } from "@/lib/admin/transport-settings";
import {
  createHash,
  randomUUID,
  createHmac,
  timingSafeEqual,
} from "node:crypto";
import type { Prisma, A2ATask } from "@prisma/client";
import {
  Artifact,
  AgentCard,
  Message,
  Role,
  SendMessageRequest,
  StreamResponse,
  Task,
  TaskState,
  type ListTasksRequest,
  type ListTasksResponse,
} from "@a2a-js/sdk";
import {
  RequestMalformedError,
  TaskNotFoundError,
  UnsupportedOperationError,
  ContentTypeNotSupportedError,
} from "@a2a-js/sdk/errors";
import { db } from "@/lib/db";
import { requireAgentRevision } from "@/lib/agents/revisions";
import type { AgentPromptInvocation } from "@/lib/agents/sandbox-runtime";
import type { AgentExecutionStage } from "@/lib/agents/execution-stages";
import { taskDeadlineFailure } from "@/lib/agents/execution/deadline-failure";
import {
  taskOutput,
  finishTaskOutput,
} from "@/lib/agents/execution/live-output";
import { getAgentConcurrencySettings } from "@/lib/admin/settings";
import { runtimeEnv } from "@/lib/runtime-env";
import {
  ACTIVE,
  A2A_LIMITS,
  assertCancelable,
  assertTransition,
  historyView,
  jsonEvent,
  jsonTask,
  taskEvent,
  statusEvent,
  agentMessage,
  terminal,
  settled,
  LOCAL_OUTPUT_MODES,
  acceptsOutput,
  stampArtifactProvenance,
} from "./model";
import {
  A2AHttpError,
  assertLiveGrant,
  isLocalGrant,
  isRemoteGrant,
  isWorkspaceGrant,
  type TaskGrant,
} from "./principal";
import { assertRemoteGrant } from "./remote-policy";
import { assertLocalGrant, localTarget, LOCAL_LIMITS } from "./local-policy";
import { validateSend } from "./validation";
import {
  A2AQuotaError,
  refreshTaskStorage,
  assertNativeStorageCapacity,
  reserveNativeExecutionOutput,
} from "./quotas";
import {
  recordA2AEvent,
  a2aTaskOutcome,
  taskStateName,
} from "@/lib/observability/a2a-log";
import { logHealth, recordEvent } from "@/lib/observability/events";
import { persistSettledChatReply } from "@/lib/agents/execution/chat-reply";
import { isEntryRootGrant } from "@/lib/observability/views/task-origin";
import { prepareTaskFileParts, retryTaskFileTransfers } from "./task-files";
import { TASK_INPUT_SOURCE_PREFIX } from "./file-limits";

import { assertCollaborationAdmission } from "./collaboration-policy";
type Tx = Prisma.TransactionClient;
const json = (value: unknown) =>
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const notFound = () => new TaskNotFoundError();
function isPiHarnessTask(row: A2ATask): boolean {
  if (row.executionBackend === "legacy") return false;
  if (
    !["pi-sdk", "omp", "pi-harness"].includes(row.executionBackend) ||
    !isLocalGrant(row.grant as unknown as TaskGrant)
  ) {
    throw new UnsupportedOperationError("Invalid task execution backend.");
  }
  return row.executionBackend === "pi-harness";
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, v]) => [key, canonical(v)]),
    );
  return value;
}
function digest(value: unknown) {
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}
export const taskScope = (grant: TaskGrant) =>
  isRemoteGrant(grant)
    ? {
        ownerKey: grant.ownerKey,
        targetKind: "remote",
        workspaceId: grant.workspaceId,
        remoteAgentId: grant.remoteAgentId,
      }
    : isLocalGrant(grant)
      ? {
          ownerKey: grant.ownerKey,
          targetKind: "local",
          workspaceId: grant.workspaceId,
          agentId: grant.agentId,
        }
      : {
          ownerKey: grant.ownerKey,
          targetKind: "published",
          endpointId: grant.endpointId,
          clientId: grant.clientId,
        };
const scope = taskScope;
export async function getTaskRow(grant: TaskGrant, id: string) {
  await assertLiveGrant(grant, "read");
  const row = await db.a2ATask.findFirst({
    where: { id, context: { ...scope(grant), expiresAt: { gt: new Date() } } },
  });
  if (!row) throw notFound();
  return row;
}
export async function getTask(
  grant: TaskGrant,
  id: string,
  historyLength?: number,
) {
  return historyView(
    Task.fromJSON((await getTaskRow(grant, id)).snapshot),
    historyLength,
  );
}
export async function lockTask(tx: Tx, id: string) {
  const initial = await tx.a2ATask.findUnique({
    where: { id },
    include: { context: true },
  });
  if (!initial) throw notFound();
  // All task writes share the workspace-first lock order with public Responses admission.
  await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id=${initial.context.workspaceId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "A2ATask" WHERE id=${id} FOR UPDATE`;
  const row = await tx.a2ATask.findUniqueOrThrow({ where: { id } });
  isPiHarnessTask(row);
  return row;
}
export async function persist(
  tx: Tx,
  row: A2ATask,
  task: Task,
  event: StreamResponse,
  data: Prisma.A2ATaskUpdateInput = {},
) {
  const status = task.status;
  if (!status?.timestamp)
    throw new Error("Task status and timestamp are required.");
  if (
    settled(status.state) &&
    isLocalGrant(row.grant as unknown as TaskGrant)
  ) {
    const output = taskOutput(row.id);
    if (output) {
      const outcome =
        status.state === TaskState.TASK_STATE_CANCELED
          ? "cancelled"
          : status.state === TaskState.TASK_STATE_FAILED ||
              status.state === TaskState.TASK_STATE_REJECTED
            ? "failed"
            : "completed";
      output.active = false;
      output.done = true;
      delete output.executionStage;
      const settledAt = Date.now();
      output.completedAt ??= settledAt;
      output.activities = output.activities.map((activity) =>
        activity.status === "running"
          ? {
              ...activity,
              status: outcome,
              completedAt: activity.completedAt ?? settledAt,
            }
          : activity,
      );
      output.activities.push({
        id: "runtime:final",
        type: "runtime",
        status: outcome,
      });
      const metadata = task.metadata;
      task.metadata = { ...metadata, toolplaneLiveOutput: output };
      // Existing artifacts retain priority over optional presentation replay.
      if (
        Buffer.byteLength(JSON.stringify(jsonTask(task)), "utf8") >
        A2A_LIMITS.snapshotBytes
      )
        task.metadata = metadata;
    }
  }
  // Retained payloads may already exceed today's cap; still permit their stop acknowledgement.
  const failureSettlement = [
    TaskState.TASK_STATE_FAILED,
    TaskState.TASK_STATE_CANCELED,
    TaskState.TASK_STATE_REJECTED,
  ].includes(status.state);
  if (
    !failureSettlement &&
    Buffer.byteLength(JSON.stringify(jsonTask(task)), "utf8") >
      A2A_LIMITS.snapshotBytes
  )
    throw new A2AQuotaError();
  const sequence = row.sequence + 1;
  const updated = await tx.a2ATask.update({
    where: { id: row.id },
    data: {
      ...data,
      state: status.state,
      statusAt: new Date(status.timestamp),
      snapshot: json(jsonTask(task)),
      sequence,
      ...(terminal(status.state)
        ? {
            completedAt: new Date(),
            leaseToken: null,
            phase: "done",
            waitForTaskIds: [],
            pendingQuestion: null,
          }
        : {}),
    },
  });
  const episodeGrant = row.grant as unknown as TaskGrant;
  if (terminal(status.state) && isLocalGrant(episodeGrant)) {
    await tx.agentEvolutionRecord.createMany({
      skipDuplicates: true,
      data: [
        {
          id: randomUUID(),
          agentId: episodeGrant.agentId,
          workspaceId: episodeGrant.workspaceId,
          actorId: episodeGrant.actorId,
          kind: "episode-ingest",
          key: row.id,
          status: "queued",
          payload: { taskId: row.id },
        },
      ],
    });
  }
  await tx.a2AEvent.create({
    data: { taskId: row.id, sequence, payload: json(jsonEvent(event)) },
  });
  await refreshTaskStorage(tx, row.id, failureSettlement);
  return updated;
}
export function transition(task: Task, state: TaskState, detail?: string) {
  if (!task.status) throw new Error("Task status is required.");
  assertTransition(task.status.state, state);
  task.status = {
    state,
    timestamp: new Date().toISOString(),
    message: detail ? agentMessage(task, detail) : undefined,
  };
  if (task.status.message) task.history.push(task.status.message);
}
/** Only the trusted native callback may annotate the admitted user message. */
export async function recordLocalPromptInvocation(
  id: string,
  leaseToken: string,
  messageId: string,
  invocation: AgentPromptInvocation,
): Promise<void> {
  await db.$transaction(async (tx) => {
    const row = await lockTask(tx, id);
    if (
      row.executionBackend !== "pi-sdk" ||
      row.leaseToken !== leaseToken ||
      row.state !== TaskState.TASK_STATE_WORKING
    )
      throw new UnsupportedOperationError(
        "Prompt invocation requires the active SDK claim.",
      );
    const task = Task.fromJSON(row.snapshot);
    const message = task.history.findLast(
      (entry) => entry.messageId === messageId && entry.role === Role.ROLE_USER,
    );
    if (!message)
      throw new UnsupportedOperationError(
        "Admitted prompt message unavailable.",
      );
    message.metadata = {
      ...message.metadata,
      toolplanePromptInvocation: invocation,
    };
    await persist(tx, row, task, taskEvent(task));
  });
}

/** Admit and queue atomically. No execution or HTTP response lifecycle in this transaction. */
export async function submitTask(
  grant: TaskGrant,
  request: SendMessageRequest,
  admission: { parentLeaseToken?: string } = {},
) {
  return db.$transaction((tx) =>
    submitTaskInTransaction(tx, grant, request, admission),
  );
}
/** Explicitly retry file reception, never SendMessage or a completed business operation. */
export async function retryTaskFileReception(
  grant: TaskGrant,
  input: { taskId: string },
  signal?: AbortSignal,
) {
  const row = await retryTaskFileTransfers(grant, input.taskId, signal);
  return Task.fromJSON(row.snapshot);
}
/** A sandbox copy failed before the model/runtime was invoked. Keep the execution identity, not a retryable business call. */
export async function deferTaskFileStaging(taskId: string, leaseToken: string) {
  await db.$transaction(async (tx) => {
    const row = await lockTask(tx, taskId);
    if (
      row.leaseToken !== leaseToken ||
      row.phase !== "executing" ||
      terminal(row.state) ||
      row.cancelRequestedAt
    )
      return;
    const task = Task.fromJSON(row.snapshot);
    task.metadata = {
      ...task.metadata,
      toolplaneFileDelivery: { state: "failed", stage: "sandbox" },
    };
    await persist(tx, row, task, taskEvent(task), {
      phase: "file-staging-failed",
      leaseToken: null,
      remoteFilesStatus: "failed",
    });
  });
}

export async function completeTaskFileStaging(
  taskId: string,
  leaseToken: string,
) {
  await db.$transaction(async (tx) => {
    const row = await lockTask(tx, taskId);
    if (
      row.leaseToken !== leaseToken ||
      row.phase !== "executing" ||
      row.cancelRequestedAt ||
      terminal(row.state)
    )
      return;
    const task = Task.fromJSON(row.snapshot);
    const delivery = task.metadata?.toolplaneFileDelivery;
    if (
      !delivery ||
      typeof delivery !== "object" ||
      Array.isArray(delivery) ||
      delivery.stage !== "sandbox"
    )
      return;
    task.metadata = {
      ...task.metadata,
      toolplaneFileDelivery: { state: "ready", stage: "sandbox" },
    };
    await persist(tx, row, task, taskEvent(task), {
      remoteFilesStatus: "ready",
    });
  });
}

/** Used by authenticated ingress adapters so binding, receipt and Task commit together. */
export async function submitTaskInTransaction(
  tx: Tx,
  grant: TaskGrant,
  request: SendMessageRequest,
  admission: { parentLeaseToken?: string; handoffActorId?: string } = {},
) {
  if (!isWorkspaceGrant(grant))
    throw new A2AHttpError(410, "PUBLISHED_EXECUTION_RETIRED");
  validateSend(request, LOCAL_OUTPUT_MODES, await getTransportSettings());
  const message = request.message;
  if (!message) throw new RequestMalformedError("A user message is required.");
  const contentHash = digest({
    message: Message.toJSON(message),
    metadata: request.metadata,
  });
  await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id=${grant.workspaceId} FOR UPDATE`;
  if (
    isLocalGrant(grant) &&
    !grant.entryPolicy &&
    !admission.handoffActorId &&
    !message.contextId &&
    !message.taskId
  ) {
    const revision = await selectNewSessionRevision(tx, grant.agentId);
    const target = await localTarget(
      tx,
      grant.workspaceId,
      grant.agentId,
      grant.ancestorTaskIds.length ? "delegation" : undefined,
      revision.id,
    );
    grant = {
      ...grant,
      agentRevisionId: revision.id,
      targetBinding: target.binding,
    };
  }
  if (isLocalGrant(grant) && (message.contextId || message.taskId)) {
    const owned = await tx.a2AContext.findFirst({
      where: {
        ...scope(grant),
        expiresAt: { gt: new Date() },
        ...(message.contextId
          ? { id: message.contextId }
          : { tasks: { some: { id: message.taskId } } }),
      },
    });
    if (!owned?.agentRevisionId || owned.legacyRevisionUnresolved)
      throw notFound();
    const target = await localTarget(
      tx,
      grant.workspaceId,
      grant.agentId,
      grant.ancestorTaskIds.length ? "delegation" : grant.entryPolicy,
      owned.agentRevisionId,
    );
    grant = {
      ...grant,
      agentRevisionId: owned.agentRevisionId,
      targetBinding: target.binding,
    };
  }
  if (isRemoteGrant(grant)) await assertRemoteGrant(grant, tx);
  else await assertLocalGrant(grant, tx);
  if (grant.parentTaskId) {
    const parent = await tx.a2ATask.findUnique({
      where: { id: grant.parentTaskId },
    });
    if (
      !parent ||
      parent.cancelRequestedAt ||
      parent.waitForTaskIds.length ||
      parent.pendingQuestion
    )
      throw notFound();
    if (admission.handoffActorId) {
      // Console handoff can only start an isolated child of a completed task.
      if (
        !isLocalGrant(grant) ||
        grant.actorId !== admission.handoffActorId ||
        parent.state !== TaskState.TASK_STATE_COMPLETED ||
        message.contextId ||
        message.taskId
      )
        throw notFound();
    } else if (
      parent.state !== TaskState.TASK_STATE_WORKING ||
      parent.phase !== "executing" ||
      !parent.leaseToken ||
      parent.leaseToken !== admission.parentLeaseToken
    )
      throw notFound();
  }
  const replay = await tx.a2ARequest.findUnique({
    where: {
      ownerKey_messageId: {
        ownerKey: grant.ownerKey,
        messageId: message.messageId,
      },
    },
    include: { task: true },
  });
  if (replay) {
    if (replay.contentHash !== contentHash)
      throw new RequestMalformedError(
        "messageId was already used with different content.",
      );
    if (
      !(await tx.a2AContext.count({
        where: {
          id: replay.task.contextId,
          ...scope(grant),
          expiresAt: { gt: new Date() },
        },
      }))
    )
      throw notFound();
    return replay.task;
  }
  if (isRemoteGrant(grant)) {
    const peer = await tx.remoteA2AAgent.findFirstOrThrow({
      where: { id: grant.remoteAgentId, workspaceId: grant.workspaceId },
    });
    const card = AgentCard.fromJSON(peer.card);
    validateSend(
      request,
      card.defaultOutputModes,
      await getTransportSettings(),
    );
    if (
      message.parts.some(
        (part) =>
          !acceptsOutput(
            card.defaultInputModes,
            part.mediaType || "text/plain",
          ),
      )
    )
      throw new ContentTypeNotSupportedError(
        "The remote Agent does not accept the requested input file MIME type.",
      );
  }
  // Reference IDs are informational, never authorization or an instruction override.
  for (const id of message.referenceTaskIds) {
    if (!(await tx.a2ATask.count({ where: { id, context: scope(grant) } })))
      throw notFound();
  }
  const previous = message.taskId
    ? await tx.a2ATask.findFirst({
        where: { id: message.taskId, context: scope(grant) },
      })
    : null;
  if (message.taskId && !previous) throw notFound();
  if (previous && message.contextId && message.contextId !== previous.contextId)
    throw new RequestMalformedError("taskId and contextId do not match.");
  await assertCollaborationAdmission(
    tx,
    grant,
    Buffer.byteLength(JSON.stringify(Message.toJSON(message)), "utf8"),
    Boolean(previous),
  );
  const contextId = previous?.contextId ?? message.contextId;
  let context = contextId
    ? await tx.a2AContext.findFirst({
        where: {
          id: contextId,
          ...scope(grant),
          expiresAt: { gt: new Date() },
        },
      })
    : null;
  if (contextId && !context) throw notFound();
  if (
    isLocalGrant(grant) &&
    context &&
    (context.legacyRevisionUnresolved ||
      !context.agentRevisionId ||
      context.agentRevisionId !== grant.agentRevisionId)
  )
    throw new UnsupportedOperationError(
      "Historical local context is read-only. Start a new task.",
    );
  if (isLocalGrant(grant))
    await requireAgentRevision(tx, grant.agentId, grant.agentRevisionId);
  const limits = await getAgentConcurrencySettings(tx);
  const [active, retained, rootCount] = await Promise.all([
    tx.a2ATask.count({
      where: {
        state: { in: ACTIVE },
        context: {
          workspaceId: grant.workspaceId,
          targetKind: { in: ["local", "remote"] },
        },
      },
    }),
    tx.a2ATask.count({ where: { context: scope(grant) } }),
    grant.rootTaskId
      ? tx.a2ATask.count({ where: { rootTaskId: grant.rootTaskId } })
      : 0,
  ]);
  if (
    active >= limits.maxTotal + LOCAL_LIMITS.queuedPerWorkspace ||
    retained >= LOCAL_LIMITS.tasksPerOwner ||
    (!previous && rootCount >= LOCAL_LIMITS.tasksPerRoot)
  )
    throw new UnsupportedOperationError("Local task capacity reached.");
  if (context && context.targetBinding !== grant.targetBinding)
    throw new UnsupportedOperationError(
      "The local context configuration changed.",
    );
  if (
    context &&
    (await tx.a2ATask.count({
      where: { contextId: context.id, state: { in: ACTIVE } },
    }))
  )
    throw new UnsupportedOperationError(
      "This context already has an executing task.",
    );
  if (
    context &&
    !previous &&
    (await tx.a2ATask.count({ where: { contextId: context.id } })) >=
      A2A_LIMITS.tasksPerContext
  )
    throw new UnsupportedOperationError("Context task limit reached.");
  await assertNativeStorageCapacity(tx, grant, !previous);
  if (!context) {
    if (
      (await tx.a2AContext.count({
        where: scope(grant),
      })) >= A2A_LIMITS.contextsPerClient
    )
      throw new UnsupportedOperationError("Owner context limit reached.");
    context = await tx.a2AContext.create({
      data: {
        id: randomUUID(),
        workspaceId: grant.workspaceId,
        ...(isRemoteGrant(grant)
          ? {
              targetKind: "remote",
              remoteAgentId: grant.remoteAgentId,
              ownerKey: grant.ownerKey,
              targetBinding: grant.targetBinding,
            }
          : {
              targetKind: "local",
              agentId: grant.agentId,
              agentRevisionId: grant.agentRevisionId,
              legacyRevisionUnresolved: false,
              ownerKey: grant.ownerKey,
              targetBinding: grant.targetBinding,
            }),
        expiresAt: new Date(
          Date.now() +
            Math.max(1, Math.min(grant.retentionDays, 30)) * 86_400_000,
        ),
      },
    });
  }
  const id = previous?.id ?? randomUUID();
  const accepted = Message.fromJSON({
    ...(Message.toJSON(message) as object),
    contextId: context.id,
    taskId: id,
  });
  const deferredFiles: Prisma.A2ATaskFileCreateManyInput[] = [];
  accepted.parts = await prepareTaskFileParts(
    tx,
    id,
    grant.workspaceId,
    accepted.parts,
    `${TASK_INPUT_SOURCE_PREFIX}${digest(message.messageId)}`,
    context.expiresAt,
    isWorkspaceGrant(grant) ? (grant.parentTaskId ?? id) : id,
    deferredFiles,
  );
  const receivingFiles = deferredFiles.length;
  let row: A2ATask;
  if (previous) {
    row = await lockTask(tx, previous.id);
    // AUTH_REQUIRED is not a model-controlled approval channel.
    if (
      row.state !== TaskState.TASK_STATE_INPUT_REQUIRED ||
      row.cancelRequestedAt ||
      row.deadlineAt <= new Date()
    )
      throw new UnsupportedOperationError(
        "Only a live input-required task can accept continuation input.",
      );
    const task = Task.fromJSON(row.snapshot);
    if (task.history.length >= A2A_LIMITS.messagesPerTask)
      throw new UnsupportedOperationError("Task message limit reached.");
    task.history.push(accepted);
    task.metadata = {
      ...task.metadata,
      toolplaneFileDelivery: { state: receivingFiles ? "pending" : "ready" },
    };
    transition(task, TaskState.TASK_STATE_SUBMITTED);
    row = await persist(tx, row, task, taskEvent(task), {
      phase: receivingFiles ? "file-receiving" : "queued",
      remoteFilesStatus: receivingFiles ? "pending" : "ready",
      remoteObservedState: null,
      pendingQuestion: null,
      request: json(
        SendMessageRequest.toJSON({ ...request, message: accepted }),
      ),
      grant: json(grant),
    });
  } else {
    const timestamp = new Date().toISOString();
    const task = Task.fromJSON({
      id,
      contextId: context.id,
      history: [Message.toJSON(accepted)],
      status: {
        state: TaskState.TASK_STATE_SUBMITTED,
        timestamp,
      },
      metadata: {
        ...request.metadata,
        toolplaneFileDelivery: { state: receivingFiles ? "pending" : "ready" },
      },
    });
    // Local grants carry the pinned Agent limit; remote callers keep the system cap.
    const timeoutSeconds = isLocalGrant(grant)
      ? grant.timeoutSeconds
      : Math.min(grant.timeoutSeconds, A2A_LIMITS.deadlineSeconds);
    const deadline = Math.min(
      Date.now() + timeoutSeconds * 1000,
      grant.expiresAt ?? Infinity,
      context.expiresAt.getTime(),
    );
    const executionBackend = isLocalGrant(grant)
      ? (await requireAgentRevision(tx, grant.agentId, grant.agentRevisionId))
          .config.runtimeKind
      : "legacy";
    const previousProjection = isLocalGrant(grant)
      ? await tx.a2ATask.findFirst({
          where: { contextId: context.id },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: { uiProjection: true },
        })
      : null;
    // Display continuity only: the host overwrites this from the actual Pi branch.
    const projected = previousProjection?.uiProjection as
      | { todos?: Prisma.InputJsonValue; uiEvents?: Prisma.InputJsonValue }
      | undefined;
    row = await tx.a2ATask.create({
      data: {
        id,
        contextId: context.id,
        state: TaskState.TASK_STATE_SUBMITTED,
        executionBackend,
        uiProjection: {
          todos: projected?.todos ?? [],
          uiEvents: projected?.uiEvents ?? [],
          dialogs: [],
        },
        phase: receivingFiles ? "file-receiving" : "queued",
        remoteFilesStatus: receivingFiles ? "pending" : "ready",
        statusAt: new Date(timestamp),
        snapshot: json(jsonTask(task)),
        request: json(
          SendMessageRequest.toJSON({ ...request, message: accepted }),
        ),
        rootTaskId: grant.rootTaskId ?? id,
        parentTaskId: grant.parentTaskId,
        depth: grant.ancestorTaskIds.length,
        grant: json(grant),
        deadlineAt: new Date(deadline),
        events: {
          create: { sequence: 1, payload: json(jsonEvent(taskEvent(task))) },
        },
      },
    });
  }
  if (deferredFiles.length)
    await tx.a2ATaskFile.createMany({ data: deferredFiles });
  await tx.a2ARequest.create({
    data: {
      ownerKey: grant.ownerKey,
      messageId: message.messageId,
      contentHash,
      taskId: id,
    },
  });
  await refreshTaskStorage(tx, id);
  return row;
}
export async function requestCancellation(grant: TaskGrant, id: string) {
  await assertLiveGrant(grant, "cancel");
  await getTaskRow(grant, id);
  return commitTaskCancellation(id);
}

/** Owner-side cleanup only: an explicit Work cancel cannot authorize new execution. */
export async function requestWorkEntryCancellation(
  workSessionId: string,
  id: string,
) {
  const work = await db.workSession.findUnique({
    where: { id: workSessionId },
  });
  const row = await db.a2ATask.findUnique({ where: { id } });
  const grant = row?.grant as unknown as TaskGrant;
  if (
    !work?.cancelRequestedAt ||
    !row ||
    !isLocalGrant(grant) ||
    grant.workspaceId !== work.workspaceId ||
    grant.agentId !== work.agentId ||
    grant.actorId !== work.a2aActorId ||
    grant.agentRevisionId !== work.agentRevisionId ||
    grant.ancestorTaskIds.length ||
    row.parentTaskId ||
    row.rootTaskId !== id ||
    grant.entryPolicy?.kind !== "work" ||
    grant.entryPolicy.sourceId !== work.id ||
    grant.entryPolicy.sourceAgentId !== work.agentId ||
    !(await db.a2AEntryBinding.count({
      where: {
        kind: "work",
        sourceId: work.id,
        ownerKey: grant.ownerKey,
        contextId: row.contextId,
        lastTaskId: row.id,
        context: { workspaceId: work.workspaceId, agentId: work.agentId },
      },
    }))
  )
    throw new TaskNotFoundError();
  return commitTaskCancellation(id, true);
}

async function commitTaskCancellation(id: string, allowTerminal = false) {
  const committed = await db.$transaction(async (tx) => {
    const row = await lockTask(tx, id);
    const native = isPiHarnessTask(row);
    const task = Task.fromJSON(row.snapshot);
    if (allowTerminal && terminal(row.state)) {
      if (isLocalGrant(row.grant as unknown as TaskGrant))
        await cancelLocalDescendants(tx, row);
      return { task, settledRow: undefined };
    }
    if (row.state === TaskState.TASK_STATE_CANCELED && row.cancelRequestedAt)
      return { task, settledRow: undefined };
    assertCancelable(task);
    let settledRow: A2ATask | undefined;
    if (
      isRemoteGrant(row.grant as unknown as TaskGrant) &&
      row.remoteDispatchedAt
    ) {
      // Remote cancellation is not acknowledged until the remote service confirms its state.
      await markRemoteCancellation(tx, row, task);
    } else if (
      (native && row.nativeOperationId) ||
      (row.state === TaskState.TASK_STATE_WORKING &&
        row.phase === "executing" &&
        row.leaseToken)
    ) {
      // A cancel request does not mean the executor has stopped. The worker settles it.
      await tx.a2ATask.update({
        where: { id },
        data: { cancelRequestedAt: row.cancelRequestedAt ?? new Date() },
      });
    } else {
      transition(task, TaskState.TASK_STATE_CANCELED);
      settledRow = await persist(tx, row, task, statusEvent(task), {
        cancelRequestedAt: new Date(),
      });
    }
    if (isLocalGrant(row.grant as unknown as TaskGrant))
      await cancelLocalDescendants(tx, row);
    return { task, settledRow };
  });
  if (committed.settledRow) await recordTaskSettled(committed.settledRow);
  return committed.task;
}
export async function claimTask(id: string) {
  return db.$transaction(async (tx) => {
    const row = await lockTask(tx, id);
    const native = isPiHarnessTask(row);
    if (native && !row.nativeOperationId)
      throw new UnsupportedOperationError(
        "Unbound legacy Pi execution is retired.",
      );
    const cleanup = native && Boolean(row.nativeOperationId);
    if ((row.cancelRequestedAt || row.deadlineAt <= new Date()) && !cleanup)
      return null;
    const stagingResume =
      row.state === TaskState.TASK_STATE_WORKING &&
      row.phase === "file-stage-ready";
    const resume =
      row.state === TaskState.TASK_STATE_WORKING &&
      (row.phase === "resumable" || stagingResume);
    if (row.state !== TaskState.TASK_STATE_SUBMITTED && !resume) return null;
    if (row.state === TaskState.TASK_STATE_SUBMITTED && row.phase !== "queued")
      return null;
    const grant = row.grant as unknown as TaskGrant;
    if (!isWorkspaceGrant(grant))
      throw new A2AHttpError(410, "PUBLISHED_LEASE_RETIRED");
    if (isLocalGrant(grant) && !cleanup) {
      const context = await tx.a2AContext.findUnique({
        where: { id: row.contextId },
      });
      if (
        !context?.agentRevisionId ||
        context.legacyRevisionUnresolved ||
        context.agentRevisionId !== grant.agentRevisionId
      )
        throw new UnsupportedOperationError(
          "Historical local tasks are read-only.",
        );
      await requireAgentRevision(tx, grant.agentId, context.agentRevisionId);
      await assertLocalGrant(grant, tx);
    }
    if (!(native && row.nativeOperationId)) {
      await assertNativeStorageCapacity(
        tx,
        row.grant as unknown as TaskGrant,
        false,
      );
      await reserveNativeExecutionOutput(
        tx,
        row.grant as unknown as TaskGrant,
        row.deadlineAt,
      );
    }
    const task = Task.fromJSON(row.snapshot);
    if (resume) {
      if (!native && !stagingResume) {
        // Defer the store/continuation cycle until a legacy continuation is claimed.
        const { resumeMessage } = await import("./local-continuation");
        task.history.push(await resumeMessage(tx, row));
      }
      if (!task.status) throw new Error("Task status is required.");
      task.status.timestamp = new Date().toISOString();
    } else transition(task, TaskState.TASK_STATE_WORKING);
    return persist(tx, row, task, taskEvent(task), {
      leaseToken: randomUUID(),
      phase: "executing",
      waitForTaskIds: [],
      pendingQuestion: null,
      ...(cleanup
        ? { cancelRequestedAt: row.cancelRequestedAt ?? new Date() }
        : {}),
      ...(resume && !native && !stagingResume
        ? { resumeCount: { increment: 1 } }
        : {}),
    });
  });
}
export async function releasePiHarnessClaim(
  taskId: string,
  leaseToken: string,
): Promise<void> {
  await db.$transaction(async (tx) => {
    const row = await lockTask(tx, taskId);
    if (!isPiHarnessTask(row))
      throw new UnsupportedOperationError("Task is not a Pi Harness task.");
    if (
      !leaseToken ||
      row.leaseToken !== leaseToken ||
      row.state !== TaskState.TASK_STATE_WORKING ||
      row.phase !== "executing"
    )
      return;
    await tx.a2ATask.update({
      where: { id: taskId },
      data: { phase: "resumable", leaseToken: null },
    });
  });
}

/**
 * Observer-only projection; native Session state remains the execution truth.
 * Progress updates the live snapshot without appending journal events, so a
 * long-running task cannot exhaust its stored payload budget on polling.
 */
export async function projectPiHarnessProgress(
  taskId: string,
  leaseToken: string,
  operationId: string,
  detail: string,
): Promise<void> {
  await db.$transaction(async (tx) => {
    const row = await lockTask(tx, taskId);
    if (
      !isPiHarnessTask(row) ||
      row.nativeOperationId !== operationId ||
      row.leaseToken !== leaseToken ||
      row.state !== TaskState.TASK_STATE_WORKING ||
      row.phase !== "executing" ||
      row.cancelRequestedAt
    )
      return;
    const task = Task.fromJSON(row.snapshot);
    if (!task.status) throw new Error("Task status is required.");
    task.status.timestamp = new Date().toISOString();
    task.status.message = agentMessage(task, detail.slice(-2048));
    await tx.a2ATask.update({
      where: { id: row.id },
      data: {
        statusAt: new Date(task.status.timestamp),
        snapshot: json(jsonTask(task)),
      },
    });
    // Projection accounting must not fail the durable native operation.
    await refreshTaskStorage(tx, row.id, true);
  });
}
/** Stage updates share the task lock with UI projection and terminal settlement. */
export async function recordTaskExecutionStage(
  id: string,
  leaseToken: string | null,
  stage: AgentExecutionStage,
): Promise<void> {
  await db.$transaction(async (tx) => {
    const row = await lockTask(tx, id);
    if (
      row.leaseToken !== leaseToken ||
      ![TaskState.TASK_STATE_SUBMITTED, TaskState.TASK_STATE_WORKING].includes(
        row.state,
      ) ||
      row.deadlineAt <= new Date()
    )
      return;
    const projection = row.uiProjection as Record<string, Prisma.JsonValue>;
    if (projection?.executionStage === stage) return;
    await tx.a2ATask.update({
      where: { id },
      data: { uiProjection: json({ ...projection, executionStage: stage }) },
    });
    await refreshTaskStorage(tx, id);
  });
}

export type FinishedTaskResult = { state: TaskState; detail?: string };

export async function finishTask(
  id: string,
  leaseToken: string,
  state: TaskState,
  detail?: string,
  artifact?: Artifact,
  nativeResult?: { nativeOperationId: string },
): Promise<FinishedTaskResult | undefined> {
  const committed = await db.$transaction(async (tx) => {
    const row = await lockTask(tx, id);
    if (
      row.leaseToken !== leaseToken ||
      row.state !== TaskState.TASK_STATE_WORKING
    )
      return;
    const native = isPiHarnessTask(row);
    const confirmedNative =
      native &&
      !!row.nativeOperationId &&
      nativeResult?.nativeOperationId === row.nativeOperationId;
    if (
      (nativeResult && !confirmedNative) ||
      (native && row.nativeOperationId && !confirmedNative)
    ) {
      throw new UnsupportedOperationError(
        "Native terminal result must match the bound operation.",
      );
    }
    if (
      confirmedNative &&
      ![
        TaskState.TASK_STATE_COMPLETED,
        TaskState.TASK_STATE_REJECTED,
        TaskState.TASK_STATE_CANCELED,
        TaskState.TASK_STATE_FAILED,
      ].includes(state)
    ) {
      throw new UnsupportedOperationError("Invalid native terminal state.");
    }
    if (
      native &&
      !confirmedNative &&
      state !== TaskState.TASK_STATE_FAILED &&
      state !== TaskState.TASK_STATE_CANCELED &&
      state !== TaskState.TASK_STATE_REJECTED
    ) {
      throw new UnsupportedOperationError(
        "Pi execution requires a bound native terminal result.",
      );
    }
    const task = Task.fromJSON(row.snapshot);
    const grant = row.grant as unknown as TaskGrant;
    const local = isLocalGrant(grant);
    if (
      !confirmedNative &&
      local &&
      [
        TaskState.TASK_STATE_COMPLETED,
        TaskState.TASK_STATE_INPUT_REQUIRED,
        TaskState.TASK_STATE_AUTH_REQUIRED,
      ].includes(state) &&
      !row.cancelRequestedAt &&
      row.deadlineAt > new Date()
    )
      await assertLocalGrant(grant, tx);
    if (
      !native &&
      local &&
      state === TaskState.TASK_STATE_COMPLETED &&
      !row.cancelRequestedAt &&
      row.deadlineAt > new Date()
    ) {
      // Continuation imports this store; only load its legacy join path when needed.
      const { suspendLocalTurn } = await import("./local-continuation");
      if (await suspendLocalTurn(tx, row, task, artifact)) return;
      if (row.pendingQuestion) {
        state = TaskState.TASK_STATE_INPUT_REQUIRED;
        detail = row.pendingQuestion;
        artifact = undefined;
      }
    }
    if (
      confirmedNative &&
      local &&
      row.pendingQuestion &&
      state === TaskState.TASK_STATE_COMPLETED &&
      !row.cancelRequestedAt &&
      row.deadlineAt > new Date()
    ) {
      await assertLocalGrant(grant, tx);
      state = TaskState.TASK_STATE_INPUT_REQUIRED;
      detail = row.pendingQuestion;
      artifact = undefined;
    }
    if (local && state === TaskState.TASK_STATE_COMPLETED && artifact) {
      const modes =
        SendMessageRequest.fromJSON(row.request).configuration
          ?.acceptedOutputModes ?? [];
      if (
        artifact.parts.some(
          (part) => !acceptsOutput(modes, part.mediaType || "text/plain"),
        )
      ) {
        // A non-text result requested by the caller must be published explicitly, not guessed from model prose.
        artifact = undefined;
        if (!task.artifacts.length) {
          state = TaskState.TASK_STATE_FAILED;
          detail =
            "The executor did not publish an artifact in the requested output format.";
        }
      }
    }
    // A confirmed native terminal result wins late cancellation/deadline races.
    const deadlineExceeded = row.deadlineAt <= new Date();
    const actual = confirmedNative
      ? state
      : row.cancelRequestedAt
        ? TaskState.TASK_STATE_CANCELED
        : deadlineExceeded
          ? TaskState.TASK_STATE_FAILED
          : state;
    let current = row;
    if (actual === TaskState.TASK_STATE_COMPLETED && artifact) {
      const outputCharacters = artifact.parts.reduce(
        (total, part) =>
          total +
          (part.content?.$case === "text" ? part.content.value.length : 0),
        0,
      );
      if (outputCharacters > A2A_LIMITS.outputCharacters)
        throw new A2AQuotaError();
      if (task.artifacts.length >= A2A_LIMITS.artifactsPerTask)
        throw new UnsupportedOperationError("Artifact limit reached.");
      const grant = row.grant as unknown as TaskGrant;
      stampArtifactProvenance(artifact, {
        taskId: id,
        contextId: task.contextId,
        targetId: isWorkspaceGrant(grant)
          ? isRemoteGrant(grant)
            ? grant.remoteAgentId
            : grant.agentId
          : grant.endpointPublicId,
        targetKind: isRemoteGrant(grant)
          ? "remote"
          : isLocalGrant(grant)
            ? "local"
            : "published",
      });
      task.artifacts.push(artifact);
      const event = StreamResponse.fromJSON({
        artifactUpdate: {
          taskId: id,
          contextId: task.contextId,
          artifact: Artifact.toJSON(artifact),
          append: false,
          lastChunk: true,
        },
      });
      current = await persist(tx, row, task, event);
    }
    if (!confirmedNative && actual === TaskState.TASK_STATE_CANCELED) {
      detail = undefined;
    } else if (
      !confirmedNative &&
      local &&
      !row.cancelRequestedAt &&
      deadlineExceeded
    ) {
      detail = taskDeadlineFailure(row);
    }
    transition(task, actual, detail);
    const updated = await persist(tx, current, task, statusEvent(task), {
      leaseToken: null,
      pendingQuestion: null,
      phase: terminal(actual) ? "done" : "paused",
    });
    if (local && terminal(actual) && actual !== TaskState.TASK_STATE_COMPLETED)
      await cancelLocalDescendants(tx, row);
    return { row: updated, state: actual, detail };
  });
  if (committed) await recordTaskSettled(committed.row);
  return committed
    ? { state: committed.state, detail: committed.detail }
    : undefined;
}
export async function interruptTask(
  id: string,
  detail: string,
  expected?: {
    remoteMessageId: string | null;
    phase: string;
    sequence?: number;
  },
): Promise<void> {
  const committed = await db.$transaction(async (tx) => {
    const row = await lockTask(tx, id);
    if (
      terminal(row.state) ||
      (expected &&
        (row.remoteMessageId !== expected.remoteMessageId ||
          row.phase !== expected.phase ||
          (expected.sequence !== undefined &&
            row.sequence !== expected.sequence)))
    )
      return;
    if (isPiHarnessTask(row) && row.nativeOperationId) {
      throw new UnsupportedOperationError(
        "A bound Pi operation must be resumed or canceled natively.",
      );
    }
    if (
      isLocalGrant(row.grant as unknown as TaskGrant) &&
      !row.cancelRequestedAt &&
      row.deadlineAt <= new Date()
    )
      detail = taskDeadlineFailure(row);
    const task = Task.fromJSON(row.snapshot);
    if (row.remoteDispatchedAt) {
      task.metadata = {
        ...task.metadata,
        toolplaneRemote: {
          ...(task.metadata?.toolplaneRemote as Record<string, unknown>),
          outcome: "unknown",
        },
      };
    }
    const actual =
      row.cancelRequestedAt && !row.remoteDispatchedAt
        ? TaskState.TASK_STATE_CANCELED
        : TaskState.TASK_STATE_FAILED;
    transition(
      task,
      actual,
      row.remoteDispatchedAt
        ? `${detail} Remote completion or cancellation could not be confirmed; the remote service may still be running.`
        : actual === TaskState.TASK_STATE_CANCELED
          ? undefined
          : detail,
    );
    const updated = await persist(tx, row, task, statusEvent(task), {
      leaseToken: null,
    });
    if (isLocalGrant(row.grant as unknown as TaskGrant))
      await cancelLocalDescendants(tx, row);
    return updated;
  });
  if (committed) await recordTaskSettled(committed);
}

/** Call only with a row returned by a successfully committed task transition. */
export async function recordTaskSettled(row: A2ATask): Promise<void> {
  if (settled(row.state))
    finishTaskOutput(
      row.id,
      row.state === TaskState.TASK_STATE_CANCELED
        ? "cancelled"
        : row.state === TaskState.TASK_STATE_FAILED ||
            row.state === TaskState.TASK_STATE_REJECTED
          ? "failed"
          : "completed",
    );
  try {
    if (!settled(row.state)) return;
    const taskState = taskStateName(TaskState[row.state]);
    const grant = row.grant as unknown as TaskGrant;
    if (
      isLocalGrant(grant) &&
      grant.entryPolicy &&
      isEntryRootGrant(grant, row.parentTaskId)
    ) {
      if (grant.entryPolicy.kind === "chat") {
        try {
          await persistSettledChatReply(row.id);
        } catch {
          await recordEvent({
            domain: "agent",
            eventName: "agent.chat_reply.persist_failed",
            level: "warn",
            workspaceId: grant.workspaceId,
            agentId: grant.agentId,
            taskId: row.id,
            attributes: { code: "CHAT_REPLY_PERSIST_FAILED" },
          });
        }
      }
      await recordEvent({
        domain: "agent",
        eventName: "agent.execution.settled",
        workspaceId: grant.workspaceId,
        agentId: grant.agentId,
        actorId: grant.actorId,
        taskId: row.id,
        conversationId:
          grant.entryPolicy.kind === "work"
            ? grant.entryPolicy.conversationId
            : (grant.entryPolicy.conversationId ?? grant.entryPolicy.sourceId),
        outcome: a2aTaskOutcome(taskState),
        durationMs: row.statusAt.getTime() - row.createdAt.getTime(),
        attributes: {
          taskId: row.id,
          contextId: row.contextId,
          entryKind: grant.entryPolicy.kind,
          state: taskState,
        },
      });
      return;
    }
    await recordA2AEvent({
      eventName: "a2a.task.settled",
      binding: {
        grant: row.grant as unknown as TaskGrant,
        taskId: row.id,
        contextId: row.contextId,
        rootTaskId: row.rootTaskId ?? row.id,
        parentTaskId: row.parentTaskId ?? undefined,
      },
      metadata: { direction: "internal", transport: "entry", taskState },
      outcome: a2aTaskOutcome(taskState),
      durationMs: row.statusAt.getTime() - row.createdAt.getTime(),
      response: () => jsonTask(historyView(Task.fromJSON(row.snapshot), 0)),
      responseKind: "json",
      responseComplete: true,
    });
  } catch {
    logHealth.failures += 1;
  }
}
function pageSignature(value: string) {
  const secret = runtimeEnv("AUTH_SECRET");
  if (!secret) throw new Error("Missing cursor signing key");
  return createHmac("sha256", secret)
    .update("a2a-page\0")
    .update(value)
    .digest("hex");
}
export async function listTasks(
  grant: TaskGrant,
  params: ListTasksRequest,
): Promise<ListTasksResponse> {
  await assertLiveGrant(grant, "read");
  const pageSize = params.pageSize ?? 50;
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100)
    throw new RequestMalformedError("Invalid pageSize.");
  const filter = digest([
    grant.ownerKey,
    params.contextId,
    params.status,
    params.statusTimestampAfter,
  ]);
  let cursor: { at: string; id: string } | null = null;
  if (params.pageToken) {
    try {
      const [body, signature, extra] = params.pageToken.split(".");
      const expected = pageSignature(body);
      if (
        extra ||
        signature?.length !== expected.length ||
        !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
      )
        throw new Error();
      const parsed = JSON.parse(Buffer.from(body, "base64url").toString());
      if (
        parsed.filter !== filter ||
        typeof parsed.id !== "string" ||
        typeof parsed.at !== "string" ||
        !Number.isFinite(Date.parse(parsed.at))
      )
        throw new Error();
      cursor = { at: parsed.at, id: parsed.id };
    } catch {
      throw new RequestMalformedError("Invalid page token.");
    }
  }
  const where: Prisma.A2ATaskWhereInput = {
    context: { ...scope(grant), expiresAt: { gt: new Date() } },
    ...(params.contextId ? { contextId: params.contextId } : {}),
    ...(params.status ? { state: params.status } : {}),
    ...(params.statusTimestampAfter
      ? { statusAt: { gte: new Date(params.statusTimestampAfter) } }
      : {}),
  };
  const paged: Prisma.A2ATaskWhereInput = cursor
    ? {
        AND: [
          where,
          {
            OR: [
              { statusAt: { lt: new Date(cursor.at) } },
              { statusAt: new Date(cursor.at), id: { lt: cursor.id } },
            ],
          },
        ],
      }
    : where;
  const [totalSize, found] = await db.$transaction([
    db.a2ATask.count({ where }),
    db.a2ATask.findMany({
      where: paged,
      orderBy: [{ statusAt: "desc" }, { id: "desc" }],
      take: pageSize + 1,
    }),
  ]);
  const rows = found.slice(0, pageSize);
  const last = rows.at(-1);
  const body = last
    ? Buffer.from(
        JSON.stringify({
          filter,
          at: last.statusAt.toISOString(),
          id: last.id,
        }),
      ).toString("base64url")
    : "";
  return {
    tasks: rows.map((row) =>
      historyView(
        Task.fromJSON(row.snapshot),
        params.historyLength,
        params.includeArtifacts ?? false,
      ),
    ),
    pageSize,
    totalSize,
    nextPageToken:
      last && found.length > pageSize ? `${body}.${pageSignature(body)}` : "",
  };
}
export async function eventsAfter(
  grant: TaskGrant,
  id: string,
  sequence: number,
) {
  await getTaskRow(grant, id);
  return db.a2AEvent.findMany({
    where: { taskId: id, sequence: { gt: sequence } },
    orderBy: { sequence: "asc" },
    take: 100,
  });
}

/** Caller already owns the workspace-before-task lock. Active runtimes acknowledge stop themselves. */
export async function cancelLocalDescendants(tx: Tx, parent: A2ATask) {
  if (!parent.rootTaskId) return;
  const rows = await tx.a2ATask.findMany({
    where: { rootTaskId: parent.rootTaskId },
    orderBy: { depth: "asc" },
  });
  const ancestors = new Set([parent.id]);
  for (const row of rows) {
    if (!row.parentTaskId || !ancestors.has(row.parentTaskId)) continue;
    ancestors.add(row.id);
    if (terminal(row.state)) continue;
    // An observed terminal peer has no business execution to cancel. Its retained file reception remains retryable.
    if (row.remoteObservedState != null && terminal(row.remoteObservedState))
      continue;
    const native = isPiHarnessTask(row);
    if (
      isRemoteGrant(row.grant as unknown as TaskGrant) &&
      row.remoteDispatchedAt
    ) {
      await markRemoteCancellation(tx, row, Task.fromJSON(row.snapshot));
    } else if (
      (native && row.nativeOperationId) ||
      (row.phase === "executing" && row.leaseToken)
    ) {
      await tx.a2ATask.update({
        where: { id: row.id },
        data: { cancelRequestedAt: row.cancelRequestedAt ?? new Date() },
      });
    } else {
      const task = Task.fromJSON(row.snapshot);
      transition(task, TaskState.TASK_STATE_CANCELED);
      await persist(tx, row, task, statusEvent(task), {
        cancelRequestedAt: new Date(),
      });
    }
  }
}

/** A queued continuation still refers to a live peer task; cancellation must remain observable. */
async function markRemoteCancellation(tx: Tx, row: A2ATask, task: Task) {
  const data = {
    cancelRequestedAt: row.cancelRequestedAt ?? new Date(),
    ...(row.leaseToken
      ? {}
      : { phase: "remote-waiting", remotePollAt: new Date() }),
  };
  if (row.state === TaskState.TASK_STATE_SUBMITTED) {
    transition(task, TaskState.TASK_STATE_WORKING);
    await persist(tx, row, task, statusEvent(task), data);
  } else await tx.a2ATask.update({ where: { id: row.id }, data });
}
