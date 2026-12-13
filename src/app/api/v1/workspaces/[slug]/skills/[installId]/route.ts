import { withRequestLogging } from "@/lib/observability/http";
import {
  readControlJsonBody,
  runWorkspaceControlRoute,
} from "@/lib/control/http";

export const runtime = "nodejs";

type Context = { params: Promise<{ slug: string; installId: string }> };

export const GET = withRequestLogging(
  "/api/v1/workspaces/[slug]/skills/[installId]",
  async function GET(req: Request, { params }: Context) {
    const { slug, installId } = await params;
    return runWorkspaceControlRoute(req, slug, "skills.get", () => ({
      installId,
    }));
  },
);

export const PATCH = withRequestLogging(
  "/api/v1/workspaces/[slug]/skills/[installId]",
  async function PATCH(req: Request, { params }: Context) {
    const { slug, installId } = await params;
    return runWorkspaceControlRoute(req, slug, "skills.update", async (r) => ({
      ...(await readControlJsonBody(r)),
      installId,
    }));
  },
);

export const DELETE = withRequestLogging(
  "/api/v1/workspaces/[slug]/skills/[installId]",
  async function DELETE(req: Request, { params }: Context) {
    const { slug, installId } = await params;
    return runWorkspaceControlRoute(req, slug, "skills.delete", () => ({
      installId,
    }));
  },
);
