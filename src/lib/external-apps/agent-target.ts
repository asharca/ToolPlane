import "server-only";
import { Task, TaskState } from "@a2a-js/sdk";
import {
  RequestMalformedError,
  TaskNotFoundError,
  UnsupportedOperationError,
} from "@a2a-js/sdk/errors";
import { settled } from "@/lib/a2a/model";
import type { LocalA2AGrant } from "@/lib/a2a/principal";
import { A2AQuotaError } from "@/lib/a2a/quotas";
import { requestCancellation } from "@/lib/a2a/store";
import { persistSettledChatReply } from "@/lib/agents/execution/chat-reply";
import { submitAgentEntry } from "@/lib/agents/execution/entries";
import {
  subscribeTaskOutput,
  taskOutput,
} from "@/lib/agents/execution/live-output";
import {
  runtimeFailureText,
  taskRuntimeFailure,
} from "@/lib/agents/runtime-failure";
import { AgentRevisionError } from "@/lib/agents/revisions";
import { db } from "@/lib/db";
import type { ExternalUserPrincipal } from "./auth";
import { ExternalAppError } from "./errors";
import {
  createTurnProjection,
  replyText,
  type ExternalTurnEvent,
  type ExternalTurnResult,
} from "./events";
import { holdTaskTokens, type EndUserTokens } from "./mcp-identity";

/** Streams stay smooth without one event per token. */
const COALESCE_MS = 50;
/** Finds a settlement whose in-process notification was missed. */
const RECHECK_MS = 5_000;

export async function startAgentTurn(
  principal: ExternalUserPrincipal,
  conversationId: string,
  input: { text: string; idempotencyKey: string; tokens: EndUserTokens },
  signal: AbortSignal,
) {
  const { row } = await submitAgentEntry({
    kind: "chat",
    sourceId: conversationId,
    externalAppId: principal.appId,
    workspaceId: principal.scope.id,
    agentId: principal.target.id,
    actorId: principal.scope.actorUserId,
    messageId: input.idempotencyKey,
    text: input.text,
  }).catch((error: unknown) => {
    throw admissionError(error);
  });
  if (!settled(row.state)) holdTaskTokens(row.id, input.tokens, row.deadlineAt);
  return { turnId: row.id, events: agentTurnEvents(row.id, signal) };
}

function admissionError(error: unknown): unknown {
  // Input was validated before admission, so only a reused key is malformed.
  if (error instanceof RequestMalformedError)
    return new ExternalAppError("idempotency_conflict");
  if (error instanceof UnsupportedOperationError)
    return new ExternalAppError(
      error.message === "AGENT_BUDGET_EXCEEDED"
        ? "budget_exceeded"
        : "target_unavailable",
    );
  if (error instanceof A2AQuotaError)
    return new ExternalAppError("concurrency_limited");
  if (error instanceof TaskNotFoundError || error instanceof AgentRevisionError)
    return new ExternalAppError("target_unavailable");
  return error;
}

/** The task must be a top-level turn of this very conversation. */
async function conversationTask(conversationId: string, taskId: string) {
  const receipt = await db.a2AEntryReceipt.findFirst({
    where: { taskId, binding: { kind: "chat", sourceId: conversationId } },
    select: { task: { select: { id: true, grant: true, state: true } } },
  });
  if (!receipt) throw new ExternalAppError("turn_not_found");
  return receipt.task;
}

export async function resumeAgentTurn(
  conversationId: string,
  taskId: string,
  signal: AbortSignal,
) {
  await conversationTask(conversationId, taskId);
  return agentTurnEvents(taskId, signal);
}

export async function cancelAgentTurn(conversationId: string, taskId: string) {
  const task = await conversationTask(conversationId, taskId);
  if (settled(task.state)) return false;
  await requestCancellation(task.grant as unknown as LocalA2AGrant, task.id);
  return true;
}

async function* agentTurnEvents(
  taskId: string,
  signal: AbortSignal,
): AsyncGenerator<ExternalTurnEvent> {
  const projection = createTurnProjection();
  let wake = Promise.withResolvers<void>();
  let settling = true;
  const unsubscribe = subscribeTaskOutput((id, reason) => {
    if (id !== taskId) return;
    if (reason === "persist") settling = true;
    wake.resolve();
  });
  let recheckAt = 0;
  try {
    while (!signal.aborted) {
      wake = Promise.withResolvers<void>();
      const output = taskOutput(taskId);
      if (output) {
        yield* projection.text(output.text);
        for (const activity of output.activities) {
          if (activity.type !== "tool" || activity.source) continue;
          yield* projection.tool(
            activity.toolCallId ?? activity.id,
            activity.originalToolName ?? activity.toolName ?? "",
            activity.status === "cancelled" ? "failed" : activity.status,
          );
        }
      }
      if (settling || Date.now() >= recheckAt) {
        settling = false;
        recheckAt = Date.now() + RECHECK_MS;
        const row = await db.a2ATask.findUnique({
          where: { id: taskId },
          select: { state: true, snapshot: true },
        });
        if (!row) return;
        if (settled(row.state)) {
          yield { type: "completed", ...(await agentTurnResult(taskId, row)) };
          return;
        }
      }
      await pause(wake.promise, RECHECK_MS, signal);
      await pause(undefined, COALESCE_MS, signal);
    }
  } finally {
    unsubscribe();
  }
}

/** Resolves on the wake-up, the timeout, or the reader going away. */
async function pause(
  until: Promise<void> | undefined,
  ms: number,
  signal: AbortSignal,
) {
  const timeout = Promise.withResolvers<void>();
  const timer = setTimeout(timeout.resolve, ms);
  const stop = () => timeout.resolve();
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  await Promise.race([timeout.promise, ...(until ? [until] : [])]);
  clearTimeout(timer);
  signal.removeEventListener("abort", stop);
}

async function agentTurnResult(
  taskId: string,
  row: { state: number; snapshot: unknown },
): Promise<ExternalTurnResult> {
  const text = replyText(await persistSettledChatReply(taskId));
  if (row.state === TaskState.TASK_STATE_COMPLETED)
    return { status: "completed", text };
  if (row.state === TaskState.TASK_STATE_CANCELED)
    return { status: "cancelled", text };
  if (row.state === TaskState.TASK_STATE_INPUT_REQUIRED)
    return { status: "input_required", text };
  const failure = taskRuntimeFailure(Task.fromJSON(row.snapshot)) ?? {
    code: "PI_EXECUTION_FAILED",
  };
  return {
    status: "failed",
    text,
    error: { code: failure.code, message: runtimeFailureText(failure) },
  };
}
