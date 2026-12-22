import "server-only";
import type { UIMessageChunk } from "ai";
import { toolKey } from "@/lib/agents/tools";
import {
  cancelChatRun,
  subscribeChatRun,
  type ChatRunOutput,
} from "@/lib/chat/run-control";
import { chatRunFailureCode, chatRunFailures } from "@/lib/chat/run-failures";
import { ChatServiceError } from "@/lib/chat/shared";
import { runChatTurn } from "@/lib/chat/turn";
import { db } from "@/lib/db";
import type { ExternalUserPrincipal } from "./auth";
import { ExternalAppError } from "./errors";
import {
  createTurnProjection,
  replyText,
  type ExternalTurnEvent,
} from "./events";
import type { EndUserTokens } from "./mcp-identity";

export async function startAssistantTurn(
  principal: ExternalUserPrincipal,
  threadId: string,
  input: { text: string; idempotencyKey: string; tokens: EndUserTokens },
) {
  let output: ChatRunOutput | null;
  try {
    output = await runChatTurn(
      principal.scope,
      threadId,
      {
        messages: [
          {
            id: input.idempotencyKey,
            role: "user",
            parts: [{ type: "text", text: input.text }],
          },
        ],
        trigger: "submit-message",
        idempotencyKey: input.idempotencyKey,
        webSearchEnabled: false,
      },
      { appId: principal.appId, tokens: input.tokens },
    );
  } catch (error) {
    if (!(error instanceof ChatServiceError)) throw error;
    if (error.message.startsWith("Idempotency key"))
      throw new ExternalAppError("idempotency_conflict");
    if (error.status === 404)
      throw new ExternalAppError("conversation_not_found");
    throw new ExternalAppError("target_unavailable");
  }
  if (!output) throw new ExternalAppError("turn_not_found");
  return {
    turnId: output.turnId,
    events: assistantTurnEvents(threadId, output),
  };
}

export async function resumeAssistantTurn(
  principal: ExternalUserPrincipal,
  threadId: string,
  turnId: string,
) {
  const output = await subscribeChatRun(threadId, null, {
    workspace: principal.scope,
    runId: turnId,
  });
  if (!output) throw new ExternalAppError("turn_not_found");
  return assistantTurnEvents(threadId, output);
}

export function cancelAssistantTurn(
  principal: ExternalUserPrincipal,
  threadId: string,
  turnId: string,
) {
  return cancelChatRun(principal.scope, threadId, turnId);
}

/** Original MCP tool names; the model sees hashed ones. */
async function toolNames(threadId: string): Promise<Map<string, string>> {
  const grants = await db.chatAssistantMcpGrant.findMany({
    where: { assistant: { threads: { some: { id: threadId } } } },
    select: { deploymentId: true, allowedToolNames: true },
  });
  return new Map(
    grants.flatMap((grant) =>
      grant.allowedToolNames.map((name) => [
        toolKey(grant.deploymentId, name),
        name,
      ]),
    ),
  );
}

async function* assistantTurnEvents(
  threadId: string,
  output: ChatRunOutput,
): AsyncGenerator<ExternalTurnEvent> {
  const names = await toolNames(threadId);
  const projection = createTurnProjection();
  const blocks = new Map<string, string>();
  const calls = new Map<string, string>();
  const reader = output.stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      yield* project(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const turn = await db.chatTurn.findUnique({
    where: { id: output.turnId },
    select: {
      status: true,
      error: true,
      messages: { where: { role: "assistant" }, select: { parts: true } },
    },
  });
  // Still pending means the observer lost access, not that the turn ended.
  if (!turn || turn.status === "pending") return;
  const code = chatRunFailureCode(new Error(turn.error ?? ""));
  yield {
    type: "completed",
    status:
      turn.status === "completed"
        ? "completed"
        : turn.status === "cancelled"
          ? "cancelled"
          : "failed",
    text: replyText(turn.messages[0]?.parts),
    ...(turn.status === "failed"
      ? { error: { code, message: chatRunFailures.text(code) } }
      : {}),
  };

  function* project(chunk: UIMessageChunk): Generator<ExternalTurnEvent> {
    if (chunk.type === "text-delta") {
      blocks.set(chunk.id, (blocks.get(chunk.id) ?? "") + chunk.delta);
      yield* projection.text([...blocks.values()].filter(Boolean).join("\n\n"));
    } else if (chunk.type === "tool-input-available") {
      const name = names.get(chunk.toolName) ?? chunk.toolName;
      calls.set(chunk.toolCallId, name);
      yield* projection.tool(chunk.toolCallId, name, "running");
    } else if (
      chunk.type === "tool-output-available" ||
      chunk.type === "tool-output-error"
    ) {
      yield* projection.tool(
        chunk.toolCallId,
        calls.get(chunk.toolCallId) ?? "",
        chunk.type === "tool-output-available" ? "completed" : "failed",
      );
    }
  }
}
