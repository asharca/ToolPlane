import { withRequestLogging } from "@/lib/observability/http";
import { resolveRequestPrincipal } from "@/lib/auth/request-user";
import { enforceScopedPrincipal } from "@/lib/auth/scoped-token";
import {
  cancelWorkSession,
  finalizeWorkSessionCancellation,
  getWorkSessionForUser,
} from "@/lib/work/sessions";
import { abortWorkRun, finishWorkOutput } from "@/lib/work/run-control";
import { daemonRpc } from "@/lib/runtime/daemon-client";
import { isWebOnlyRole } from "@/lib/runtime/role";

export const POST = withRequestLogging(
  "/api/v1/work-sessions/[workSessionId]/cancel",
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
      route: "/api/v1/work-sessions/[workSessionId]/cancel",
      requireToolMode: "non-readonly",
    });
    if (denied) return denied;

    const result = await cancelWorkSession(work.workspaceId, work.id);
    if (!result.ok) {
      return Response.json(
        {
          error:
            result.reason === "invalid_transition"
              ? `Cannot cancel ${result.status} work`
              : "Not found",
        },
        { status: result.reason === "not_found" ? 404 : 409 },
      );
    }
    const active = isWebOnlyRole()
      ? await daemonRpc
          .workCancel(work.id)
          .then((res) => res.cancelled)
          .catch(() => false)
      : abortWorkRun(work.id);
    if (result.status === "cancelling" && !active) {
      if (await finalizeWorkSessionCancellation(work.workspaceId, work.id)) {
        finishWorkOutput(work.id);
        return Response.json({ status: "idle" });
      }
      return Response.json({ status: "cancelling" });
    }
    if (!active) finishWorkOutput(work.id);
    return Response.json({ status: result.status });
  },
);
