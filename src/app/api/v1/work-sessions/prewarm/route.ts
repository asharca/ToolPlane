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
import { getAgentForRequest } from "@/lib/agents/queries";
import { ensureAgentConversationSandbox } from "@/lib/agents/conversation-sandbox";
import {
  conversationSandboxView,
  getConversationWorkspaceSandbox,
} from "@/lib/agents/conversation-workspace";
import {
  findClaimablePrewarmedConversation,
  prewarmWorkConversation,
} from "@/lib/work/sessions";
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
    const principal = await resolveRequestPrincipal(req);
    if (!principal || principal.credential === "toolkit-token")
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    const user = principal.user;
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
    const denied = await enforceScopedPrincipal(req, principal, {
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      route: "/api/v1/work-sessions/prewarm",
    });
    if (denied) return denied;
    if (
      principal.credential === "scoped-token" &&
      principal.token?.toolMode === "readonly"
    ) {
      await logScopedTokenDenied({
        workspaceId: agent.workspaceId,
        agentId: agent.id,
        actorId: user.id,
        tokenId: principal.token.id,
        route: "/api/v1/work-sessions/prewarm",
        method: req.method,
        errorCode: "TOKEN_READONLY_FORBIDDEN",
        secrets: extractBearerSecret(req),
      });
      return scopedTokenErrorResponse(
        new ScopedTokenError("TOKEN_READONLY_FORBIDDEN", 403),
      );
    }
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

/** The draft's sandbox, so the new-session composer can show its browser. */
export const GET = withRequestLogging(
  "/api/v1/work-sessions/prewarm",
  async function GET(req: Request) {
    const principal = await resolveRequestPrincipal(req);
    if (!principal || principal.credential === "toolkit-token")
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    const user = principal.user;
    const query = new URL(req.url).searchParams;
    const agentId = query.get("agentId");
    const conversationId = query.get("conversationId");
    if (!agentId || !conversationId || conversationId.length > 64)
      return Response.json({ error: "Bad request" }, { status: 400 });
    const agent = await getAgentForRequest(agentId, user.id);
    const draft =
      agent &&
      (await findClaimablePrewarmedConversation({
        agentId: agent.id,
        conversationId,
        userId: user.id,
      }));
    if (!agent || !draft)
      return Response.json({ error: "Not found" }, { status: 404 });
    const denied = await enforceScopedPrincipal(req, principal, {
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      route: "/api/v1/work-sessions/prewarm",
    });
    if (denied) return denied;
    const sandbox = await getConversationWorkspaceSandbox({
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      conversationId: draft.id,
    });
    return Response.json(
      {
        sandbox: sandbox
          ? conversationSandboxView(sandbox, sandbox.readOnly)
          : null,
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  },
);
