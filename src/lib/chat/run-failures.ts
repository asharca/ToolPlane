import { defineFailures, type FailureCodeOf } from "@/lib/errors/registry";

/** Assistant turn failures that reach users; the persisted turn error is the safe text. */
export const chatRunFailures = defineFailures({
  CHAT_RUN_OUTCOME_UNKNOWN:
    "A tool may have made changes. Check the external service before continuing. Do not repeat the operation.",
  CHAT_RUN_LEASE_EXPIRED:
    "Chat was interrupted. Review the saved reply and tool results before continuing.",
  CHAT_RUN_CANCELLED: "Chat turn cancelled.",
  CHAT_RUN_TIMED_OUT: "Chat turn timed out.",
  CHAT_RUN_MCP_UNAVAILABLE:
    "An MCP connection used by this Assistant is unavailable.",
  CHAT_RUN_MODEL_NOT_FOUND:
    "The model service could not find this model or endpoint (HTTP 404). Check the provider's base URL and model name.",
  CHAT_RUN_MODEL_AUTH_REJECTED:
    "The model service rejected the request: the API key is invalid or cannot use this model. Check the provider's credentials.",
  CHAT_RUN_MODEL_RATE_LIMITED:
    "The model service is rate limiting or out of quota (HTTP 429). Try again later or check the provider's quota.",
  CHAT_RUN_MODEL_UNAVAILABLE:
    "The model service is temporarily unavailable; the failure is on the provider's side. Try again later or switch to another model.",
  CHAT_RUN_MODEL_REJECTED:
    "The model service rejected the request. Check the model parameters or switch to another model.",
  CHAT_RUN_MODEL_UNREACHABLE:
    "The model service could not be reached. Check the provider's base URL and network access.",
  CHAT_RUN_MODEL_TIMEOUT:
    "The model request timed out. Send it again later or switch models.",
  CHAT_RUN_MODEL_FAILED:
    "The model service returned an error. Check the provider's status or switch to another model.",
  CHAT_RUN_FAILED: "Chat turn failed.",
});

export type ChatRunFailureCode = FailureCodeOf<typeof chatRunFailures>;

const CODE_BY_TEXT = new Map(
  chatRunFailures.codes.map((code) => [chatRunFailures.text(code), code]),
);

/** The stream carries only an error's text, so classification compares safe text. */
export function chatRunFailureCode(error: unknown): ChatRunFailureCode {
  if (!(error instanceof Error)) return "CHAT_RUN_FAILED";
  if (error.name === "TimeoutError") return "CHAT_RUN_TIMED_OUT";
  return CODE_BY_TEXT.get(error.message) ?? "CHAT_RUN_FAILED";
}
