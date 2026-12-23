import "@/lib/external-apps/service";
import {
  TaskNotFoundError,
  UnsupportedOperationError,
} from "@a2a-js/sdk/errors";
import { NextResponse } from "next/server";
import { z } from "zod";
import { isLocalGrant, type TaskGrant } from "@/lib/a2a/principal";
import { notifyTaskOutput } from "@/lib/agents/execution/live-output";
import { decideToolApproval } from "@/lib/agents/execution/tool-approvals";
import { db } from "@/lib/db";
import { authenticateExternalApp } from "@/lib/external-apps/auth";
import {
  ExternalAppError,
  externalAppErrorResponse,
} from "@/lib/external-apps/errors";
import { withRequestLogging } from "@/lib/observability/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "private, no-store" };

const DecideApprovalBodySchema = z
  .object({
    decision: z.enum(["approve", "deny"]),
  })
  .strict();

export const POST = withRequestLogging(
  "/api/v1/external-apps/approvals/[approvalId]/decide",
  async (
    req: Request,
    { params }: { params: Promise<{ approvalId: string }> },
  ) => {
    try {
      const principal = await authenticateExternalApp(req);
      if (principal.target.kind !== "agent") {
        throw new ExternalAppError("invalid_request");
      }

      let rawBody: unknown;
      try {
        rawBody = await req.json();
      } catch {
        throw new ExternalAppError("invalid_request");
      }

      const parsed = DecideApprovalBodySchema.safeParse(rawBody);
      if (!parsed.success) {
        throw new ExternalAppError("invalid_request", { param: "decision" });
      }

      const { approvalId } = await params;
      const approval = await db.agentToolApproval.findFirst({
        where: {
          id: approvalId,
          workspaceId: principal.scope.id,
          agentId: principal.target.id,
        },
        include: {
          task: {
            select: { id: true, grant: true },
          },
        },
      });
      if (!approval) {
        return NextResponse.json(
          { error: "NOT_FOUND", message: "Tool approval not found." },
          { status: 404, headers },
        );
      }

      const grant = approval.task.grant as unknown as TaskGrant;
      const grantMatchesApp =
        isLocalGrant(grant) &&
        grant.entryPolicy?.externalAppId === principal.appId;

      let conversationMatchesApp = false;
      if (approval.conversationId) {
        const count = await db.externalAppConversation.count({
          where: {
            appId: principal.appId,
            conversationId: approval.conversationId,
          },
        });
        conversationMatchesApp = count > 0;
      }

      if (
        !grantMatchesApp ||
        (approval.conversationId && !conversationMatchesApp)
      ) {
        return NextResponse.json(
          { error: "NOT_FOUND", message: "Tool approval not found." },
          { status: 404, headers },
        );
      }

      if (
        approval.status !== "pending" ||
        approval.consumedAt !== null ||
        approval.expiresAt <= new Date()
      ) {
        return NextResponse.json(
          {
            error: "APPROVAL_NOT_PENDING",
            message: "Tool approval is expired or no longer pending.",
          },
          { status: 409, headers },
        );
      }

      const decideInput: Parameters<typeof decideToolApproval>[0] & {
        allowExternalApp?: boolean;
      } = {
        id: approval.id,
        decision: parsed.data.decision,
        workspaceId: principal.scope.id,
        agentId: approval.agentId,
        ...(approval.conversationId
          ? { conversationId: approval.conversationId }
          : {}),
        actorId: `external_app:${principal.appId}`,
        allowExternalApp: true,
      };
      const taskId = await decideToolApproval(decideInput);
      notifyTaskOutput(taskId);

      return NextResponse.json(
        {
          ok: true,
          approvalId: approval.id,
          taskId,
          decision: parsed.data.decision,
        },
        { status: 200, headers },
      );
    } catch (error) {
      if (error instanceof ExternalAppError) {
        return externalAppErrorResponse(error);
      }
      if (error instanceof TaskNotFoundError) {
        return NextResponse.json(
          { error: "NOT_FOUND", message: "Tool approval not found." },
          { status: 404, headers },
        );
      }
      if (error instanceof UnsupportedOperationError) {
        return NextResponse.json(
          {
            error: "APPROVAL_NOT_PENDING",
            message: "Tool approval is expired or no longer pending.",
          },
          { status: 409, headers },
        );
      }
      return NextResponse.json(
        {
          error: "INTERNAL_ERROR",
          message: "Failed to decide tool approval.",
        },
        { status: 500, headers },
      );
    }
  },
);
