import { withRequestLogging } from "@/lib/observability/http";
import {
  readControlJsonBody,
  runWorkspaceControlRoute,
} from "@/lib/control/http";

export const runtime = "nodejs";

type Context = { params: Promise<{ slug: string; agentId: string }> };

export const POST = withRequestLogging(
  "/api/v1/workspaces/[slug]/agents/[agentId]/clone",
  async function POST(req: Request, { params }: Context) {
    const { slug, agentId } = await params;
    return runWorkspaceControlRoute(
      req,
      slug,
      "agents.clone",
      async (r) => ({
        ...(await readControlJsonBody(r)),
        agentId,
      }),
      { status: 201 },
    );
  },
);
