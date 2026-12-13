import { withRequestLogging } from "@/lib/observability/http";
import {
  readControlJsonBody,
  runWorkspaceControlRoute,
} from "@/lib/control/http";

export const runtime = "nodejs";

type Context = { params: Promise<{ slug: string; sandboxId: string }> };

export const GET = withRequestLogging(
  "/api/v1/workspaces/[slug]/sandboxes/[sandboxId]",
  async function GET(req: Request, { params }: Context) {
    const { slug, sandboxId } = await params;
    return runWorkspaceControlRoute(req, slug, "sandboxes.get", () => ({
      sandboxId,
    }));
  },
);

export const PATCH = withRequestLogging(
  "/api/v1/workspaces/[slug]/sandboxes/[sandboxId]",
  async function PATCH(req: Request, { params }: Context) {
    const { slug, sandboxId } = await params;
    return runWorkspaceControlRoute(
      req,
      slug,
      "sandboxes.rename",
      async (r) => ({
        ...(await readControlJsonBody(r)),
        sandboxId,
      }),
    );
  },
);

export const DELETE = withRequestLogging(
  "/api/v1/workspaces/[slug]/sandboxes/[sandboxId]",
  async function DELETE(req: Request, { params }: Context) {
    const { slug, sandboxId } = await params;
    return runWorkspaceControlRoute(req, slug, "sandboxes.delete", () => ({
      sandboxId,
    }));
  },
);
