import { NextResponse } from "next/server";
import { resolveRequestUser } from "@/lib/auth/request-user";
import { listWorkspaceApprovals } from "@/lib/work/approvals";
import { withRequestLogging } from "@/lib/observability/http";
import { resolveWorkspaceScope } from "@/lib/workspace/scope";

export const runtime = "nodejs";

type Context = { params: Promise<{ slug: string }> };

export const GET = withRequestLogging(
  "/api/v1/workspaces/[slug]/approvals",
  async function GET(req: Request, { params }: Context) {
    const user = await resolveRequestUser(req);
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const { slug } = await params;
    const scope = await resolveWorkspaceScope({ slug }, user.id);
    if (!scope) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const search = new URL(req.url).searchParams;
    const statusParam = search.get("status") ?? "pending";
    const kindParam = search.get("kind") ?? "all";
    if (statusParam !== "pending" && statusParam !== "all") {
      return NextResponse.json(
        { error: "Invalid status filter" },
        { status: 400 },
      );
    }
    if (
      kindParam !== "all" &&
      kindParam !== "agent" &&
      kindParam !== "gateway"
    ) {
      return NextResponse.json(
        { error: "Invalid kind filter" },
        { status: 400 },
      );
    }

    const approvals = await listWorkspaceApprovals(
      scope,
      statusParam,
      kindParam,
    );

    return NextResponse.json(
      {
        workspaceId: scope.id,
        workspaceSlug: scope.slug,
        approvals,
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  },
);
