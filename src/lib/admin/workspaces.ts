import "server-only";
import { Prisma, WorkspaceStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { normalizeAdminPage } from "@/lib/admin/pagination";
import { effectiveStatusesAsync } from "@/lib/process/supervisor";
import { killWorkspaceProcesses } from "@/lib/workspace/teardown";
import { writeAudit } from "@/lib/observability/audit";

const PAGE_SIZE = 25;
const workspaceStatuses = Object.values(WorkspaceStatus);

export async function listWorkspaces({
  page = 1,
  q = "",
  owner = "",
  status,
}: {
  page?: number;
  q?: string;
  owner?: string;
  status?: string;
}) {
  const currentPage = normalizeAdminPage(page);
  const workspaceStatus = workspaceStatuses.find((value) => value === status);
  const where: Prisma.WorkspaceWhereInput = {
    ...(q
      ? {
          OR: [
            { name: { contains: q, mode: "insensitive" } },
            { slug: { contains: q, mode: "insensitive" } },
          ],
        }
      : {}),
    ...(owner
      ? {
          owner: {
            OR: [
              { id: owner },
              { email: { contains: owner, mode: "insensitive" } },
              { name: { contains: owner, mode: "insensitive" } },
            ],
          },
        }
      : {}),
    ...(workspaceStatus ? { status: workspaceStatus } : {}),
  };
  const skip = (currentPage - 1) * PAGE_SIZE;
  const [items, total] = await Promise.all([
    db.workspace.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip,
      take: PAGE_SIZE,
      select: {
        id: true,
        slug: true,
        name: true,
        status: true,
        createdAt: true,
        owner: { select: { id: true, email: true } },
        _count: { select: { members: true, deployments: true, agents: true } },
      },
    }),
    db.workspace.count({ where }),
  ]);
  return { items, total, page: currentPage, pageSize: PAGE_SIZE };
}

export async function getWorkspaceDetail(id: string) {
  const workspace = await db.workspace.findUnique({
    where: { id },
    select: {
      id: true,
      slug: true,
      name: true,
      status: true,
      createdAt: true,
      owner: { select: { id: true, email: true } },
      members: {
        select: { role: true, user: { select: { id: true, email: true } } },
      },
      deployments: {
        select: { id: true, name: true, source: true, status: true },
      },
      agents: {
        select: { id: true, name: true, runtimeKind: true, model: true },
        orderBy: { name: "asc" },
      },
      sandboxes: {
        select: { id: true, name: true, kind: true, deploymentId: true },
        orderBy: { name: "asc" },
      },
      _count: {
        select: { toolkits: true, installedSkills: true, modelProviders: true },
      },
    },
  });
  if (!workspace) return null;

  const statuses = await effectiveStatusesAsync(workspace.deployments);
  const now = new Date();
  const since24h = new Date(now.getTime() - 86_400_000);
  const since7d = new Date(now.getTime() - 7 * 86_400_000);
  const since30d = new Date(now.getTime() - 30 * 86_400_000);

  const [
    recentErrors,
    usage30dRows,
    usage7dRows,
    log24hRows,
    openFeedbackCount,
  ] = await Promise.all([
    db.logEvent.findMany({
      where: {
        workspaceId: id,
        outcome: { in: ["error", "timeout"] },
        createdAt: { gte: since24h },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 8,
      select: {
        id: true,
        message: true,
        eventName: true,
        createdAt: true,
        outcome: true,
      },
    }),
    db.$queryRaw<
      Array<{
        turns: number;
        failedTurns: number;
        costUsd: number;
        totalTokens: number;
      }>
    >(Prisma.sql`
        SELECT
          count(*)::int AS turns,
          count(*) FILTER (WHERE succeeded = false)::int AS "failedTurns",
          (COALESCE(SUM("costMicros"), 0) / 1000000.0)::float8 AS "costUsd",
          COALESCE(SUM("inputTokens" + "outputTokens" + "cacheReadTokens" + "cacheWriteTokens"), 0)::float8 AS "totalTokens"
        FROM "AgentUsage"
        WHERE "workspaceId" = ${id} AND "createdAt" >= ${since30d}`),
    db.$queryRaw<
      Array<{ turns: number; failedTurns: number; costUsd: number }>
    >(Prisma.sql`
        SELECT
          count(*)::int AS turns,
          count(*) FILTER (WHERE succeeded = false)::int AS "failedTurns",
          (COALESCE(SUM("costMicros"), 0) / 1000000.0)::float8 AS "costUsd"
        FROM "AgentUsage"
        WHERE "workspaceId" = ${id} AND "createdAt" >= ${since7d}`),
    db.$queryRaw<
      Array<{ total: number; errors: number; p95Ms: number }>
    >(Prisma.sql`
        SELECT
          count(*)::int AS total,
          count(*) FILTER (WHERE outcome IN ('error', 'timeout') OR level = 'error')::int AS errors,
          coalesce(percentile_disc(0.95) WITHIN GROUP (ORDER BY "durationMs"), 0)::int AS "p95Ms"
        FROM "LogEvent"
        WHERE "workspaceId" = ${id} AND "createdAt" >= ${since24h}`),
    db.feedback.count({
      where: { workspaceId: id, status: "open" },
    }),
  ]);

  const usage30d = usage30dRows[0] ?? {
    turns: 0,
    failedTurns: 0,
    costUsd: 0,
    totalTokens: 0,
  };
  const usage7d = usage7dRows[0] ?? { turns: 0, failedTurns: 0, costUsd: 0 };
  const logs24h = log24hRows[0] ?? { total: 0, errors: 0, p95Ms: 0 };

  return {
    ...workspace,
    recentErrors,
    analytics: {
      usage30d,
      usage7d,
      logs24h,
      openFeedbackCount,
    },
    sandboxes: workspace.sandboxes.map((sandbox) => ({
      ...sandbox,
      status: statuses.get(sandbox.deploymentId) ?? "stopped",
    })),
    deployments: workspace.deployments.map((deployment) => ({
      ...deployment,
      status: statuses.get(deployment.id) ?? deployment.status,
    })),
  };
}

export async function deleteManagedWorkspace(
  workspaceId: string,
  actorId = "system",
) {
  await writeAudit(db, {
    actorId,
    workspaceId,
    action: "workspace.delete.requested",
    targetType: "workspace",
    targetId: workspaceId,
  });
  try {
    await killWorkspaceProcesses(workspaceId);
    await db.$transaction(async (tx) => {
      await tx.workspace.delete({ where: { id: workspaceId } });
      await writeAudit(tx, {
        actorId,
        workspaceId,
        action: "workspace.deleted",
        targetType: "workspace",
        targetId: workspaceId,
      });
    });
  } catch (error) {
    await writeAudit(db, {
      actorId,
      workspaceId,
      action: "workspace.delete.failed",
      targetType: "workspace",
      targetId: workspaceId,
      outcome: "error",
    });
    throw error;
  }
}
