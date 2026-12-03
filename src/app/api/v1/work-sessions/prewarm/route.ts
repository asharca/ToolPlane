import { withRequestLogging } from "@/lib/observability/http";
import { logSystemEvent } from "@/lib/observability/system";
import { resolveRequestUser } from "@/lib/auth/request-user";
import { getAgentForRequest } from "@/lib/agents/queries";
import { ensureAgentConversationSandbox } from "@/lib/agents/conversation-sandbox";
import { prewarmWorkConversation } from "@/lib/work/sessions";
import { prewarmNativeSession } from "@/lib/agents/sandbox-runtime/pi-exec";

export const runtime = "nodejs";

/**
 * Starts the session sandbox for the user's next Work session while they type.
 * The returned draft is claimed by `POST /api/v1/work-sessions`; it never runs
 * a turn on its own and is reaped if unused.
 */
export const POST = withRequestLogging(
  "/api/v1/work-sessions/prewarm",
  async function POST(req: Request) {
    const user = await resolveRequestUser(req);
    if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
    let body: { agentId?: unknown };
    try {
      body = await req.json();
    } catch {
      return Response.json({ error: "Bad request" }, { status: 400 });
    }
    if (typeof body.agentId !== "string" || !body.agentId.trim())
      return Response.json({ error: "agentId is required" }, { status: 400 });
    const agent = await getAgentForRequest(body.agentId, user.id);
    if (!agent)
      return Response.json({ error: "Agent not found" }, { status: 404 });
    if (agent.runtimeKind !== "pi-sdk" || agent.retiredAt)
      return Response.json({ conversationId: null });
    const identity = { workspaceId: agent.workspaceId, agentId: agent.id };
    let conversationId: string | null;
    try {
      conversationId = await prewarmWorkConversation({
        ...identity,
        userId: user.id,
      });
    } catch (error) {
      logSystemEvent("work.prewarm_failed", { domain: "agent", error });
      return Response.json({ conversationId: null });
    }
    if (!conversationId) return Response.json({ conversationId: null });
    void ensureAgentConversationSandbox({ ...identity, conversationId })
      .then((sandbox) =>
        prewarmNativeSession({
          agentId: agent.id,
          sandboxId: sandbox.sandboxId,
          workspaceRoot: sandbox.workspaceRoot,
          workingDirectory: sandbox.workingDirectory,
          runtimeSessionId: conversationId,
        }),
      )
      .catch((error) =>
        logSystemEvent("work.prewarm_failed", { domain: "agent", error }),
      );
    return Response.json({ conversationId }, { status: 202 });
  },
);
