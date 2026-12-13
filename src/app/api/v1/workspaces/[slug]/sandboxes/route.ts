import { withRequestLogging } from "@/lib/observability/http";
import { runWorkspaceControlRoute } from "@/lib/control/http";

export const runtime = "nodejs";

type Context = { params: Promise<{ slug: string }> };

export const GET = withRequestLogging(
  "/api/v1/workspaces/[slug]/sandboxes",
  async function GET(req: Request, { params }: Context) {
    const { slug } = await params;
    return runWorkspaceControlRoute(req, slug, "sandboxes.list");
  },
);
