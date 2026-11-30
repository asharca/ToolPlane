import { withRequestLogging } from "@/lib/observability/http";
import { handleComputerSetup } from "@/lib/sandboxes/vm/setup-management";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const route =
  "/api/v1/workspaces/[slug]/sandboxes/[sandboxId]/setup/secrets/[name]";
type Context = {
  params: Promise<{ slug: string; sandboxId: string; name: string }>;
};

export const PUT = withRequestLogging(
  route,
  async (req: Request, { params }: Context) =>
    handleComputerSetup(req, await params, "putSecret"),
);

export const DELETE = withRequestLogging(
  route,
  async (req: Request, { params }: Context) =>
    handleComputerSetup(req, await params, "deleteSecret"),
);
