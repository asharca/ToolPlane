import { defineFailures, type FailureCodeOf } from "@/lib/errors/registry";

const externalAppFailures = defineFailures({
  invalid_api_key: "The app key is invalid, revoked, or was sent by a browser.",
  app_disabled: "This external app is disabled or can no longer run.",
  widget_not_found: "This widget is unavailable.",
  origin_not_allowed: "This request origin is not allowed.",
  end_user_required:
    "Send the end user's stable ID in the X-ToolPlane-End-User header.",
  invalid_request: "The request is invalid.",
  unsupported_parameter:
    "This parameter is not supported. The Assistant or Agent sets its own prompt, tools and sampling.",
  request_too_large: "The request is too large.",
  model_not_found:
    "The only model is `default`; the app key selects who answers.",
  conversation_not_found: "The conversation was not found.",
  response_not_found: "The response was not found.",
  previous_response_not_latest:
    "Only the latest response of a conversation can be continued.",
  file_not_found: "The file was not found.",
  file_in_use: "This file belongs to a conversation. Delete the conversation.",
  unsupported_file_type:
    "The Assistant reads images, PDF, Word and UTF-8 text files, and Excel and PowerPoint files if a document service is set up.",
  storage_quota_exceeded: "The workspace's storage quota is used up.",
  storage_unavailable: "File storage is unavailable.",
  conversation_busy:
    "The conversation still has a running response, or a tool call whose outcome is unknown.",
  idempotency_conflict:
    "The idempotency key was already used with a different request.",
  mcp_server_not_found:
    "Each entry in `tools` must match an MCP connection of this app by `server_label` (its connection ID) or by a unique bound `server_url`.",
  mcp_server_ambiguous:
    "Multiple MCP connections share that `server_url`. Set `server_label` to the specific connection ID shown in the console.",
  mcp_token_required:
    "Some MCP connections act as the end user and need credentials for them in `tools`.",
  target_unavailable:
    "The Assistant or Agent cannot run now. Check its model, tools and published version.",
  budget_exceeded: "The Agent's monthly budget is used up.",
  rate_limited: "The app's request limit was reached.",
  concurrency_limited: "The app has too many running responses.",
  runtime_not_ready: "The service is starting or recovering.",
  internal_error: "The request failed.",
});
export type ExternalAppErrorCode = FailureCodeOf<typeof externalAppFailures>;

const STATUS: Record<ExternalAppErrorCode, number> = {
  invalid_api_key: 401,
  app_disabled: 403,
  widget_not_found: 404,
  origin_not_allowed: 403,
  end_user_required: 400,
  invalid_request: 400,
  unsupported_parameter: 400,
  request_too_large: 413,
  model_not_found: 404,
  conversation_not_found: 404,
  response_not_found: 404,
  previous_response_not_latest: 400,
  file_not_found: 404,
  file_in_use: 400,
  unsupported_file_type: 400,
  storage_quota_exceeded: 413,
  storage_unavailable: 502,
  conversation_busy: 409,
  idempotency_conflict: 422,
  mcp_server_not_found: 400,
  mcp_server_ambiguous: 400,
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
    /** Fixed identifiers only: a parameter name, or connections that need credentials. */
    readonly details: {
      param?: string;
      mcp?: Array<{ id: string; name: string }>;
    } = {},
    readonly retryAfter?: number,
  ) {
    super(externalAppFailures.text(code));
    this.name = "ExternalAppError";
    this.status = STATUS[code];
  }
}

function errorType(status: number): string {
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 429) return "rate_limit_error";
  return status >= 500 ? "server_error" : "invalid_request_error";
}

export function externalAppErrorResponse(error: ExternalAppError): Response {
  return Response.json(
    {
      error: {
        message: error.message,
        type: errorType(error.status),
        param: null,
        code: error.code,
        ...error.details,
      },
    },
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
