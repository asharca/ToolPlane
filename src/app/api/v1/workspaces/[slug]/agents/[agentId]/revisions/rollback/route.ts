import { withRequestLogging } from "@/lib/observability/http";
import {
  readControlJsonBody,
  runWorkspaceControlRoute,
} from "@/lib/control/http";

export const runtime = "nodejs";
export const maxDuration = 300;

type Context = { params: Promise<{ slug: string; agentId: string }> };

export const POST = withRequestLogging(
  "/api/v1/workspaces/[slug]/agents/[agentId]/revisions/rollback",
  async function POST(req: Request, { params }: Context) {
    const { slug, agentId } = await params;
    return runWorkspaceControlRoute(
      req,
      slug,
      "agents.revisions.rollback",
      async (r) => ({
        ...(await readControlJsonBody(r)),
        agentId,
      }),
    );
  },
);
