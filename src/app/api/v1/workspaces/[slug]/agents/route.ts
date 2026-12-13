import { withRequestLogging } from "@/lib/observability/http";
import {
  readControlJsonBody,
  runWorkspaceControlRoute,
} from "@/lib/control/http";

export const runtime = "nodejs";
export const maxDuration = 300;

type Context = { params: Promise<{ slug: string }> };

export const GET = withRequestLogging(
  "/api/v1/workspaces/[slug]/agents",
  async function GET(req: Request, { params }: Context) {
    const { slug } = await params;
    return runWorkspaceControlRoute(req, slug, "agents.list");
  },
);

export const POST = withRequestLogging(
  "/api/v1/workspaces/[slug]/agents",
  async function POST(req: Request, { params }: Context) {
    const { slug } = await params;
    return runWorkspaceControlRoute(
      req,
      slug,
      "agents.create",
      (r) => readControlJsonBody(r),
      { status: 201 },
    );
  },
);
