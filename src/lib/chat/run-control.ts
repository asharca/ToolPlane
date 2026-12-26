import "server-only";
import {
  workspaceScopeWhere,
  type WorkspaceScope,
} from "@/lib/workspace/scope";
import { randomUUID } from "node:crypto";
import type { UIMessageChunk } from "ai";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import {
  beginRuntimeOperation,
  runtimeAbortSignal,
} from "@/lib/runtime/ownership-state";
import { logSystemEvent } from "@/lib/observability/system";
import { ModelRequestError } from "@/lib/agents/native";
import { chatMessageMetadata } from "./message-outcome";
import {
  chatRunFailureCode,
  chatRunFailures,
  type ChatRunFailureCode,
} from "./run-failures";
import { CHAT_TURN_STALE_AFTER_MS } from "./admission";
import { completeChatTurn, finishChatTurn } from "./history";
import {
  chatExecutionProgressChunk,
  readChatExecutionProgress,
  type ChatExecutionStage,
} from "./execution-stage";

export type ChatRunFence = { leaseToken: string; generation: number };
export type ChatRunScope = {
  threadId: string;
  turnId: string;
  assistantMessageId: string;
  workspace: WorkspaceScope;
};
export type ChatRunOutput = {
  stream: ReadableStream<UIMessageChunk>;
  turnId: string;
  cursor: number;
  status: string;
};
const LEASE_MS = 30_000;
const globals = globalThis as typeof globalThis & {
  __chatRuns?: Map<string, { turnId: string; controller: AbortController }>;
};
globals.__chatRuns ??= new Map();
const runs = globals.__chatRuns;
export function chatRunFenceWhere(turnId: string, fence: ChatRunFence) {
  return {
    id: turnId,
    status: "pending",
    ...fence,
    leaseExpiresAt: { gt: new Date() },
  };
}
export async function lockChatRun(
  tx: Prisma.TransactionClient,
  turnId: string,
  fence: ChatRunFence,
) {
  const claim = await tx.chatTurn.updateMany({
    where: chatRunFenceWhere(turnId, fence),
    data: { leaseToken: fence.leaseToken },
  });
  if (claim.count !== 1) throw new Error("Chat execution lease was lost.");
  return tx.chatTurn.findUniqueOrThrow({ where: { id: turnId } });
}
function json(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function modelFailureCode(error: ModelRequestError): ChatRunFailureCode {
  if (error.reason === "TIMEOUT") return "CHAT_RUN_MODEL_TIMEOUT";
  if (error.reason === "UNREACHABLE") return "CHAT_RUN_MODEL_UNREACHABLE";
  const status = Number(/^HTTP_(\d{3})$/.exec(error.reason)?.[1]);
  if (status === 401 || status === 403) return "CHAT_RUN_MODEL_AUTH_REJECTED";
  if (status === 404) return "CHAT_RUN_MODEL_NOT_FOUND";
  if (status === 429) return "CHAT_RUN_MODEL_RATE_LIMITED";
  if (status >= 500) return "CHAT_RUN_MODEL_UNAVAILABLE";
  if (status >= 400) return "CHAT_RUN_MODEL_REJECTED";
  return "CHAT_RUN_MODEL_FAILED";
}

/** The fixed failure for an execution error, including a provider request failure. */
export function chatExecutionFailureCode(error: unknown): ChatRunFailureCode {
  return error instanceof ModelRequestError
    ? modelFailureCode(error)
    : chatRunFailureCode(error);
}

/**
 * Error text for the execution stream. A provider failure becomes its fixed safe
 * text (its provider text is logged by `model.call`); other errors keep their
 * message for the `chat.run.execution_failed` log and are persisted as safe text.
 */
export function chatRunErrorText(error: unknown): string {
  if (error instanceof ModelRequestError)
    return chatRunFailures.text(modelFailureCode(error));
  return error instanceof Error
    ? error.message
    : chatRunFailures.text("CHAT_RUN_FAILED");
}

// The event and partial message snapshot commit together, before a subscriber can see either.
export async function appendChatRunEvent(
  scope: ChatRunScope,
  fence: ChatRunFence,
  payload: UIMessageChunk,
) {
  await db.$transaction(async (tx) => {
    const turn = await lockChatRun(tx, scope.turnId, fence);
    if (payload.type === "text-delta" || payload.type === "reasoning-delta") {
      const message = await tx.chatMessage.findUniqueOrThrow({
        where: { id: scope.assistantMessageId },
      });
      const parts = Array.isArray(message.parts)
        ? (message.parts as Array<Record<string, unknown>>)
        : [];
      const kind = payload.type === "text-delta" ? "text" : "reasoning";
      let part = parts.find(
        (item) => item.type === kind && item.id === payload.id,
      );
      if (!part) {
        part = { type: kind, id: payload.id, text: "" };
        parts.push(part);
      }
      part.text = String(part.text ?? "") + payload.delta;
      await tx.chatMessage.update({
        where: { id: message.id },
        data: { parts: json(parts) },
      });
    } else if (
      payload.type === "tool-input-start" ||
      payload.type === "tool-input-available" ||
      payload.type === "tool-output-available" ||
      payload.type === "tool-output-error"
    ) {
      const message = await tx.chatMessage.findUniqueOrThrow({
        where: { id: scope.assistantMessageId },
      });
      const parts = Array.isArray(message.parts)
        ? (message.parts as Array<Record<string, unknown>>)
        : [];
      let part = parts.find((item) => item.toolCallId === payload.toolCallId);
      if (!part) {
        if (!("toolName" in payload))
          throw new Error("Tool output has no persisted input.");
        part = {
          type: "dynamic-tool",
          toolCallId: payload.toolCallId,
          toolName: payload.toolName,
        };
        parts.push(part);
      }
      if (payload.type === "tool-input-start") part.state = "input-streaming";
      if (payload.type === "tool-input-available") {
        part.state = "input-available";
        part.input = payload.input;
        part.toolName = payload.toolName;
      }
      if (payload.type === "tool-output-available") {
        part.state = "output-available";
        part.output = payload.output;
      }
      if (payload.type === "tool-output-error") {
        part.state = "output-error";
        part.errorText = payload.errorText;
      }
      await tx.chatMessage.update({
        where: { id: message.id },
        data: { parts: json(parts) },
      });
    }
    await tx.chatRunEvent.create({
      data: {
        turnId: scope.turnId,
        generation: fence.generation,
        sequence: turn.lastEventSequence + 1,
        payload: json(payload),
      },
    });
  });
}

export async function appendChatExecutionStage(
  scope: ChatRunScope,
  fence: ChatRunFence,
  stage: ChatExecutionStage,
) {
  await db.$transaction(async (tx) => {
    const turn = await lockChatRun(tx, scope.turnId, fence);
    const sequence = turn.lastEventSequence + 1;
    await tx.chatRunEvent.create({
      data: {
        turnId: scope.turnId,
        generation: fence.generation,
        sequence,
        payload: chatExecutionProgressChunk(scope.turnId, stage, sequence),
      },
    });
  });
}

// Recovery never restarts a partial provider stream or an effect whose outcome is unknown.
export async function recoverStaleChatRuns(threadId?: string) {
  const stale = await db.chatTurn.findMany({
    where: {
      ...(threadId ? { threadId } : {}),
      status: "pending",
      OR: [
        { leaseExpiresAt: { lte: new Date() } },
        {
          leaseToken: null,
          createdAt: { lt: new Date(Date.now() - CHAT_TURN_STALE_AFTER_MS) },
        },
      ],
    },
    select: {
      id: true,
      threadId: true,
      createdAt: true,
      startedAt: true,
      thread: { select: { workspaceId: true } },
    },
  });
  for (const candidate of stale) {
    const recovered = await db.$transaction(async (tx) => {
      const [turn] = await tx.chatTurn.updateManyAndReturn({
        where: {
          id: candidate.id,
          status: "pending",
          OR: [
            { leaseExpiresAt: { lte: new Date() } },
            {
              leaseToken: null,
              createdAt: {
                lt: new Date(Date.now() - CHAT_TURN_STALE_AFTER_MS),
              },
            },
          ],
        },
        data: {
          generation: { increment: 1 },
          leaseToken: null,
          leaseExpiresAt: null,
        },
        select: {
          id: true,
          generation: true,
          lastEventSequence: true,
          stopRequestedAt: true,
        },
      });
      if (!turn) return null;
      await tx.chatToolConfirmation.updateMany({
        where: { turnId: turn.id, status: "executing" },
        data: {
          status: "execution_unknown",
          error: "Execution owner lost; reconcile externally, do not replay.",
        },
      });
      const unknown = await tx.chatToolConfirmation.findFirst({
        where: { turnId: turn.id, status: "execution_unknown" },
        select: { id: true },
      });
      const code = unknown
        ? "CHAT_RUN_OUTCOME_UNKNOWN"
        : turn.stopRequestedAt
          ? "CHAT_RUN_CANCELLED"
          : "CHAT_RUN_LEASE_EXPIRED";
      const cancelled = code === "CHAT_RUN_CANCELLED";
      const status = cancelled ? "cancelled" : "failed";
      const error = chatRunFailures.text(code);
      const completedAt = new Date();
      await tx.chatTurn.update({
        where: { id: turn.id },
        data: {
          status,
          error: cancelled ? null : error,
          errorAt: cancelled ? null : completedAt,
          completedAt,
        },
      });
      await tx.chatMessage.updateMany({
        where: { turnId: turn.id, role: "assistant" },
        data: { status },
      });
      await tx.chatRunEvent.create({
        data: {
          turnId: turn.id,
          generation: turn.generation,
          sequence: turn.lastEventSequence + 1,
          payload: cancelled
            ? { type: "abort" }
            : { type: "error", errorText: error },
        },
      });
      return code;
    });
    if (recovered) {
      const active = runs.get(candidate.threadId);
      if (active?.turnId === candidate.id)
        active.controller.abort(new Error("Chat execution lease expired."));
      logSystemEvent("chat.run.settled", {
        domain: "agent",
        runId: candidate.id,
        conversationId: candidate.threadId,
        workspaceId: candidate.thread.workspaceId,
        outcome: recovered === "CHAT_RUN_CANCELLED" ? "cancelled" : "error",
        durationMs:
          Date.now() - (candidate.startedAt ?? candidate.createdAt).getTime(),
        error: new Error(chatRunFailures.text(recovered)),
        errorCode: recovered,
      });
    }
  }
}

export async function startChatRun(
  scope: ChatRunScope,
  createStream: (
    signal: AbortSignal,
    fence: ChatRunFence,
  ) => ReadableStream<UIMessageChunk>,
  finalize?: (fence: ChatRunFence) => Promise<{
    outcome: "success" | "error" | "cancelled";
    error?: unknown;
  }>,
): Promise<ChatRunOutput> {
  await recoverStaleChatRuns(scope.threadId);
  const fence = await db.$transaction(async (tx) => {
    const token = randomUUID();
    const claim = await tx.chatTurn.updateMany({
      where: {
        id: scope.turnId,
        threadId: scope.threadId,
        status: "pending",
        leaseToken: null,
        stopRequestedAt: null,
        thread: { workspace: workspaceScopeWhere(scope.workspace) },
      },
      data: {
        leaseToken: token,
        leaseExpiresAt: new Date(Date.now() + LEASE_MS),
        generation: { increment: 1 },
        actorUserId: scope.workspace.actorUserId,
        startedAt: new Date(),
      },
    });
    if (!claim.count) return null;
    const turn = await tx.chatTurn.findUniqueOrThrow({
      where: { id: scope.turnId },
    });
    return { leaseToken: token, generation: turn.generation };
  });
  if (fence) {
    const started = Date.now();
    let settlement: {
      outcome: "success" | "error" | "cancelled";
      error?: unknown;
    } = { outcome: "error" };
    let toolCallCount = 0;
    const release = beginRuntimeOperation();
    const controller = new AbortController();
    const ownerSignal = runtimeAbortSignal();
    const signal = ownerSignal
      ? AbortSignal.any([controller.signal, ownerSignal])
      : controller.signal;
    runs.set(scope.threadId, { turnId: scope.turnId, controller });
    const deadline = setTimeout(
      () =>
        controller.abort(
          new DOMException("Chat turn timed out.", "TimeoutError"),
        ),
      CHAT_TURN_STALE_AFTER_MS,
    );
    deadline.unref?.();
    let checking = false;
    const timer = setInterval(() => {
      if (checking) return;
      checking = true;
      void db.chatTurn
        .updateMany({
          where: {
            ...chatRunFenceWhere(scope.turnId, fence),
            ...(signal.aborted
              ? {}
              : {
                  stopRequestedAt: null,
                  thread: { workspace: workspaceScopeWhere(scope.workspace) },
                }),
          },
          data: { leaseExpiresAt: new Date(Date.now() + LEASE_MS) },
        })
        .then(async (claim) => {
          if (claim.count) return;
          const turn = await db.chatTurn.findUnique({
            where: { id: scope.turnId },
          });
          if (turn?.status === "completed") return;
          controller.abort(
            turn?.stopRequestedAt
              ? new DOMException("Chat turn stopped by user.", "AbortError")
              : new Error("Chat execution access or lease was lost."),
          );
        })
        .catch((error) => controller.abort(error))
        .finally(() => {
          checking = false;
        });
    }, 3000);
    timer.unref?.();
    void (async () => {
      // Do not cancel the reader: cancellation can close the UI stream before a
      // remote effect has settled. The execution signal cancels the producer.
      const reader = createStream(signal, fence).getReader();
      let streamFailure: Error | undefined;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          // Terminal publication belongs to the finalizer transaction, after
          // all buffered nonterminal events and partial snapshots have landed.
          if (value.type === "error") {
            streamFailure = new Error(value.errorText);
            continue;
          }
          if (value.type === "abort") {
            streamFailure = new DOMException(
              "Chat stream aborted.",
              "AbortError",
            );
            continue;
          }
          if (value.type === "finish") continue;
          await appendChatRunEvent(scope, fence, value);
          if (value.type === "tool-input-available") toolCallCount += 1;
        }
        if (signal.aborted) throw signal.reason;
        if (streamFailure) throw streamFailure;
        if (
          await db.chatToolConfirmation.count({
            where: {
              turnId: scope.turnId,
              status: { in: ["executing", "execution_unknown"] },
            },
          })
        )
          throw new Error(chatRunFailures.text("CHAT_RUN_OUTCOME_UNKNOWN"));
        if (finalize) settlement = await finalize(fence);
        else {
          const message = await db.chatMessage.findUniqueOrThrow({
            where: { id: scope.assistantMessageId },
          });
          await completeChatTurn(
            scope.threadId,
            scope.turnId,
            scope.assistantMessageId,
            message.parts as Array<Record<string, unknown>>,
            fence,
          );
          settlement = { outcome: "success" };
        }
      } finally {
        reader.releaseLock();
      }
    })()
      .catch(async (error) => {
        settlement = {
          outcome: error?.name === "AbortError" ? "cancelled" : "error",
          error,
        };
        controller.abort(error);
        await db.$transaction(async (tx) => {
          await lockChatRun(tx, scope.turnId, fence);
          await tx.chatToolConfirmation.updateMany({
            where: { turnId: scope.turnId, status: "executing" },
            data: {
              status: "execution_unknown",
              error: "Tool execution interrupted; do not replay.",
            },
          });
        });
        const unknownEffects = await db.chatToolConfirmation.count({
          where: { turnId: scope.turnId, status: "execution_unknown" },
        });
        if (unknownEffects) settlement.outcome = "error";
        const cancelled = !unknownEffects && error?.name === "AbortError";
        const code = unknownEffects
          ? "CHAT_RUN_OUTCOME_UNKNOWN"
          : cancelled
            ? "CHAT_RUN_CANCELLED"
            : chatExecutionFailureCode(error);
        logSystemEvent("chat.run.execution_failed", {
          domain: "agent",
          workspaceId: scope.workspace.id,
          runId: scope.turnId,
          conversationId: scope.threadId,
          error,
          errorCode: code,
        });
        await finishChatTurn(
          scope.threadId,
          scope.turnId,
          cancelled ? "cancelled" : "failed",
          chatRunFailures.text(code),
          scope.assistantMessageId,
          undefined,
          fence,
        );
      })
      .catch((error) => {
        settlement = { outcome: "error", error };
        logSystemEvent("chat.run.persistence_failed", {
          domain: "agent",
          workspaceId: scope.workspace.id,
          runId: scope.turnId,
          conversationId: scope.threadId,
          error,
        });
      })
      .finally(async () => {
        clearTimeout(deadline);
        clearInterval(timer);
        if (runs.get(scope.threadId)?.controller === controller)
          runs.delete(scope.threadId);
        release();
        try {
          const turn = await db.chatTurn.findUnique({
            where: { id: scope.turnId },
            select: {
              generation: true,
              status: true,
              startedAt: true,
              completedAt: true,
            },
          });
          // Recovery increments the generation and owns its terminal event. A failed
          // persistence attempt is not settled yet and will be logged by recovery.
          if (!turn?.completedAt || turn.generation !== fence.generation)
            return;
          settlement.outcome =
            turn.status === "completed"
              ? "success"
              : turn.status === "cancelled"
                ? "cancelled"
                : "error";
          logSystemEvent("chat.run.settled", {
            domain: "agent",
            workspaceId: scope.workspace.id,
            runId: scope.turnId,
            conversationId: scope.threadId,
            outcome: settlement.outcome,
            durationMs: Math.max(
              0,
              turn.completedAt.getTime() -
                (turn.startedAt?.getTime() ?? started),
            ),
            attributes: { toolCallCount },
            error: settlement.error,
            errorCode:
              settlement.outcome === "success"
                ? undefined
                : settlement.outcome === "cancelled"
                  ? "CHAT_RUN_CANCELLED"
                  : chatExecutionFailureCode(settlement.error),
          });
        } catch (error) {
          logSystemEvent("chat.run.settlement_read_failed", {
            domain: "agent",
            workspaceId: scope.workspace.id,
            runId: scope.turnId,
            conversationId: scope.threadId,
            error,
          });
        }
      });
  }
  const output = await subscribeChatRun(
    scope.threadId,
    scope.assistantMessageId,
    {
      workspace: scope.workspace,
      runId: scope.turnId,
    },
  );
  if (!output) throw new Error("Chat run subscription is unavailable.");
  return output;
}

export async function subscribeChatRun(
  threadId: string,
  assistantMessageId: string | null,
  options: {
    workspace: WorkspaceScope;
    runId?: string;
    afterSequence?: number;
  },
): Promise<ChatRunOutput | null> {
  await recoverStaleChatRuns(threadId);
  const turn = await db.chatTurn.findFirst({
    where: {
      threadId,
      ...(options.runId
        ? { id: options.runId }
        : {
            messages: {
              some: { id: assistantMessageId ?? "", role: "assistant" },
            },
          }),
      thread: { workspace: workspaceScopeWhere(options.workspace) },
    },
    orderBy: { createdAt: "desc" },
  });
  if (!turn) return null;
  let cursor = options.afterSequence ?? 0;
  if (
    !Number.isSafeInteger(cursor) ||
    cursor < 0 ||
    cursor > turn.lastEventSequence
  )
    throw new Error("Invalid chat event cursor.");
  let closed = false;
  let wake: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    turnId: turn.id,
    cursor,
    status: turn.status,
    stream: new ReadableStream<UIMessageChunk>({
      async pull(controller) {
        while (!closed) {
          const authorized = await db.chatThread.findFirst({
            where: {
              id: threadId,
              workspace: workspaceScopeWhere(options.workspace),
            },
            select: { id: true },
          });
          if (!authorized) {
            closed = true;
            controller.close();
            return;
          }
          const events = await db.chatRunEvent.findMany({
            where: {
              turnId: turn.id,
              sequence: { gt: cursor },
              turn: {
                threadId,
                thread: { workspace: workspaceScopeWhere(options.workspace) },
              },
            },
            orderBy: { sequence: "asc" },
            take: 128,
          });
          if (closed) return;
          if (events.length) {
            for (const event of events) {
              cursor = event.sequence;
              controller.enqueue(event.payload as unknown as UIMessageChunk);
              controller.enqueue({
                type: "data-chat-cursor",
                data: { runId: turn.id, sequence: cursor },
                transient: true,
              });
            }
            return;
          }
          const current = await db.chatTurn.findUnique({
            where: { id: turn.id },
            select: { status: true, lastEventSequence: true },
          });
          if (
            !current ||
            (current.status !== "pending" &&
              current.lastEventSequence === cursor)
          ) {
            closed = true;
            controller.close();
            return;
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
            timer = setTimeout(resolve, 200);
          });
          await recoverStaleChatRuns(threadId);
        }
      },
      cancel() {
        closed = true;
        clearTimeout(timer);
        wake?.();
      },
    }),
  };
}
export async function cancelChatRun(
  scope: WorkspaceScope,
  threadId: string,
  turnId: string,
) {
  const where = {
    id: turnId,
    threadId,
    thread: { workspace: workspaceScopeWhere(scope) },
  };
  const requested = await db.$transaction(async (tx) => {
    const claim = await tx.chatTurn.updateMany({
      where: { ...where, status: "pending" },
      data: { stopRequestedAt: new Date() },
    });
    if (!claim.count) return false;
    const turn = await tx.chatTurn.findFirst({ where });
    if (!turn) return false;
    if (!turn.leaseToken) {
      await tx.chatRunEvent.create({
        data: {
          turnId,
          generation: turn.generation,
          sequence: turn.lastEventSequence + 1,
          payload: { type: "abort" },
        },
      });
      const updated = await tx.chatTurn.updateMany({
        where,
        data: { status: "cancelled", completedAt: new Date() },
      });
      if (!updated.count) throw new Error("Chat Run not found.");
      await tx.chatMessage.updateMany({
        where: {
          turnId,
          threadId,
          thread: { workspace: workspaceScopeWhere(scope) },
          role: "assistant",
          status: "pending",
        },
        data: { status: "cancelled" },
      });
    }
    return true;
  });
  if (!requested) return false;
  const run = runs.get(threadId);
  if (run?.turnId === turnId)
    run.controller.abort(
      new DOMException("Chat turn stopped by user.", "AbortError"),
    );
  await recoverStaleChatRuns(threadId);
  return true;
}

export function chatRunHeaders(output: ChatRunOutput) {
  return {
    "X-Chat-Turn-Id": output.turnId,
    "X-Chat-Run-Id": output.turnId,
    "X-Chat-Cursor": String(output.cursor),
    "X-Chat-Run-Status": output.status,
  };
}

export async function getChatRunSnapshot(
  threadId: string,
  options: { workspace: WorkspaceScope; runId?: string },
) {
  await recoverStaleChatRuns(threadId);
  const turn = await db.chatTurn.findFirst({
    where: {
      threadId,
      ...(options.runId ? { id: options.runId } : {}),
      thread: { workspace: workspaceScopeWhere(options.workspace) },
    },
    orderBy: { createdAt: "desc" },
    include: {
      events: {
        where: { payload: { path: ["type"], equals: "data-chat-execution" } },
        orderBy: { sequence: "desc" },
        take: 1,
        select: { payload: true },
      },
      confirmations: { orderBy: { createdAt: "asc" } },
      messages: {
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: {
          id: true,
          role: true,
          parentId: true,
          parts: true,
          status: true,
        },
      },
    },
  });
  if (!turn) return null;
  const latestExecution = turn.events[0]?.payload;
  const execution = readChatExecutionProgress(
    latestExecution &&
      typeof latestExecution === "object" &&
      !Array.isArray(latestExecution)
      ? latestExecution.data
      : null,
  );
  const phase = turn.confirmations.some(
    (item) => item.status === "execution_unknown",
  )
    ? "execution_unknown"
    : turn.status !== "pending"
      ? turn.error === chatRunFailures.text("CHAT_RUN_LEASE_EXPIRED") ||
        turn.error === "Execution interrupted: owner lease expired."
        ? "interrupted"
        : turn.status
      : turn.stopRequestedAt
        ? "stopping"
        : turn.confirmations.some((item) => item.status === "executing")
          ? "tool_calling"
          : turn.confirmations.some((item) => item.status === "awaiting_user")
            ? "awaiting_user"
            : (execution?.stage ?? (turn.startedAt ? "preparing" : "queued"));
  return {
    runId: turn.id,
    turnId: turn.id,
    status: turn.status,
    phase,
    execution,
    cursor: turn.lastEventSequence,
    generation: turn.generation,
    stopRequested: !!turn.stopRequestedAt,
    error: turn.error,
    messages: turn.messages.map((message) => ({
      ...message,
      metadata: chatMessageMetadata(message, turn.error),
    })),
    confirmations: turn.confirmations,
  };
}
