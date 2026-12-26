import "server-only";
import { TaskState } from "@a2a-js/sdk";
import { db } from "@/lib/db";
import { isLocalGrant, type TaskGrant } from "@/lib/a2a/principal";
import {
  workspaceAccessWhere,
  type WorkspaceScope,
} from "@/lib/workspace/scope";

export async function listWorkspaceApprovals(
  scope: WorkspaceScope,
  status: "pending" | "all" | "inbox",
  kind: "agent" | "gateway" | "all" = "all",
) {
  const now = new Date();
  const agentAccess = scope.permissions.includes("agents");
  const gatewayPermission = agentAccess
    ? "agents"
    : scope.permissions.includes("resources")
      ? "resources"
      : undefined;
  const pending = {
    status: "pending",
    consumedAt: null,
    expiresAt: { gt: now },
  };
  const decided = {
    decidedAt: { gte: new Date(now.getTime() - 86_400_000) },
    decidedBy: { not: null },
  };
  const live = {
    phase: "executing",
    state: TaskState.TASK_STATE_WORKING,
    cancelRequestedAt: null,
    deadlineAt: { gt: now },
  };
  const agentPending = { ...pending, task: live };
  const fields = {
    id: true,
    toolName: true,
    argumentSummary: true,
    shortCode: true,
    status: true,
    expiresAt: true,
    decidedAt: true,
    decidedBy: true,
    consumedAt: true,
    createdAt: true,
  } as const;
  const [rawAgents, gateways] = await Promise.all([
    kind === "gateway"
      ? []
      : db.agentToolApproval.findMany({
          where: {
            workspaceId: scope.id,
            task: {
              context: {
                workspaceId: scope.id,
                workspace: workspaceAccessWhere(
                  scope.actorUserId,
                  agentAccess ? "agents" : "read",
                ),
              },
              ...(!agentAccess
                ? { grant: { path: ["actorId"], equals: scope.actorUserId } }
                : {}),
            },
            ...(status === "all"
              ? {}
              : {
                  OR:
                    status === "pending"
                      ? [agentPending]
                      : [agentPending, decided],
                }),
          },
          select: {
            ...fields,
            agentId: true,
            conversationId: true,
            taskId: true,
            entryKind: true,
            lease: true,
            task: { select: { leaseToken: true, grant: true } },
          },
          orderBy: { createdAt: "desc" },
          take: status === "all" ? 100 : undefined,
        }),
    kind === "agent"
      ? []
      : db.mcpGatewayApproval.findMany({
          where: {
            workspaceId: scope.id,
            deployment: {
              workspaceId: scope.id,
              workspace: workspaceAccessWhere(
                scope.actorUserId,
                gatewayPermission,
              ),
            },
            ...(gatewayPermission ? {} : { actorId: scope.actorUserId }),
            ...(status === "all"
              ? {}
              : { OR: status === "pending" ? [pending] : [pending, decided] }),
          },
          select: {
            ...fields,
            deploymentId: true,
            deployment: { select: { name: true } },
            tokenId: true,
            actorId: true,
          },
          orderBy: { createdAt: "desc" },
          take: status === "all" ? 100 : undefined,
        }),
  ]);
  const ids = rawAgents.flatMap(({ conversationId }) =>
    conversationId ? [conversationId] : [],
  );
  const conversations = ids.length
    ? await db.conversation.findMany({
        where: {
          id: { in: ids },
          externalConversation: { is: null },
          agent: { workspaceId: scope.id },
        },
        select: {
          id: true,
          agentId: true,
          title: true,
          workSession: { select: { id: true, title: true } },
        },
      })
    : [];
  const byId = new Map(conversations.map((c) => [c.id, c]));
  function dates(row: {
    createdAt: Date;
    expiresAt: Date;
    decidedAt: Date | null;
    consumedAt: Date | null;
  }) {
    return {
      createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      decidedAt: row.decidedAt?.toISOString() ?? null,
      consumedAt: row.consumedAt?.toISOString() ?? null,
    };
  }
  return [
    ...rawAgents.flatMap(({ task, lease, ...row }) => {
      const grant = task.grant as unknown as TaskGrant;
      const conversation = row.conversationId
        ? byId.get(row.conversationId)
        : null;
      if (
        !isLocalGrant(grant) ||
        grant.workspaceId !== scope.id ||
        grant.agentId !== row.agentId ||
        grant.entryPolicy?.externalAppId ||
        (row.conversationId && conversation?.agentId !== row.agentId) ||
        (status !== "all" &&
          row.status === "pending" &&
          lease !== task.leaseToken)
      )
        return [];
      return [
        {
          ...row,
          ...dates(row),
          kind: "agent" as const,
          title:
            conversation?.workSession?.title ?? conversation?.title ?? null,
          workSessionId: conversation?.workSession?.id ?? null,
        },
      ];
    }),
    ...gateways.map(({ deployment, ...row }) => ({
      ...row,
      ...dates(row),
      kind: "gateway" as const,
      title: deployment.name,
    })),
  ].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
