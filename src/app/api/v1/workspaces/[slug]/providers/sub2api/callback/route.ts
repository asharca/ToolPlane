import { finishSub2apiLink } from "@/lib/agents/sub2api/link";
import { resolveRequestPrincipal } from "@/lib/auth/request-user";
import { withRequestLogging } from "@/lib/observability/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withRequestLogging(
  "/api/v1/workspaces/[slug]/providers/sub2api/callback",
  async (req: Request, { params }: { params: Promise<{ slug: string }> }) => {
    const principal = await resolveRequestPrincipal(req);
    if (principal?.credential !== "session")
      return Response.json(
        { error: "Unauthorized" },
        { status: 401, headers: { "Cache-Control": "no-store" } },
      );
    return finishSub2apiLink(
      principal.user.id,
      (await params).slug,
      new URL(req.url).searchParams,
    );
  },
);
