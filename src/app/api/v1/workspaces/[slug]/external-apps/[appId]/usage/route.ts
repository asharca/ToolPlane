import { NextResponse } from "next/server";
import { resolveRequestUser } from "@/lib/auth/request-user";
import {
  getExternalAppUsageReport,
  parseUsageRange,
} from "@/lib/external-apps/usage-report";
import { withRequestLogging } from "@/lib/observability/http";
import { resolveWorkspaceScope } from "@/lib/workspace/scope";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store" };

export const GET = withRequestLogging(
  "/api/v1/workspaces/[slug]/external-apps/[appId]/usage",
  async (
    req: Request,
    { params }: { params: Promise<{ slug: string; appId: string }> },
  ) => {
    const user = await resolveRequestUser(req);
    if (!user) {
      return NextResponse.json(
        { error: "UNAUTHORIZED", message: "Sign in to continue." },
        { status: 401, headers },
      );
    }

    const { slug, appId } = await params;
    const scope = await resolveWorkspaceScope({ slug }, user.id, "agents");
    if (!scope) {
      return NextResponse.json(
        {
          error: "NOT_FOUND",
          message: "Workspace not found or access denied.",
        },
        { status: 404, headers },
      );
    }

    const range = parseUsageRange(new URL(req.url).searchParams.get("range"));
    if (!range) {
      return NextResponse.json(
        {
          error: "INVALID_RANGE",
          message: "Query parameter 'range' must be '7d' or '30d'.",
        },
        { status: 400, headers },
      );
    }

    const report = await getExternalAppUsageReport(scope, appId, range);
    if (!report) {
      return NextResponse.json(
        { error: "NOT_FOUND", message: "External app not found." },
        { status: 404, headers },
      );
    }

    return NextResponse.json(report, { status: 200, headers });
  },
);
