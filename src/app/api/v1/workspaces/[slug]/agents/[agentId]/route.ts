import { withRequestLogging } from "@/lib/observability/http";
import {
  readControlJsonBody,
  runWorkspaceControlRoute,
} from "@/lib/control/http";

export const runtime = "nodejs";
export const maxDuration = 300;

type Context = { params: Promise<{ slug: string; agentId: string }> };

export const GET = withRequestLogging(
  "/api/v1/workspaces/[slug]/agents/[agentId]",
  async function GET(req: Request, { params }: Context) {
    const { slug, agentId } = await params;
    return runWorkspaceControlRoute(req, slug, "agents.get", () => ({
      agentId,
    }));
  },
);

export const PATCH = withRequestLogging(
  "/api/v1/workspaces/[slug]/agents/[agentId]",
  async function PATCH(req: Request, { params }: Context) {
    const { slug, agentId } = await params;
    return runWorkspaceControlRoute(req, slug, "agents.update", async (r) => ({
      ...(await readControlJsonBody(r)),
      agentId,
    }));
  },
);

export const DELETE = withRequestLogging(
  "/api/v1/workspaces/[slug]/agents/[agentId]",
  async function DELETE(req: Request, { params }: Context) {
    const { slug, agentId } = await params;
    return runWorkspaceControlRoute(req, slug, "agents.delete", () => ({
      agentId,
    }));
  },
);
