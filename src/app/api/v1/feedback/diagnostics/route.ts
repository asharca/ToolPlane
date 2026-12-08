import { NextResponse } from "next/server";
import { resolveRequestUser } from "@/lib/auth/request-user";
import {
  collectFeedbackDiagnosticContext,
  FeedbackServiceError,
} from "@/lib/feedback/service";
import { withRequestLogging } from "@/lib/observability/http";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store" };

function cleanParam(value: string | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export const GET = withRequestLogging(
  "/api/v1/feedback/diagnostics",
  async (req: Request) => {
    const user = await resolveRequestUser(req);
    if (!user) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401, headers },
      );
    }

    const { searchParams } = new URL(req.url);
    const workspaceId = cleanParam(searchParams.get("workspaceId"));
    const agentId = cleanParam(searchParams.get("agentId"));
    const conversationId = cleanParam(searchParams.get("conversationId"));
    const taskId = cleanParam(searchParams.get("taskId"));
    const workSessionId = cleanParam(searchParams.get("workSessionId"));
    const failureCode = cleanParam(searchParams.get("failureCode"));

    if (
      !workSessionId &&
      !conversationId &&
      !taskId &&
      !agentId &&
      !failureCode
    ) {
      return NextResponse.json({ context: null }, { status: 200, headers });
    }

    try {
      const context = await collectFeedbackDiagnosticContext(user.id, {
        workspaceId,
        agentId,
        conversationId,
        taskId,
        workSessionId,
        failureCode,
      });
      return NextResponse.json({ context }, { status: 200, headers });
    } catch (error) {
      if (error instanceof FeedbackServiceError) {
        return NextResponse.json(
          { error: error.code, message: error.message },
          { status: error.status, headers },
        );
      }
      return NextResponse.json(
        { error: "FEEDBACK_DIAGNOSTICS_FAILED" },
        { status: 500, headers },
      );
    }
  },
);
