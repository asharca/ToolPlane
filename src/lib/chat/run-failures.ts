import { defineFailures } from "@/lib/errors/registry";

/** Assistant turn failures that reach users; the persisted turn error is the safe text. */
export const chatRunFailures = defineFailures({
  CHAT_RUN_OUTCOME_UNKNOWN:
    "Chat execution interrupted; remote effect outcome unknown. Do not replay.",
  CHAT_RUN_CANCELLED: "Chat turn cancelled.",
  CHAT_RUN_TIMED_OUT: "Chat turn timed out.",
  CHAT_RUN_MCP_UNAVAILABLE:
    "An MCP connection used by this Assistant is unavailable.",
  CHAT_RUN_FAILED: "Chat turn failed.",
});

/** The stream carries only an error's text, so classification compares safe text. */
export function isChatMcpUnavailable(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message === chatRunFailures.text("CHAT_RUN_MCP_UNAVAILABLE")
  );
}
