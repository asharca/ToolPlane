import { db } from "@/lib/db";
import { resolveRequestUser } from "@/lib/auth/request-user";
import {
  AlertRuleUpdateSchema,
  deleteAlertRule,
  getAlertRule,
  listAlertDeliveries,
  updateAlertRule,
} from "@/lib/observability/alerts";
import { withRequestLogging } from "@/lib/observability/http";
import {
  resolveWorkspaceScope,
  workspaceScopeWhere,
} from "@/lib/workspace/scope";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ slug: string; ruleId: string }> };

export const GET = withRequestLogging(
  "/api/v1/workspaces/[slug]/alerts/[ruleId]",
  async function GET(req: Request, { params }: Context) {
    const user = await resolveRequestUser(req);
    if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const { slug, ruleId } = await params;
    const scope = await resolveWorkspaceScope({ slug }, user.id);
    if (!scope) return Response.json({ error: "Not found" }, { status: 404 });

    const ws = await db.workspace.findFirst({
      where: workspaceScopeWhere(scope),
      select: { id: true },
    });
    if (!ws) return Response.json({ error: "Not found" }, { status: 404 });

    const rule = await getAlertRule(ws.id, ruleId);
    if (!rule) return Response.json({ error: "Not found" }, { status: 404 });
    const deliveries = await listAlertDeliveries(ws.id, rule.id, 50);
    return Response.json(
      { rule, deliveries },
      { headers: { "cache-control": "no-store" } },
    );
  },
);

export const PATCH = withRequestLogging(
  "/api/v1/workspaces/[slug]/alerts/[ruleId]",
  async function PATCH(req: Request, { params }: Context) {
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

    let raw: unknown;
    try {
      raw = await req.json();
    } catch {
      return Response.json({ error: "Invalid JSON" }, { status: 400 });
    }
    const parsed = AlertRuleUpdateSchema.safeParse(raw);
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid alert rule update", issues: parsed.error.issues },
        { status: 400 },
      );
    }

    try {
      const rule = await updateAlertRule(ws.id, ruleId, user.id, parsed.data);
      if (!rule) return Response.json({ error: "Not found" }, { status: 404 });
      return Response.json({ rule });
    } catch (error) {
      const code =
        error instanceof Error ? error.message : "ALERT_RULE_UPDATE_FAILED";
      const status = code.startsWith("ALERT_WEBHOOK_") ? 400 : 500;
      return Response.json({ error: code }, { status });
    }
  },
);

export const DELETE = withRequestLogging(
  "/api/v1/workspaces/[slug]/alerts/[ruleId]",
  async function DELETE(req: Request, { params }: Context) {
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

    const deleted = await deleteAlertRule(ws.id, ruleId, user.id);
    if (!deleted) return Response.json({ error: "Not found" }, { status: 404 });
    return Response.json({ deleted: true });
  },
);
