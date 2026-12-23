import { NextResponse } from "next/server";
import { z, ZodError } from "zod";
import { ORDINARY_AGENT_FILTER } from "@/lib/agents/queries";
import { resolveRequestUser } from "@/lib/auth/request-user";
import { db } from "@/lib/db";
import {
  EVAL_SIGNAL_SOURCE_KINDS,
  ingestAgentEvalSignals,
  promoteToEvalCase,
} from "@/lib/feedback/eval-promotion";
import { FeedbackServiceError } from "@/lib/feedback/service";
import { withRequestLogging } from "@/lib/observability/http";
import {
  resolveWorkspaceScope,
  workspaceAccessWhere,
  workspaceScopeWhere,
} from "@/lib/workspace/scope";

export const runtime = "nodejs";

const headers = { "Cache-Control": "private, no-store" };

const PromoteRequestSchema = z.discriminatedUnion("mode", [
  z
    .object({
      mode: z.literal("single").default("single"),
      agentId: z.string().trim().min(1).max(240),
      sourceKind: z.enum(EVAL_SIGNAL_SOURCE_KINDS),
      sourceId: z.string().trim().min(1).max(240),
    })
    .strict(),
  z
    .object({
      mode: z.literal("ingest"),
      agentId: z.string().trim().min(1).max(240),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
]);

const SimplePromoteSchema = z
  .object({
    agentId: z.string().trim().min(1).max(240),
    sourceKind: z.enum(EVAL_SIGNAL_SOURCE_KINDS),
    sourceId: z.string().trim().min(1).max(240),
  })
  .strict();

const SimpleIngestSchema = z
  .object({
    agentId: z.string().trim().min(1).max(240),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();

function parsePromoteBody(raw: unknown) {
  if (raw && typeof raw === "object" && "mode" in raw) {
    return PromoteRequestSchema.parse(raw);
  }
  if (raw && typeof raw === "object" && "sourceKind" in raw) {
    return { mode: "single" as const, ...SimplePromoteSchema.parse(raw) };
  }
  return { mode: "ingest" as const, ...SimpleIngestSchema.parse(raw) };
}

export const POST = withRequestLogging(
  "/api/v1/feedback/to-eval",
  async (req: Request) => {
    const user = await resolveRequestUser(req);
    if (!user) {
      return NextResponse.json(
        { error: "UNAUTHORIZED", message: "Sign in to continue." },
        { status: 401, headers },
      );
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { error: "INVALID_JSON", message: "Invalid JSON request body." },
        { status: 400, headers },
      );
    }

    try {
      const input = parsePromoteBody(body);
      const agent = await db.agent.findFirst({
        where: {
          id: input.agentId,
          ...ORDINARY_AGENT_FILTER,
          workspace: workspaceAccessWhere(user.id),
        },
        select: { id: true, workspaceId: true },
      });
      if (!agent) {
        return NextResponse.json(
          { error: "AGENT_NOT_FOUND", message: "Agent not found." },
          { status: 404, headers },
        );
      }

      const scope = await resolveWorkspaceScope(
        { id: agent.workspaceId },
        user.id,
        "agents",
      );
      if (!scope) {
        return NextResponse.json(
          {
            error: "FORBIDDEN",
            message: "You do not have permission to manage Agent evolution.",
          },
          { status: 403, headers },
        );
      }

      const scopedAgent = await db.agent.findFirst({
        where: { id: agent.id, workspace: workspaceScopeWhere(scope) },
        select: { id: true, workspaceId: true },
      });
      if (!scopedAgent) {
        return NextResponse.json(
          { error: "AGENT_NOT_FOUND", message: "Agent not found." },
          { status: 404, headers },
        );
      }

      if (input.mode === "single") {
        const promoted = await promoteToEvalCase({
          workspaceId: scopedAgent.workspaceId,
          agentId: scopedAgent.id,
          actorId: scope.actorUserId,
          sourceKind: input.sourceKind,
          sourceId: input.sourceId,
        });
        return NextResponse.json(
          {
            case: promoted,
            created: promoted.created,
          },
          { status: promoted.created ? 201 : 200, headers },
        );
      }

      const result = await ingestAgentEvalSignals(
        scopedAgent.workspaceId,
        scopedAgent.id,
        scope.actorUserId,
        { limit: input.limit },
      );
      return NextResponse.json(result, { status: 200, headers });
    } catch (error) {
      if (error instanceof FeedbackServiceError) {
        return NextResponse.json(
          { error: error.code, message: error.message },
          { status: error.status, headers },
        );
      }
      if (error instanceof ZodError) {
        return NextResponse.json(
          {
            error: "INVALID_REQUEST",
            message: "Invalid eval promotion request.",
          },
          { status: 400, headers },
        );
      }
      return NextResponse.json(
        {
          error: "EVAL_PROMOTION_FAILED",
          message: "Failed to promote feedback signal to eval case.",
        },
        { status: 500, headers },
      );
    }
  },
);
