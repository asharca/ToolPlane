import "server-only";
import type { AgentRuntimeTokenPayload } from "@/lib/agents/runtime-access";
import { assertLocalRuntimeToken } from "@/lib/a2a/local-runtime";
import {
  CONTROL_DOMAINS,
  WORKSPACE_CONTROL_TOOL_NAME,
  WorkspaceControlToolInputSchema,
  type WorkspaceControlToolInput,
} from "./tool-schema";
import { ControlError, resolveInternalAgentControlCaller } from "./types";
import { executeControlOperation, listControlCatalog } from "./registry";

export {
  WORKSPACE_CONTROL_TOOL_NAME,
  WorkspaceControlToolInputSchema,
  type WorkspaceControlToolInput,
};

/**
 * Platform handler for the `workspace_control` optional built-in tool.
 * Runs exclusively inside the host control plane using the verified runtime grant;
 * the Agent container never receives any user-level ToolPlane token or DB access.
 */
export async function executeWorkspaceControlTool(
  token: AgentRuntimeTokenPayload,
  raw: unknown,
  _signal: AbortSignal,
): Promise<unknown> {
  const parsed = WorkspaceControlToolInputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ControlError(
      "invalid_arguments",
      parsed.error.issues
        .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
        .join("; "),
      400,
    );
  }

  const { row, grant } = await assertLocalRuntimeToken(token);
  const caller = await resolveInternalAgentControlCaller({
    workspaceId: grant.workspaceId,
    agentId: grant.agentId,
    taskId: row.id,
    conversationId:
      token.conversationId ?? grant.entryPolicy?.conversationId ?? null,
  });
  if (!caller) {
    throw new ControlError("not_found", "Workspace is unavailable.", 404);
  }

  if (parsed.data.mode === "catalog") {
    const actions = listControlCatalog({
      domain: parsed.data.domain,
      callerKind: "agent-runtime",
    });
    return {
      workspaceSlug: caller.workspaceSlug,
      domains: CONTROL_DOMAINS,
      count: actions.length,
      actions,
    };
  }

  if (!parsed.data.action) {
    throw new ControlError(
      "invalid_arguments",
      "mode='execute' requires an action name. Call mode='catalog' first to list available actions.",
      400,
    );
  }

  return executeControlOperation(
    caller,
    parsed.data.action,
    parsed.data.input ?? {},
  );
}
