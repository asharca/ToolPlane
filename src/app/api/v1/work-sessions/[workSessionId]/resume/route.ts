import { resolveWorkspaceScope } from "@/lib/workspace/scope";
import { withRequestLogging } from "@/lib/observability/http";
import { resolveRequestPrincipal } from "@/lib/auth/request-user";
import { enforceScopedPrincipal } from "@/lib/auth/scoped-token";
import { getWorkSessionForUser, resumeWorkSession } from "@/lib/work/sessions";
import { kickWorkCoordinator } from "@/lib/work/coordinator";
import { startWorkOutput } from "@/lib/work/run-control";

export const POST = withRequestLogging(
  "/api/v1/work-sessions/[workSessionId]/resume",
  async function POST(
    req: Request,
    { params }: { params: Promise<{ workSessionId: string }> },
  ) {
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
      route: "/api/v1/work-sessions/[workSessionId]/resume",
      requireToolMode: "all",
    });
    if (denied) return denied;
    if (work.readOnly)
      return Response.json(
        { error: "Historical Agent sessions are read-only." },
        { status: 410 },
      );
    const scope = await resolveWorkspaceScope(
      { id: work.workspaceId },
      user.id,
    );
    if (!scope) return Response.json({ error: "Not found" }, { status: 404 });
    const result = await resumeWorkSession(scope, work.id, {
      scopedTokenId:
        principal.credential === "scoped-token" && principal.token
          ? principal.token.id
          : null,
    });
    if (!result.ok) {
      return Response.json(
        {
          error:
            result.reason === "invalid_transition"
              ? `Cannot resume ${result.status} work`
              : "Not found",
        },
        { status: result.reason === "not_found" ? 404 : 409 },
      );
    }
    startWorkOutput(work.id);
    kickWorkCoordinator();
    return Response.json({ status: result.status }, { status: 202 });
  },
);
