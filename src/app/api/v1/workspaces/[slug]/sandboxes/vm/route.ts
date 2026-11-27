import { withRequestLogging } from "@/lib/observability/http";
import { handleVmSandboxes } from "@/lib/sandboxes/vm/management";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = withRequestLogging(
  "/api/v1/workspaces/[slug]/sandboxes/vm",
  async function POST(
    req: Request,
    { params }: { params: Promise<{ slug: string }> },
  ) {
    return handleVmSandboxes(req, (await params).slug);
  },
);
