import { withRequestLogging } from "@/lib/observability/http";
import {
  readControlJsonBody,
  runWorkspaceControlRoute,
} from "@/lib/control/http";

export const runtime = "nodejs";

type Context = { params: Promise<{ slug: string; deploymentId: string }> };

export const GET = withRequestLogging(
  "/api/v1/workspaces/[slug]/mcp/[deploymentId]",
  async function GET(req: Request, { params }: Context) {
    const { slug, deploymentId } = await params;
    return runWorkspaceControlRoute(req, slug, "mcp.get", () => ({
      deploymentId,
    }));
  },
);

export const PATCH = withRequestLogging(
  "/api/v1/workspaces/[slug]/mcp/[deploymentId]",
  async function PATCH(req: Request, { params }: Context) {
    const { slug, deploymentId } = await params;
    return runWorkspaceControlRoute(req, slug, "mcp.rename", async (r) => ({
      ...(await readControlJsonBody(r)),
      deploymentId,
    }));
  },
);

export const DELETE = withRequestLogging(
  "/api/v1/workspaces/[slug]/mcp/[deploymentId]",
  async function DELETE(req: Request, { params }: Context) {
    const { slug, deploymentId } = await params;
    return runWorkspaceControlRoute(req, slug, "mcp.delete", () => ({
      deploymentId,
    }));
  },
);
