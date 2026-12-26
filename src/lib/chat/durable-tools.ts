import "server-only";
import { workspaceScopeWhere } from "@/lib/workspace/scope";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { isToolErrorResult, type AgentToolSet } from "@/lib/agents/agent-tool";
import { defineFailures } from "@/lib/errors/registry";
import { logSystemEvent } from "@/lib/observability/system";
import { McpToolNotDispatchedError } from "@/lib/remote-mcp/pinned-connection";
import {
  lockChatRun,
  type ChatRunFence,
  type ChatRunScope,
} from "./run-control";
import { chatExecutionProgressChunk } from "./execution-stage";

const confirmationFailures = defineFailures({
  CHAT_TOOL_NOT_DISPATCHED: "The tool call could not be sent.",
  CHAT_TOOL_OUTCOME_UNKNOWN: "The tool call outcome is unknown. Do not replay.",
});

function json(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value ?? null)) as Prisma.InputJsonValue;
}

type Scope = ChatRunScope & {
  fence: ChatRunFence;
  signal: AbortSignal;
  onUnknownOutcome?: (error: unknown) => void;
};

// Every tool invocation has a durable, single-use execution record. Authorization
// is checked live; neither a reconnect nor a duplicate call may replay an effect.
export function wrapChatTools(tools: AgentToolSet, scope: Scope): AgentToolSet {
  return Object.fromEntries(
    Object.entries(tools).map(([name, tool]) => [
      name,
      {
        ...tool,
        execute: async (args: Record<string, unknown>, ...rest: unknown[]) => {
          scope.signal.throwIfAborted();
          const options = rest[0] as { toolCallId?: string } | undefined;
          const toolCallId = options?.toolCallId;
          if (!toolCallId)
            throw new Error("Durable tools require a stable toolCallId.");
          // Fence, authorization and durable execution claim commit before invocation.
          const confirmation = await db.$transaction(async (tx) => {
            await lockChatRun(tx, scope.turnId, scope.fence);
            scope.signal.throwIfAborted();
            const authorized = await tx.chatTurn.findFirst({
              where: {
                id: scope.turnId,
                threadId: scope.threadId,
                actorUserId: scope.workspace.actorUserId,
                stopRequestedAt: null,
                thread: { workspace: workspaceScopeWhere(scope.workspace) },
              },
            });
            if (!authorized)
              throw new Error("Tool execution authority was revoked.");
            const existing = await tx.chatToolConfirmation.findFirst({
              where: {
                turnId: scope.turnId,
                OR: [{ toolCallId }, { status: "execution_unknown" }],
              },
              select: { id: true },
            });
            if (existing)
              throw new Error(
                "Tool call already recorded; execution must not be replayed.",
              );
            const claim = await tx.chatToolConfirmation.create({
              data: {
                turnId: scope.turnId,
                toolCallId,
                toolName: name,
                input: json(args),
                status: "executing",
                executionStartedAt: new Date(),
              },
            });
            await tx.chatRunEvent.create({
              data: {
                turnId: scope.turnId,
                generation: scope.fence.generation,
                sequence: authorized.lastEventSequence + 1,
                payload: {
                  type: "data-chat-tool",
                  data: {
                    toolCallId,
                    toolName: name,
                    input: json(args),
                    phase: "tool_calling",
                    confirmationId: claim.id,
                  },
                },
              },
            });
            const sequence = authorized.lastEventSequence + 2;
            await tx.chatRunEvent.create({
              data: {
                turnId: scope.turnId,
                generation: scope.fence.generation,
                sequence,
                payload: chatExecutionProgressChunk(
                  scope.turnId,
                  "tool-running",
                  sequence,
                ),
              },
            });
            return claim;
          });
          try {
            if (scope.signal.aborted)
              throw new McpToolNotDispatchedError(scope.signal.reason);
            // Await settlement even after abort: an HTTP cancellation is not evidence
            // that a remote mutation was rolled back.
            const result = await tool.execute(args, ...rest);
            const phase = isToolErrorResult(result) ? "failed" : "succeeded";
            await db.$transaction(async (tx) => {
              const turn = await lockChatRun(tx, scope.turnId, scope.fence);
              await tx.chatToolConfirmation.update({
                where: { id: confirmation.id },
                data: {
                  status: phase,
                  result: result == null ? Prisma.JsonNull : json(result),
                  executionCompletedAt: new Date(),
                },
              });
              await tx.chatRunEvent.create({
                data: {
                  turnId: scope.turnId,
                  generation: scope.fence.generation,
                  sequence: turn.lastEventSequence + 1,
                  payload: {
                    type: "data-chat-tool",
                    data: {
                      toolCallId,
                      toolName: name,
                      phase,
                      result: json(result),
                    },
                  },
                },
              });
            });
            return result;
          } catch (error) {
            // Only the transport can prove it never reached tools/call. Everything
            // else may have committed an external mutation, including cancellation.
            const notDispatched = error instanceof McpToolNotDispatchedError;
            // Stop the model even if the following write also loses its lease.
            if (!notDispatched) scope.onUnknownOutcome?.(error);
            const phase = notDispatched ? "failed" : "execution_unknown";
            const code = notDispatched
              ? "CHAT_TOOL_NOT_DISPATCHED"
              : "CHAT_TOOL_OUTCOME_UNKNOWN";
            logSystemEvent("chat.tool.execution_failed", {
              domain: "agent",
              error,
              errorCode: code,
            });
            await db.$transaction(async (tx) => {
              const turn = await lockChatRun(tx, scope.turnId, scope.fence);
              const updated = await tx.chatToolConfirmation.updateMany({
                where: { id: confirmation.id, status: "executing" },
                data: {
                  status: phase,
                  ...(notDispatched
                    ? { executionCompletedAt: new Date() }
                    : {}),
                  error: confirmationFailures.text(code),
                },
              });
              // A lost commit acknowledgement may hide an already saved result.
              if (!updated.count) return;
              await tx.chatRunEvent.create({
                data: {
                  turnId: scope.turnId,
                  generation: scope.fence.generation,
                  sequence: turn.lastEventSequence + 1,
                  payload: {
                    type: "data-chat-tool",
                    data: {
                      toolCallId,
                      toolName: name,
                      phase,
                    },
                  },
                },
              });
            });
            throw error;
          }
        },
      },
    ]),
  );
}
