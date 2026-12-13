import { withRequestLogging } from "@/lib/observability/http";
import {
  readControlJsonBody,
  runWorkspaceControlRoute,
} from "@/lib/control/http";

export const runtime = "nodejs";

type Context = { params: Promise<{ slug: string; providerId: string }> };

export const GET = withRequestLogging(
  "/api/v1/workspaces/[slug]/providers/[providerId]",
  async function GET(req: Request, { params }: Context) {
    const { slug, providerId } = await params;
    return runWorkspaceControlRoute(req, slug, "providers.get", () => ({
      providerId,
    }));
  },
);

export const PATCH = withRequestLogging(
  "/api/v1/workspaces/[slug]/providers/[providerId]",
  async function PATCH(req: Request, { params }: Context) {
    const { slug, providerId } = await params;
    return runWorkspaceControlRoute(
      req,
      slug,
      "providers.update",
      async (r) => ({
        ...(await readControlJsonBody(r)),
        providerId,
      }),
    );
  },
);

export const DELETE = withRequestLogging(
  "/api/v1/workspaces/[slug]/providers/[providerId]",
  async function DELETE(req: Request, { params }: Context) {
    const { slug, providerId } = await params;
    return runWorkspaceControlRoute(req, slug, "providers.delete", () => ({
      providerId,
    }));
  },
);
