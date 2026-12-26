import type { RuntimeFailure } from "@/lib/agents/runtime-failure";
import type { WorkFailureCode } from "@/lib/work/failures";

export type AllFailureCode = RuntimeFailure["code"] | WorkFailureCode;
export type FailureClassification = "report" | "ignore";

export const FAILURE_CLASSIFICATION: Record<
  AllFailureCode,
  FailureClassification
> = {
  // MCP failures
  MCP_IMMUTABLE_IMAGE_REQUIRED: "report",
  MCP_CONNECTION_NOT_AUTHORIZED: "report",
  MCP_CONNECTION_NOT_FOUND: "report",
  MCP_CONNECTION_RESTART_REQUIRED: "report",
  MCP_CONNECTION_UNAVAILABLE: "report",
  MCP_CREDENTIAL_INVALID: "ignore",
  MCP_CREDENTIAL_MIGRATION_REQUIRED: "ignore",
  MCP_CREDENTIAL_REQUIRED: "ignore",
  MCP_REAUTH_REQUIRED: "ignore",
  MCP_CREDENTIAL_SCOPE_INVALID: "ignore",
  MCP_DEFINITION_CHANGED: "ignore",
  MCP_GRANT_REVOKED: "ignore",
  MCP_LISTING_UNAVAILABLE: "report",
  MCP_METHOD_FORBIDDEN: "ignore",
  MCP_PREPARATION_REQUIRED: "report",
  MCP_RESOURCE_UNAVAILABLE: "report",
  MCP_RESULT_REDACTION_REQUIRED: "report",
  MCP_REVISION_FORBIDDEN: "ignore",
  MCP_RUNTIME_FILES_CHANGED: "ignore",
  MCP_AGENT_SANDBOX_UNSUPPORTED: "ignore",
  MCP_SANDBOX_UNAVAILABLE: "report",
  MCP_SESSION_FORBIDDEN: "ignore",
  MCP_SESSION_RECIPE_UNSUPPORTED: "report",
  MCP_SESSION_REQUIRED: "report",
  MCP_SESSION_STOP_FAILED: "report",
  MCP_SOURCE_IDENTITY_CHANGED: "ignore",
  MCP_SOURCE_UNAVAILABLE: "report",
  MCP_TOOLS_NOT_EXPOSED: "report",
  MCP_TOOL_EXECUTION_UNKNOWN: "report",
  MCP_TOOL_FORBIDDEN: "ignore",
  MCP_TOOL_SELECTION_CHANGED: "ignore",
  MCP_TOOL_UNAVAILABLE: "report",
  MCP_UNREACHABLE: "report",

  // Pi / Runtime failures
  PI_CAPABILITY_CONFLICT: "report",
  PI_CAPABILITY_PREFLIGHT_FAILED: "report",
  PI_CAPABILITY_PREFLIGHT_TIMEOUT: "report",
  PI_EXECUTION_FAILED: "report",
  PI_EXTENSION_LOAD_FAILED: "report",
  PI_EXTENSION_RESOURCE_DENIED: "ignore",
  PI_LSP_ARTIFACT_INVALID: "report",
  PI_LSP_ARTIFACT_UNAVAILABLE: "report",
  PI_MCP_TOOLS_UNAVAILABLE: "report",
  PI_RUNTIME_TOOLS_UNAVAILABLE: "report",
  PI_SANDBOX_TOOLS_UNAVAILABLE: "report",
  PI_OUTPUT_TRUNCATED: "report",
  PI_PACKAGE_CHECKSUM_MISMATCH: "report",
  PI_PACKAGE_ENV_CONFLICT: "ignore",
  PI_PACKAGE_ENV_INCOMPLETE: "ignore",
  PI_PACKAGE_MCP_BINDING_REQUIRED: "report",
  PI_PACKAGE_UNAVAILABLE: "report",
  PI_PROCESS_STOP_UNCONFIRMED: "report",
  PI_PROMPT_SOURCE_REQUIRED: "report",
  PI_PROTOCOL_ERROR: "report",
  PI_RUNTIME_IMAGE_UNAVAILABLE: "report",
  PI_SANDBOX_BUSY: "ignore",
  ACP_ENGINE_INVALID: "report",
  ACP_ENGINE_VERSION_MISMATCH: "ignore",
  ACP_PERMISSION_UNSUPPORTED: "ignore",
  PI_ACP_UNAVAILABLE: "report",
  PI_ACP_AUTH_REQUIRED: "ignore",
  PI_ACP_MODEL_UNAVAILABLE: "ignore",
  PI_ACP_PERMISSION_REQUIRED: "ignore",
  PI_ACP_PROTOCOL_ERROR: "report",
  PI_ACP_MCP_UNAVAILABLE: "report",
  PI_ACP_SESSION_MISSING: "report",
  PI_ACP_TIMEOUT: "report",
  PI_SDK_ABORTED: "ignore",
  PI_SDK_ABORT_FAILED: "report",
  PI_SDK_ARTIFACT_DIGEST_MISMATCH: "report",
  PI_SDK_ARTIFACT_METADATA_MISMATCH: "report",
  PI_SDK_ARTIFACT_PREPARE_FAILED: "report",
  PI_SDK_ARTIFACT_SIZE_MISMATCH: "report",
  PI_SDK_ARTIFACT_TOO_LARGE: "report",
  PI_SDK_ARTIFACT_TRUNCATED: "report",
  PI_SDK_ASYNC_FAILED: "report",
  PI_SDK_BUSY: "ignore",
  PI_SDK_CACHE_DIGEST_MISMATCH: "report",
  PI_SDK_CACHE_METADATA_MISMATCH: "report",
  PI_SDK_CACHE_SCOPE: "report",
  PI_SDK_COMMAND_FAILED: "report",
  PI_SDK_COMMAND_UNKNOWN: "report",
  PI_SDK_CONTEXT_REQUIRED: "report",
  PI_SDK_ENTRY_NOT_FOUND: "report",
  PI_SDK_FAILED: "report",
  PI_SDK_FORK_FAILED: "report",
  PI_SDK_IMAGE_COMMAND_FAILED: "report",
  PI_SDK_IMAGE_PLATFORM_MISMATCH: "report",
  PI_SDK_INSTALL_INCOMPLETE: "report",
  PI_SDK_INSTALL_SCOPE: "report",
  PI_SDK_INSTALL_TIMEOUT: "report",
  PI_SDK_INTEGRITY_MISMATCH: "report",
  PI_SDK_LEGACY_RECOVERY_REQUIRED: "report",
  PI_SDK_MODEL_FAILED: "report",
  PI_SDK_MODEL_REQUIRED: "report",
  PI_SDK_NAVIGATION_CANCELLED: "ignore",
  PI_SDK_PACKAGE_SET_CHANGED: "ignore",
  PI_SDK_PLATFORM_MISMATCH: "report",
  PI_SDK_PREPARE_TIMEOUT: "report",
  PI_SDK_PROTOCOL_ERROR: "report",
  PI_SDK_PROTOCOL_INVALID: "report",
  PI_SDK_QUEUE_FULL: "report",
  PI_SDK_QUEUE_INVALID: "report",
  PI_SDK_QUEUE_NOT_RUNNING: "report",
  PI_SDK_REASONING_INVALID: "report",
  PI_SDK_REQUEST_FAILED: "report",
  PI_SDK_REQUEST_INVALID: "report",
  PI_SDK_RUNTIME_EXITED: "report",
  PI_SDK_RUNTIME_FAILED: "report",
  PI_SDK_SESSION_EXISTS: "report",
  PI_SDK_SESSION_MISSING: "report",
  PI_SDK_SESSION_SCOPE: "ignore",
  PI_SDK_SHUTDOWN_TIMEOUT: "report",
  PI_SDK_TOOLSET_CHANGED: "ignore",
  PI_SDK_UI_FAILED: "report",
  PI_SDK_VERSION_MISMATCH: "report",
  PI_SKILL_PATH_INVALID: "report",
  PI_STORAGE_QUOTA_EXCEEDED: "report",
  PI_STREAM_RULE_DELIVERY_FAILED: "report",
  PI_TARGET_UNAVAILABLE: "report",
  PI_SANDBOX_PREPARATION_FAILED: "report",
  PI_TASK_AUTH_REVOKED: "ignore",
  PI_TASK_STORAGE_UNAVAILABLE: "report",
  PI_TASK_AUTH_TIMEOUT: "ignore",
  PI_TASK_DEPENDENCY_TIMEOUT: "report",
  PI_TASK_FILE_TIMEOUT: "report",
  PI_TASK_GENERATION_TIMEOUT: "report",
  PI_TASK_INPUT_TIMEOUT: "ignore",
  PI_TASK_MODEL_TIMEOUT: "report",
  PI_TASK_PREPARATION_TIMEOUT: "report",
  PI_TASK_QUEUE_TIMEOUT: "report",
  PI_TASK_TIMEOUT: "report",
  PI_TASK_TOOL_TIMEOUT: "report",
  MODEL_OVERRIDE_UNAVAILABLE: "ignore",
  AGENT_BUDGET_EXCEEDED: "ignore",

  // Work failures
  WORK_EXECUTION_FAILED: "report",
  WORK_INTERRUPTED: "report",
  WORK_READ_ONLY: "ignore",
  WORK_SANDBOX_UNAVAILABLE: "report",
  WORK_IDENTITY_UNAVAILABLE: "report",
  WORK_MESSAGE_UNAVAILABLE: "report",
};

export function shouldReportFailureCode(code: string): boolean {
  return (
    Object.hasOwn(FAILURE_CLASSIFICATION, code) &&
    FAILURE_CLASSIFICATION[code as AllFailureCode] === "report"
  );
}

export function shouldReportFailure(
  code: string,
  reason?: string | null,
): boolean {
  if (!shouldReportFailureCode(code)) return false;
  if (
    reason &&
    Object.hasOwn(FAILURE_CLASSIFICATION, reason) &&
    FAILURE_CLASSIFICATION[reason as AllFailureCode] === "ignore"
  ) {
    return false;
  }
  return true;
}
