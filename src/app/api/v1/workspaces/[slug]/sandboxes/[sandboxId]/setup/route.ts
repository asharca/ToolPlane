import { withRequestLogging } from "@/lib/observability/http";
import { handleComputerSetup } from "@/lib/sandboxes/vm/setup-management";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const route = "/api/v1/workspaces/[slug]/sandboxes/[sandboxId]/setup";
type Context = { params: Promise<{ slug: string; sandboxId: string }> };

export const GET = withRequestLogging(
  route,
  async (req: Request, { params }: Context) =>
    handleComputerSetup(req, await params, "get"),
);

export const PUT = withRequestLogging(
  route,
  async (req: Request, { params }: Context) =>
    handleComputerSetup(req, await params, "edit"),
);
