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
import type { TargetTurnInput } from "./agent-target";
import type { ExternalUserPrincipal } from "./auth";
import { ExternalAppError } from "./errors";
import {
  BUILT_IN_TOOLS,
  replyFiles,
  replyText,
  type ExternalToolCall,
  type ExternalTurnEvent,
  type ExternalTurnResult,
} from "./events";

export async function startAssistantTurn(
  principal: ExternalUserPrincipal,
  threadId: string,
  input: TargetTurnInput,
) {
  let output: ChatRunOutput | null;
  try {
    output = await runChatTurn(
      principal.scope,
      threadId,
      {
        messages: [
          {
            id: input.key,
            role: "user",
            parts: [
              ...(input.text
                ? [{ type: "text" as const, text: input.text }]
                : []),
              ...input.files.map((file) => ({
                type: "file" as const,
                url: `/api/v1/attachments/${file.id}`,
                mediaType: file.mimeType,
                filename: file.name,
              })),
            ],
          },
        ],
        trigger: "submit-message",
        idempotencyKey: input.key,
        webSearchEnabled: false,
      },
      { appId: principal.appId, credentials: input.credentials },
    );
  } catch (error) {
    if (!(error instanceof ChatServiceError)) throw error;
    if (error.status === 404)
      throw new ExternalAppError("conversation_not_found");
    throw new ExternalAppError("target_unavailable");
  }
  if (!output) throw new ExternalAppError("target_unavailable");
  return {
    turnId: output.turnId,
    events: chatEvents(threadId, output),
  };
}

export async function* assistantTurnEvents(
  principal: ExternalUserPrincipal,
  threadId: string,
  turnId: string,
): AsyncGenerator<ExternalTurnEvent> {
  const output = await subscribeChatRun(threadId, null, {
    workspace: principal.scope,
    runId: turnId,
  });
  if (output) yield* chatEvents(threadId, output);
}

export async function cancelAssistantTurn(
  principal: ExternalUserPrincipal,
  threadId: string,
  turnId: string,
) {
  await cancelChatRun(principal.scope, threadId, turnId);
}

/** Null while the turn still runs. */
export async function readAssistantTurn(
  turnId: string,
): Promise<ExternalTurnResult | null> {
  const turn = await db.chatTurn.findUnique({
    where: { id: turnId },
    select: {
      status: true,
      error: true,
      messages: { where: { role: "assistant" }, select: { parts: true } },
    },
  });
  if (!turn || turn.status === "pending") return null;
  const parts = turn.messages[0]?.parts;
  const result = {
    text: replyText(parts),
    files: replyFiles(parts).map((file) => file.id),
  };
  if (turn.status === "completed" || turn.status === "cancelled")
    return { status: turn.status, ...result };
  const code = chatRunFailureCode(new Error(turn.error ?? ""));
  return {
    status: "failed",
    ...result,
    error: { code, message: chatRunFailures.text(code) },
  };
}

/** Original MCP tools; the model sees hashed names. */
async function originalTools(threadId: string) {
  const grants = await db.chatAssistantMcpGrant.findMany({
    where: { assistant: { threads: { some: { id: threadId } } } },
    select: { deploymentId: true, allowedToolNames: true },
  });
  return new Map(
    grants.flatMap(({ deploymentId, allowedToolNames }) =>
      allowedToolNames.map((name) => [
        toolKey(deploymentId, name),
        { name, server: deploymentId },
      ]),
    ),
  );
}

async function* chatEvents(
  threadId: string,
  output: ChatRunOutput,
): AsyncGenerator<ExternalTurnEvent> {
  const originals = await originalTools(threadId);
  const blocks = new Map<string, string>();
  const calls = new Map<string, ExternalToolCall>();
  const reader = output.stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const event = project(value);
      if (event) yield event;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  // Still running means the observer lost access, not that the turn ended.
  const result = await readAssistantTurn(output.turnId);
  if (result) yield { type: "completed", result };

  function project(chunk: UIMessageChunk): ExternalTurnEvent | null {
    if (chunk.type === "text-delta") {
      blocks.set(chunk.id, (blocks.get(chunk.id) ?? "") + chunk.delta);
      return {
        type: "text",
        text: [...blocks.values()].filter(Boolean).join("\n\n"),
      };
    }
    if (chunk.type === "tool-input-available") {
      const call: ExternalToolCall = {
        id: chunk.toolCallId,
        ...(originals.get(chunk.toolName) ?? {
          name: chunk.toolName,
          server: BUILT_IN_TOOLS,
        }),
        status: "running",
      };
      calls.set(call.id, call);
      return { type: "tool", call };
    }
    if (
      chunk.type !== "tool-output-available" &&
      chunk.type !== "tool-output-error"
    )
      return null;
    const call = calls.get(chunk.toolCallId);
    return (
      (call && {
        type: "tool",
        call: {
          ...call,
          status:
            chunk.type === "tool-output-available" ? "completed" : "failed",
        },
      }) ??
      null
    );
  }
}
