import type { UIMessage } from "ai";
import { chatRunFailures } from "./run-failures";

export type ChatMessageMetadata = {
  /** The turn's safe error text; absent when the reply finished normally. */
  failure?: string;
};

export type AssistantUIMessage = UIMessage<
  ChatMessageMetadata | undefined,
  Record<string, unknown>
>;

/** Keeps an interrupted reply distinguishable from a finished one in history. */
export function chatMessageMetadata(
  message: { role: string; status: string },
  turnError: string | null | undefined,
): ChatMessageMetadata | undefined {
  if (message.role !== "assistant") return undefined;
  if (message.status === "cancelled")
    return { failure: chatRunFailures.text("CHAT_RUN_CANCELLED") };
  if (message.status === "failed")
    return { failure: turnError ?? chatRunFailures.text("CHAT_RUN_FAILED") };
  return undefined;
}
