import { withRequestLogging } from "@/lib/observability/http";
import {
  readControlJsonBody,
  runWorkspaceControlRoute,
} from "@/lib/control/http";

export const runtime = "nodejs";
export const maxDuration = 300;

type Context = { params: Promise<{ slug: string; deploymentId: string }> };

export const POST = withRequestLogging(
  "/api/v1/workspaces/[slug]/mcp/[deploymentId]/lifecycle",
  async function POST(req: Request, { params }: Context) {
    const { slug, deploymentId } = await params;
    return runWorkspaceControlRoute(req, slug, "mcp.lifecycle", async (r) => ({
      ...(await readControlJsonBody(r)),
      deploymentId,
    }));
  },
);
