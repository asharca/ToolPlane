import { withRequestLogging } from "@/lib/observability/http";
import { logSystemEvent } from "@/lib/observability/system";
import { resolveRequestPrincipal } from "@/lib/auth/request-user";
import {
  enforceScopedPrincipal,
  extractBearerSecret,
  logScopedTokenDenied,
  ScopedTokenError,
  scopedTokenErrorResponse,
} from "@/lib/auth/scoped-token";
import { AgentExecutionBusyError } from "@/lib/agents/agent-execution-gate";
import { SandboxExecutionBusyError } from "@/lib/agents/sandbox-execution-gate";
import { ConversationSandboxBusyError } from "@/lib/agents/conversation-sandbox";
import { SandboxActiveAccessError } from "@/lib/sandboxes/lifecycle";
import {
  deleteWorkSession,
  getWorkSessionForUser,
  WorkSessionDeleteError,
  workSessionWorkingDirectory,
} from "@/lib/work/sessions";
import { normalizeReasoningEffort } from "@/lib/agents/constants";
import {
  conversationSandboxView,
  getConversationWorkspaceSandbox,
} from "@/lib/agents/conversation-workspace";
import { isWorkSessionTitlePending } from "@/lib/work/coordinator";

type Params = { params: Promise<{ workSessionId: string }> };

export const GET = withRequestLogging(
  "/api/v1/work-sessions/[workSessionId]",
  async function GET(req: Request, { params }: Params) {
    const principal = await resolveRequestPrincipal(req);
    if (!principal || principal.credential === "toolkit-token")
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    const user = principal.user;
    const { workSessionId } = await params;
    const titlePending = isWorkSessionTitlePending(workSessionId);
    const work = await getWorkSessionForUser(user.id, workSessionId);
    if (!work) return Response.json({ error: "Not found" }, { status: 404 });
    const denied = await enforceScopedPrincipal(req, principal, {
      workspaceId: work.workspaceId,
      agentId: work.agentId,
      route: "/api/v1/work-sessions/[workSessionId]",
    });
    if (denied) return denied;
    if (
      principal.credential === "scoped-token" &&
      principal.token?.toolMode === "readonly"
    ) {
      await logScopedTokenDenied({
        workspaceId: work.workspaceId,
        agentId: work.agentId,
        actorId: user.id,
        tokenId: principal.token.id,
        route: "/api/v1/work-sessions/[workSessionId]",
        method: req.method,
        errorCode: "TOKEN_TOOL_FORBIDDEN",
        secrets: extractBearerSecret(req),
      });
      return scopedTokenErrorResponse(
        new ScopedTokenError("TOKEN_TOOL_FORBIDDEN", 403),
      );
    }
    const { conversation, sandbox: assignedSandbox, ...view } = work;
    const bound = await getConversationWorkspaceSandbox({
      workspaceId: work.workspaceId,
      agentId: work.agentId,
      conversationId: work.conversationId,
    });
    const sandbox = bound ?? (work.readOnly ? assignedSandbox : null);
    return Response.json({
      ...view,
      sandboxId: sandbox?.id ?? null,
      titlePending,
      reasoningEffort:
        normalizeReasoningEffort(conversation.reasoningEffort) ?? null,
      workingDirectory: workSessionWorkingDirectory(work.runtimeSnapshot),
      messages: conversation.messages,
      sandbox: sandbox
        ? conversationSandboxView(
            sandbox,
            work.readOnly || bound?.readOnly === true,
          )
        : null,
    });
  },
);

export const DELETE = withRequestLogging(
  "/api/v1/work-sessions/[workSessionId]",
  async function DELETE(req: Request, { params }: Params) {
    const principal = await resolveRequestPrincipal(req);
    if (!principal || principal.credential === "toolkit-token")
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    const user = principal.user;
    const { workSessionId } = await params;
    const work = await getWorkSessionForUser(user.id, workSessionId);
    if (!work) return Response.json({ error: "Not found" }, { status: 404 });
    const denied = await enforceScopedPrincipal(req, principal, {
      workspaceId: work.workspaceId,
      agentId: work.agentId,
      route: "/api/v1/work-sessions/[workSessionId]",
    });
    if (denied) return denied;
    if (
      principal.credential === "scoped-token" &&
      principal.token?.toolMode === "readonly"
    ) {
      await logScopedTokenDenied({
        workspaceId: work.workspaceId,
        agentId: work.agentId,
        actorId: user.id,
        tokenId: principal.token.id,
        route: "/api/v1/work-sessions/[workSessionId]",
        method: req.method,
        errorCode: "TOKEN_TOOL_FORBIDDEN",
        secrets: extractBearerSecret(req),
      });
      return scopedTokenErrorResponse(
        new ScopedTokenError("TOKEN_TOOL_FORBIDDEN", 403),
      );
    }
    try {
      return (await deleteWorkSession(work.workspaceId, work.id))
        ? new Response(null, { status: 204 })
        : Response.json({ error: "Not found" }, { status: 404 });
    } catch (error) {
      if (
        error instanceof AgentExecutionBusyError ||
        error instanceof SandboxExecutionBusyError
      ) {
        return Response.json(
          {
            code: "conversation_busy",
            error:
              "This conversation is busy. Wait for the current operation to finish, then try again.",
          },
          { status: 409 },
        );
      }
      if (error instanceof SandboxActiveAccessError) {
        return Response.json(
          { code: "sandbox_access_active", error: error.message },
          { status: 409 },
        );
      }
      if (
        error instanceof WorkSessionDeleteError ||
        error instanceof ConversationSandboxBusyError
      ) {
        return Response.json(
          { code: error.code, error: error.message },
          { status: 409 },
        );
      }
      logSystemEvent("work.delete_failed", {
        domain: "agent",
        workspaceId: work.workspaceId,
        agentId: work.agentId,
        conversationId: work.conversationId,
        attributes: { workSessionId: work.id },
        error,
      });
      return Response.json(
        {
          code: "delete_failed",
          error: "Could not delete the conversation. Please try again.",
        },
        { status: 500 },
      );
    }
  },
);
