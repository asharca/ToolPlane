import { NextResponse } from "next/server";
import { workspaceAccessWhere } from "@/lib/workspace/scope";
import { withRequestLogging } from "@/lib/observability/http";
import { resolveRequestPrincipal } from "@/lib/auth/request-user";
import {
  assertScopedTokenAccess,
  extractBearerSecret,
  logScopedTokenDenied,
  ScopedTokenError,
  scopedTokenErrorResponse,
} from "@/lib/auth/scoped-token";
import { db } from "@/lib/db";
import { streamMcpAsyncTaskEventsResponse } from "@/lib/process/mcp-async-tasks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 610;

export const GET = withRequestLogging(
  "/api/v1/mcp/[deploymentId]/tasks/[taskId]/events",
  async function handleTaskEvents(
    req: Request,
    { params }: { params: Promise<{ deploymentId: string; taskId: string }> },
  ) {
    const { deploymentId, taskId } = await params;
    const principal = await resolveRequestPrincipal(req);
    if (!principal || principal.credential === "toolkit-token") {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }

    const deployment = await db.deployment.findFirst({
      where: {
        id: deploymentId,
        workspace: workspaceAccessWhere(principal.user.id),
      },
      select: { id: true, workspaceId: true },
    });
    if (!deployment) {
      return NextResponse.json({ error: "not found" }, { status: 404 });
    }

    const scopedToken =
      principal.credential === "scoped-token" ? principal.token : null;
    if (scopedToken) {
      const secrets = extractBearerSecret(req);
      try {
        assertScopedTokenAccess(
          { credential: "scoped-token", token: scopedToken },
          { workspaceId: deployment.workspaceId, deploymentId: deployment.id },
        );
      } catch (error) {
        if (error instanceof ScopedTokenError) {
          await logScopedTokenDenied({
            workspaceId: deployment.workspaceId,
            deploymentId: deployment.id,
            actorId: principal.user.id,
            tokenId: scopedToken.id,
            route: "/api/v1/mcp/[deploymentId]/tasks/[taskId]/events",
            method: req.method,
            errorCode: error.code,
            secrets,
          });
          return scopedTokenErrorResponse(error);
        }
        throw error;
      }
    }

    const url = new URL(req.url);
    const rawCursor =
      req.headers.get("last-event-id")?.trim() ??
      url.searchParams.get("afterSequence")?.trim() ??
      "0";
    const parsedCursor = Number.parseInt(rawCursor, 10);
    const afterSequence =
      Number.isFinite(parsedCursor) && parsedCursor >= 0 ? parsedCursor : 0;

    const principalKey = JSON.stringify([
      principal.user.id,
      principal.token?.id ?? "session",
    ]);

    return streamMcpAsyncTaskEventsResponse(
      req,
      {
        workspaceId: deployment.workspaceId,
        deploymentId: deployment.id,
        principalKey,
      },
      taskId,
      afterSequence,
    );
  },
);
