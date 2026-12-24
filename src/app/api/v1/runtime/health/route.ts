import { db } from "@/lib/db";
import { resolveRequestUser } from "@/lib/auth/request-user";
import { withRequestLogging } from "@/lib/observability/http";
import { listRuntimeNodes } from "@/lib/runtime/nodes";
import {
  checkRuntimeReadiness,
  ownership,
} from "@/lib/runtime/ownership-state";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withRequestLogging(
  "/api/v1/runtime/health",
  async function GET(req: Request) {
    const readiness = await checkRuntimeReadiness();
    const user = await resolveRequestUser(req);
    const admin = user
      ? await db.user.findUnique({
          where: { id: user.id },
          select: { role: true, status: true },
        })
      : null;
    const isAdmin = admin?.status === "active" && admin.role === "admin";
    const nodes = await listRuntimeNodes().catch(() => []);
    const now = Date.now();
    const healthyNodes = nodes.filter(
      (n) =>
        n.status === "ready" &&
        now - new Date(n.lastHeartbeatAt).getTime() <= 20_000,
    ).length;

    return Response.json(
      {
        ok: readiness.ready,
        ready: readiness.ready,
        role: readiness.role,
        runtime: readiness.runtime,
        uncertain: ownership.uncertain,
        activeOperations: ownership.pending,
        healthyNodes,
        totalNodes: nodes.length,
        nodes: nodes.map((n) => ({
          nodeId: n.nodeId,
          role: n.role,
          domain: n.domain,
          status: n.status,
          activeOperations: n.activeOperations,
          lastHeartbeatAt: n.lastHeartbeatAt,
          startedAt: n.startedAt,
          ...(isAdmin ? { endpointUrl: n.endpointUrl } : {}),
        })),
      },
      {
        status: readiness.ready ? 200 : 503,
        headers: {
          "cache-control": "no-store",
          ...(readiness.ready ? {} : { "Retry-After": "5" }),
        },
      },
    );
  },
);
