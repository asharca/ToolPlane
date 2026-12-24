import { z } from "zod";
import { NextResponse } from "next/server";
import {
  TaskNotFoundError,
  UnsupportedOperationError,
} from "@a2a-js/sdk/errors";
import { resolveRequestUser } from "@/lib/auth/request-user";
import { decideToolApproval } from "@/lib/agents/execution/tool-approvals";
import { notifyTaskOutput } from "@/lib/agents/execution/live-output";
import { db } from "@/lib/db";
import { withRequestLogging } from "@/lib/observability/http";
import { decideMcpGatewayApproval } from "@/lib/process/mcp-gateway-approvals";
import { resolveWorkspaceScope } from "@/lib/workspace/scope";

export const runtime = "nodejs";

type Context = { params: Promise<{ slug: string; approvalId: string }> };

const DecideApprovalSchema = z
  .object({
    decision: z.enum(["approve", "deny"]),
    kind: z.enum(["agent", "gateway"]).optional(),
  })
  .strict();

export const POST = withRequestLogging(
  "/api/v1/workspaces/[slug]/approvals/[approvalId]/decide",
  async function POST(req: Request, { params }: Context) {
    const user = await resolveRequestUser(req);
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const { slug, approvalId } = await params;
    const scope = await resolveWorkspaceScope({ slug }, user.id);
    if (!scope) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    let raw: unknown;
    try {
      raw = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const parsed = DecideApprovalSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error:
            "Expected { decision: 'approve' | 'deny', kind?: 'agent' | 'gateway' }",
        },
        { status: 400 },
      );
    }

    const { decision, kind } = parsed.data;
    const canManageAgents = scope.permissions.includes("agents");
    const canManageGateway =
      scope.permissions.includes("resources") || canManageAgents;

    if (kind !== "agent") {
      const gatewayApproval = await db.mcpGatewayApproval.findFirst({
        where: { id: approvalId, workspaceId: scope.id },
        select: { id: true, actorId: true },
      });
      if (gatewayApproval) {
        if (!canManageGateway && gatewayApproval.actorId !== user.id) {
          return NextResponse.json({ error: "Forbidden" }, { status: 403 });
        }
        const res = await decideMcpGatewayApproval({
          id: approvalId,
          decision,
          workspaceId: scope.id,
          actorId: user.id,
          canManageWorkspace: canManageGateway,
        });
        if (!res.ok) {
          return NextResponse.json(
            {
              error:
                res.reason === "not_found"
                  ? "Approval not found"
                  : res.reason === "expired"
                    ? "Approval has expired"
                    : "Approval is no longer pending",
              reason: res.reason,
            },
            { status: res.reason === "not_found" ? 404 : 409 },
          );
        }
        return NextResponse.json(
          {
            ok: true,
            id: res.id,
            kind: "gateway",
            status: res.status,
          },
          { headers: { "cache-control": "private, no-store" } },
        );
      }
      if (kind === "gateway") {
        return NextResponse.json(
          { error: "Approval not found", reason: "not_found" },
          { status: 404 },
        );
      }
    }

    const agentApproval = await db.agentToolApproval.findFirst({
      where: {
        id: approvalId,
        workspaceId: scope.id,
      },
      select: {
        id: true,
        agentId: true,
        task: { select: { grant: true } },
      },
    });
    if (!agentApproval) {
      return NextResponse.json(
        { error: "Approval not found" },
        { status: 404 },
      );
    }
    const grantActorId =
      agentApproval.task.grant &&
      typeof agentApproval.task.grant === "object" &&
      !Array.isArray(agentApproval.task.grant) &&
      "actorId" in agentApproval.task.grant &&
      typeof (agentApproval.task.grant as { actorId?: unknown }).actorId ===
        "string"
        ? (agentApproval.task.grant as { actorId: string }).actorId
        : null;
    if (!canManageAgents && grantActorId !== user.id) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    try {
      const taskId = await decideToolApproval({
        id: agentApproval.id,
        decision,
        workspaceId: scope.id,
        agentId: agentApproval.agentId,
        actorId: user.id,
      });
      notifyTaskOutput(taskId);
      return NextResponse.json(
        {
          ok: true,
          id: agentApproval.id,
          kind: "agent",
          status: decision === "approve" ? "approved" : "denied",
          taskId,
        },
        { headers: { "cache-control": "private, no-store" } },
      );
    } catch (error) {
      if (error instanceof TaskNotFoundError) {
        return NextResponse.json(
          { error: "Approval not found" },
          { status: 404 },
        );
      }
      if (error instanceof UnsupportedOperationError) {
        return NextResponse.json({ error: error.message }, { status: 409 });
      }
      throw error;
    }
  },
);
