import { db } from "@/lib/db";
import { resolveRequestUser } from "@/lib/auth/request-user";
import { testFireAlertRule } from "@/lib/observability/alerts";
import { withRequestLogging } from "@/lib/observability/http";
import {
  resolveWorkspaceScope,
  workspaceScopeWhere,
} from "@/lib/workspace/scope";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ slug: string; ruleId: string }> };

export const POST = withRequestLogging(
  "/api/v1/workspaces/[slug]/alerts/[ruleId]/test",
  async function POST(req: Request, { params }: Context) {
    const user = await resolveRequestUser(req);
    if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const { slug, ruleId } = await params;
    const scope = await resolveWorkspaceScope(
      { slug },
      user.id,
      "notifications",
    );
    if (!scope) return Response.json({ error: "Not found" }, { status: 404 });

    const ws = await db.workspace.findFirst({
      where: workspaceScopeWhere(scope),
      select: { id: true },
    });
    if (!ws) return Response.json({ error: "Not found" }, { status: 404 });

    const delivery = await testFireAlertRule(ws.id, ruleId, user.id);
    if (!delivery)
      return Response.json({ error: "Not found" }, { status: 404 });
    return Response.json({ delivery });
  },
);
