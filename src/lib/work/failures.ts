import {
  parseRuntimeFailure,
  runtimeFailureText,
} from "@/lib/agents/runtime-failure";
import { defineFailures, type FailureCodeOf } from "@/lib/errors/registry";

export const workFailures = defineFailures({
  WORK_EXECUTION_FAILED:
    "Work execution failed. Review the transcript, then resume it.",
  WORK_INTERRUPTED:
    "Work was interrupted. Check the transcript and any external changes before resuming. Do not repeat unconfirmed operations.",
  WORK_READ_ONLY: "Historical Work is read-only. Start a new Work session.",
  WORK_SANDBOX_UNAVAILABLE: "Work sandbox is unavailable.",
  WORK_IDENTITY_UNAVAILABLE: "Work execution identity is unavailable.",
  WORK_MESSAGE_UNAVAILABLE: "Work user message is unavailable.",
  AGENT_BUDGET_EXCEEDED: "The agent has reached its budget limit.",
  MODEL_OVERRIDE_UNAVAILABLE: "The selected model is unavailable.",
  PI_SDK_MODEL_FAILED:
    "The model request failed. Check the provider and try again.",
  PI_MCP_TOOLS_UNAVAILABLE:
    "A required MCP server is unavailable. Check the Agent's MCP settings.",
  PI_RUNTIME_TOOLS_UNAVAILABLE:
    "The sandbox could not get ToolPlane's built-in tools. Try again later, or ask an administrator to check the sandbox network.",
  PI_SANDBOX_TOOLS_UNAVAILABLE:
    "An attached external sandbox or computer is unavailable. Check that it is running and retry.",
  PI_SDK_PACKAGE_SET_CHANGED:
    "Enabled packages changed. Start a new Work to use them.",
  PI_PACKAGE_UNAVAILABLE:
    "A pinned plugin package is unavailable. Check plugin status before retrying.",
  PI_SANDBOX_PREPARATION_FAILED:
    "The authorized sandbox could not be prepared. Check its deployment and retry.",
  PI_SANDBOX_BUSY:
    "The Agent sandbox is busy with another operation. Retry in a moment.",
  PI_TASK_STORAGE_UNAVAILABLE:
    "Task preparation could not complete its database operation. Retry in a moment.",
  PI_STORAGE_QUOTA_EXCEEDED: "The task exceeded the configured storage budget.",
  PI_TARGET_UNAVAILABLE: "The target Agent or sandbox is unavailable.",
  PI_TASK_AUTH_REVOKED:
    "The Agent or session is no longer authorized for this task.",
  PI_TASK_TIMEOUT:
    "The task reached its total time limit. Review the transcript before retrying.",
  PI_TASK_PREPARATION_TIMEOUT:
    "The task reached its time limit during sandbox or resource preparation.",
  PI_TASK_QUEUE_TIMEOUT:
    "The task reached its time limit while waiting in the queue.",
  PI_TASK_MODEL_TIMEOUT:
    "The task reached its total time limit while waiting for a model response.",
  PI_TASK_GENERATION_TIMEOUT:
    "The task reached its total time limit while generating a response.",
  PI_TASK_TOOL_TIMEOUT:
    "The task reached its total time limit while running a tool.",
});

export type WorkFailureCode = FailureCodeOf<typeof workFailures>;
export type WorkFailureValue =
  | WorkFailureCode
  | `${WorkFailureCode}: ${string}`;

export function parseWorkFailure(
  stored: string | null | undefined,
): { code: WorkFailureCode; reason?: string } | null {
  if (!stored) return null;
  if (workFailures.is(stored)) return { code: stored };
  const parsed = parseRuntimeFailure(stored);
  if (
    parsed?.reason &&
    workFailures.is(parsed.code) &&
    runtimeFailureText(parsed) === stored
  ) {
    return { code: parsed.code, reason: parsed.reason };
  }
  return null;
}

export function formatWorkFailure(failure: {
  code: WorkFailureCode;
  reason?: string;
}): WorkFailureValue {
  if (failure.reason) {
    const parsed = parseRuntimeFailure(`${failure.code}: ${failure.reason}`);
    if (parsed?.reason && workFailures.is(parsed.code)) {
      return runtimeFailureText(parsed) as WorkFailureValue;
    }
  }
  return failure.code;
}

export function workFailureText(stored: string | null) {
  if (stored === null) return null;
  const parsed = parseWorkFailure(stored);
  if (!parsed) return workFailures.text("WORK_EXECUTION_FAILED");
  if (parsed.reason) return formatWorkFailure(parsed);
  return workFailures.text(parsed.code);
}
