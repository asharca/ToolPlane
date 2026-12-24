import { db } from "@/lib/db";
import { resolveRequestUser } from "@/lib/auth/request-user";
import {
  WorkspaceAlertRuleInputSchema,
  createAlertRule,
  listAlertDeliveries,
  listAlertRules,
} from "@/lib/observability/alerts";
import { withRequestLogging } from "@/lib/observability/http";
import {
  resolveWorkspaceScope,
  workspaceScopeWhere,
} from "@/lib/workspace/scope";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ slug: string }> };

export const GET = withRequestLogging(
  "/api/v1/workspaces/[slug]/alerts",
  async function GET(req: Request, { params }: Context) {
    const user = await resolveRequestUser(req);
    if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const { slug } = await params;
    const scope = await resolveWorkspaceScope({ slug }, user.id);
    if (!scope) return Response.json({ error: "Not found" }, { status: 404 });

    const ws = await db.workspace.findFirst({
      where: workspaceScopeWhere(scope),
      select: { id: true },
    });
    if (!ws) return Response.json({ error: "Not found" }, { status: 404 });

    const [rules, deliveries] = await Promise.all([
      listAlertRules(ws.id),
      listAlertDeliveries(ws.id, undefined, 50),
    ]);
    return Response.json(
      { rules, deliveries },
      { headers: { "cache-control": "no-store" } },
    );
  },
);

export const POST = withRequestLogging(
  "/api/v1/workspaces/[slug]/alerts",
  async function POST(req: Request, { params }: Context) {
    const user = await resolveRequestUser(req);
    if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const { slug } = await params;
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
    const parsed = WorkspaceAlertRuleInputSchema.safeParse(raw);
    if (!parsed.success) {
      return Response.json(
        { error: "Invalid alert rule", issues: parsed.error.issues },
        { status: 400 },
      );
    }

    try {
      const rule = await createAlertRule(ws.id, user.id, parsed.data);
      return Response.json({ rule }, { status: 201 });
    } catch (error) {
      const code =
        error instanceof Error ? error.message : "ALERT_RULE_CREATE_FAILED";
      const status =
        code.startsWith("ALERT_WEBHOOK_") ||
        code === "ALERT_RULE_KIND_SYSTEM_ONLY"
          ? 400
          : 500;
      return Response.json({ error: code }, { status });
    }
  },
);
