import { NextResponse } from "next/server";
import { resolveRequestUser } from "@/lib/auth/request-user";
import { db } from "@/lib/db";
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

    const now = new Date();
    const canManageAgents = scope.permissions.includes("agents");
    const canManageGateway =
      scope.permissions.includes("resources") || canManageAgents;

    const [rawAgentRows, gatewayRows] = await Promise.all([
      kindParam === "gateway"
        ? Promise.resolve([])
        : db.agentToolApproval.findMany({
            where: {
              workspaceId: scope.id,
              ...(canManageAgents
                ? {}
                : { task: { grant: { path: ["actorId"], equals: user.id } } }),
              ...(statusParam === "pending"
                ? {
                    status: "pending",
                    consumedAt: null,
                    expiresAt: { gt: now },
                  }
                : {}),
            },
            orderBy: { createdAt: "desc" },
            take: 100,
            select: {
              id: true,
              taskId: true,
              agentId: true,
              conversationId: true,
              entryKind: true,
              toolName: true,
              argumentSummary: true,
              shortCode: true,
              status: true,
              expiresAt: true,
              decidedAt: true,
              decidedBy: true,
              consumedAt: true,
              createdAt: true,
            },
          }),
      kindParam === "agent"
        ? Promise.resolve([])
        : db.mcpGatewayApproval.findMany({
            where: {
              workspaceId: scope.id,
              ...(canManageGateway ? {} : { actorId: user.id }),
              ...(statusParam === "pending"
                ? {
                    status: "pending",
                    consumedAt: null,
                    expiresAt: { gt: now },
                  }
                : {}),
            },
            orderBy: { createdAt: "desc" },
            take: 100,
            select: {
              id: true,
              deploymentId: true,
              tokenId: true,
              actorId: true,
              toolName: true,
              argumentSummary: true,
              shortCode: true,
              status: true,
              expiresAt: true,
              decidedAt: true,
              decidedBy: true,
              consumedAt: true,
              createdAt: true,
            },
          }),
    ]);

    const convIds = [
      ...new Set(
        rawAgentRows
          .map((row) => row.conversationId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const externalConvIds =
      convIds.length > 0
        ? new Set(
            (
              await db.externalAppConversation.findMany({
                where: { conversationId: { in: convIds } },
                select: { conversationId: true },
              })
            ).map((row) => row.conversationId),
          )
        : new Set<string>();
    const agentRows = rawAgentRows.filter(
      (row) => !row.conversationId || !externalConvIds.has(row.conversationId),
    );

    const approvals = [
      ...agentRows.map((row) => ({
        id: row.id,
        kind: "agent" as const,
        status: row.status,
        toolName: row.toolName,
        argumentSummary: row.argumentSummary,
        shortCode: row.shortCode,
        entryKind: row.entryKind,
        agentId: row.agentId,
        conversationId: row.conversationId,
        taskId: row.taskId,
        expiresAt: row.expiresAt.toISOString(),
        decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
        decidedBy: row.decidedBy,
        consumedAt: row.consumedAt ? row.consumedAt.toISOString() : null,
        createdAt: row.createdAt.toISOString(),
      })),
      ...gatewayRows.map((row) => ({
        id: row.id,
        kind: "gateway" as const,
        status: row.status,
        toolName: row.toolName,
        argumentSummary: row.argumentSummary,
        shortCode: row.shortCode,
        deploymentId: row.deploymentId,
        tokenId: row.tokenId,
        actorId: row.actorId,
        expiresAt: row.expiresAt.toISOString(),
        decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
        decidedBy: row.decidedBy,
        consumedAt: row.consumedAt ? row.consumedAt.toISOString() : null,
        createdAt: row.createdAt.toISOString(),
      })),
    ].sort((a, b) => b.createdAt.localeCompare(a.createdAt));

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
