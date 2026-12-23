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
import { attachedFileText } from "@/lib/attachments/attached-file-text";
import { stageConversationAttachments } from "@/lib/attachments/work";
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
import {
  parseRuntimeUsage,
  RUNTIME_USAGE_PART,
} from "@/lib/agents/runtime-commands";
import { displayToolName } from "@/lib/conversation/content-blocks";
import { db } from "@/lib/db";
import type { ExternalUserPrincipal } from "./auth";
import { ExternalAppError } from "./errors";
import {
  BUILT_IN_TOOLS,
  replyFiles,
  replyText,
  type ExternalTurnEvent,
  type ExternalTurnResult,
} from "./events";
import { holdTaskCredentials, type EndUserCredentials } from "./mcp-identity";

/** Streams stay smooth without one event per token. */
const COALESCE_MS = 50;
/** The runtime's own tools arrive through this MCP connection. */
const RUNTIME_MCP_ID = "toolplane-runtime";
/** Finds a settlement whose in-process notification was missed. */
const RECHECK_MS = 5_000;

export type TargetTurnInput = {
  text: string;
  files: ReadonlyArray<{ id: string; name: string; mimeType: string }>;
  /** Repeating it returns the same turn. */
  key: string;
  credentials: EndUserCredentials;
};

export async function startAgentTurn(
  principal: ExternalUserPrincipal,
  conversationId: string,
  input: TargetTurnInput,
) {
  const workspaceId = principal.scope.id;
  const agentId = principal.target.id;
  const actorId = principal.scope.actorUserId;
  const attachments = await stageConversationAttachments({
    workspaceId,
    agentId,
    userId: actorId,
    conversationId,
    attachmentIds: input.files.map((file) => file.id),
  });
  const { row } = await submitAgentEntry({
    kind: "chat",
    sourceId: conversationId,
    externalAppId: principal.appId,
    workspaceId,
    agentId,
    actorId,
    messageId: input.key,
    text: [
      input.text,
      ...attachments.map((file) =>
        attachedFileText(file.name, file.runtimePath),
      ),
    ]
      .filter(Boolean)
      .join("\n"),
    chatTextParts: input.text ? [input.text] : [],
    chatAttachments: attachments,
    beforeWake: (row) => {
      if (!settled(row.state))
        holdTaskCredentials(row.id, input.credentials, row.deadlineAt);
    },
  }).catch((error: unknown) => {
    throw admissionError(error);
  });
  return { turnId: row.id, events: agentTurnEvents(row.id) };
}

function admissionError(error: unknown): unknown {
  // Empty input was refused before, and the key is unique per response.
  if (error instanceof RequestMalformedError)
    return new ExternalAppError("request_too_large", { param: "input" });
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

export async function cancelAgentTurn(taskId: string) {
  const task = await db.a2ATask.findUnique({
    where: { id: taskId },
    select: { id: true, grant: true, state: true },
  });
  if (task && !settled(task.state))
    await requestCancellation(task.grant as unknown as LocalA2AGrant, task.id);
}

/** Null while the task still runs. */
export async function readAgentTurn(
  taskId: string,
): Promise<ExternalTurnResult | null> {
  const row = await db.a2ATask.findUnique({
    where: { id: taskId },
    select: { state: true, snapshot: true },
  });
  if (!row || !settled(row.state)) return null;
  const parts = await persistSettledChatReply(taskId);
  const usage = parseRuntimeUsage(
    parts?.find((part) => part.type === RUNTIME_USAGE_PART)?.data,
  );
  const result = {
    text: replyText(parts),
    files: replyFiles(parts).map((file) => file.id),
    ...(usage
      ? {
          usage: {
            input:
              usage.inputTokens +
              usage.cacheReadTokens +
              usage.cacheWriteTokens,
            output: usage.outputTokens,
            cached: usage.cacheReadTokens,
            cacheWrite: usage.cacheWriteTokens,
          },
        }
      : {}),
  };
  // A question to the user is a finished reply; the next message answers it.
  if (
    row.state === TaskState.TASK_STATE_COMPLETED ||
    row.state === TaskState.TASK_STATE_INPUT_REQUIRED
  )
    return { status: "completed", ...result };
  if (row.state === TaskState.TASK_STATE_CANCELED)
    return { status: "cancelled", ...result };
  const failure = taskRuntimeFailure(Task.fromJSON(row.snapshot)) ?? {
    code: "PI_EXECUTION_FAILED",
  };
  return {
    status: "failed",
    ...result,
    error: { code: failure.code, message: runtimeFailureText(failure) },
  };
}

export async function* agentTurnEvents(
  taskId: string,
): AsyncGenerator<ExternalTurnEvent> {
  let wake = Promise.withResolvers<void>();
  let settling = true;
  const unsubscribe = subscribeTaskOutput((id, reason) => {
    if (id !== taskId) return;
    if (reason === "persist") settling = true;
    wake.resolve();
  });
  let recheckAt = 0;
  try {
    while (true) {
      wake = Promise.withResolvers<void>();
      const output = taskOutput(taskId);
      if (output) {
        for (const activity of output.activities) {
          if (activity.type !== "tool" || activity.source) continue;
          const { deploymentId, originalToolName, toolName = "" } = activity;
          // The sandbox names an MCP tool just after it reports the call.
          if (
            deploymentId &&
            !originalToolName &&
            activity.status === "running"
          )
            continue;
          // Text and calls are recorded apart; this is what preceded the call.
          yield {
            type: "text",
            text: output.text.slice(0, activity.textOffset ?? 0),
          };
          yield {
            type: "tool",
            call: {
              id: activity.toolCallId ?? activity.id,
              name: originalToolName ?? displayToolName(toolName),
              server:
                deploymentId && deploymentId !== RUNTIME_MCP_ID
                  ? deploymentId
                  : BUILT_IN_TOOLS,
              status:
                activity.status === "cancelled" ? "failed" : activity.status,
            },
          };
        }
        yield { type: "text", text: output.text };
      }
      if (settling || Date.now() >= recheckAt) {
        settling = false;
        recheckAt = Date.now() + RECHECK_MS;
        const result = await readAgentTurn(taskId);
        if (result) {
          yield { type: "completed", result };
          return;
        }
      }
      await wokenWithin(wake.promise, RECHECK_MS);
      await wokenWithin(undefined, COALESCE_MS);
    }
  } finally {
    unsubscribe();
  }
}

async function wokenWithin(wake: Promise<void> | undefined, ms: number) {
  const timeout = Promise.withResolvers<void>();
  const timer = setTimeout(timeout.resolve, ms);
  await Promise.race([timeout.promise, ...(wake ? [wake] : [])]);
  clearTimeout(timer);
}
