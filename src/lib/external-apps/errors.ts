import { defineFailures, type FailureCodeOf } from "@/lib/errors/registry";

const externalAppFailures = defineFailures({
  invalid_api_key: "The app key is invalid, revoked, or was sent by a browser.",
  app_disabled: "This external app is disabled or can no longer run.",
  end_user_required:
    "Send the end user's stable ID in the X-ToolPlane-End-User header.",
  invalid_request: "The request is invalid.",
  request_too_large: "The request body is too large.",
  conversation_not_found: "The conversation was not found.",
  turn_not_found: "The turn was not found.",
  conversation_busy:
    "The conversation still has a running turn, or a tool call whose outcome is unknown.",
  idempotency_conflict:
    "The idempotency key was already used with a different message.",
  mcp_token_required:
    "Some MCP connections act as the end user and need a token for them.",
  target_unavailable:
    "The Assistant or Agent cannot run now. Check its model, tools and published version.",
  budget_exceeded: "The Agent's monthly budget is used up.",
  rate_limited: "The app's request limit was reached.",
  concurrency_limited: "The app has too many running turns.",
  runtime_not_ready: "The service is starting or recovering.",
  internal_error: "The request failed.",
});
export type ExternalAppErrorCode = FailureCodeOf<typeof externalAppFailures>;

const STATUS: Record<ExternalAppErrorCode, number> = {
  invalid_api_key: 401,
  app_disabled: 403,
  end_user_required: 400,
  invalid_request: 400,
  request_too_large: 413,
  conversation_not_found: 404,
  turn_not_found: 404,
  conversation_busy: 409,
  idempotency_conflict: 409,
  mcp_token_required: 400,
  target_unavailable: 409,
  budget_exceeded: 402,
  rate_limited: 429,
  concurrency_limited: 429,
  runtime_not_ready: 503,
  internal_error: 500,
};

export class ExternalAppError extends Error {
  readonly status: number;
  constructor(
    readonly code: ExternalAppErrorCode,
    /** Fixed identifiers only, such as the MCP connections that need a token. */
    readonly details: Record<string, unknown> = {},
    readonly retryAfter?: number,
  ) {
    super(externalAppFailures.text(code));
    this.name = "ExternalAppError";
    this.status = STATUS[code];
  }
}

export function externalAppErrorResponse(error: ExternalAppError): Response {
  return Response.json(
    { error: { code: error.code, message: error.message, ...error.details } },
    {
      status: error.status,
      headers: {
        "cache-control": "private, no-store",
        ...(error.retryAfter
          ? { "retry-after": String(error.retryAfter) }
          : {}),
      },
    },
  );
}
