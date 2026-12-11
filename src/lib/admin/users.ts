import "server-only";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { normalizeAdminPage } from "@/lib/admin/pagination";
import { killWorkspaceProcesses } from "@/lib/workspace/teardown";
import { writeAudit } from "@/lib/observability/audit";

const PAGE_SIZE = 25;

export async function listUsers({
  page = 1,
  q = "",
  role,
  status,
}: {
  page?: number;
  q?: string;
  role?: string;
  status?: string;
}) {
  const currentPage = normalizeAdminPage(page);
  const where: Prisma.UserWhereInput = {
    ...(q
      ? {
          OR: [
            { email: { contains: q, mode: "insensitive" } },
            { name: { contains: q, mode: "insensitive" } },
          ],
        }
      : {}),
    ...(role === "admin" || role === "user" ? { role } : {}),
    ...(status === "active" || status === "suspended" ? { status } : {}),
  };
  const skip = (currentPage - 1) * PAGE_SIZE;
  const [items, total] = await Promise.all([
    db.user.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip,
      take: PAGE_SIZE,
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        status: true,
        createdAt: true,
        _count: {
          select: { ownedWorkspaces: true, memberships: true, apiTokens: true },
        },
      },
    }),
    db.user.count({ where }),
  ]);
  return { items, total, page: currentPage, pageSize: PAGE_SIZE };
}

export async function getUserDetail(id: string) {
  const user = await db.user.findUnique({
    where: { id },
    select: {
      id: true,
      email: true,
      name: true,
      role: true,
      status: true,
      createdAt: true,
      _count: { select: { apiTokens: true } },
      ownedWorkspaces: {
        select: {
          id: true,
          slug: true,
          name: true,
          _count: {
            select: { deployments: true, agents: true, sandboxes: true },
          },
        },
      },
      memberships: {
        select: {
          role: true,
          workspace: { select: { id: true, slug: true, name: true } },
        },
      },
    },
  });
  if (!user) return null;

  const now = new Date();
  const since24h = new Date(now.getTime() - 86_400_000);
  const since7d = new Date(now.getTime() - 7 * 86_400_000);
  const since30d = new Date(now.getTime() - 30 * 86_400_000);
  const ownedWorkspaceIds = user.ownedWorkspaces.map((w) => w.id);

  const [activityRows, ownedUsageRows] = await Promise.all([
    db.$queryRaw<
      Array<{
        events7d: number;
        errors24h: number;
        lastActiveAt: Date | null;
      }>
    >(Prisma.sql`
      SELECT
        count(*) FILTER (WHERE "createdAt" >= ${since7d})::int AS "events7d",
        count(*) FILTER (WHERE "createdAt" >= ${since24h} AND (outcome IN ('error', 'timeout') OR level = 'error'))::int AS "errors24h",
        max("createdAt") AS "lastActiveAt"
      FROM "LogEvent"
      WHERE "actorId" = ${id}`),
    ownedWorkspaceIds.length
      ? db.$queryRaw<
          Array<{ turns30d: number; costUsd30d: number }>
        >(Prisma.sql`
          SELECT
            count(*)::int AS "turns30d",
            (COALESCE(SUM("costMicros"), 0) / 1000000.0)::float8 AS "costUsd30d"
          FROM "AgentUsage"
          WHERE "workspaceId" IN (${Prisma.join(ownedWorkspaceIds)})
            AND "createdAt" >= ${since30d}`)
      : Promise.resolve([{ turns30d: 0, costUsd30d: 0 }]),
  ]);

  const activity = activityRows[0] ?? {
    events7d: 0,
    errors24h: 0,
    lastActiveAt: null,
  };
  const ownedUsage = ownedUsageRows[0] ?? { turns30d: 0, costUsd30d: 0 };

  return {
    ...user,
    analytics: {
      events7d: activity.events7d,
      errors24h: activity.errors24h,
      lastActiveAt: activity.lastActiveAt,
      turns30d: ownedUsage.turns30d,
      costUsd30d: ownedUsage.costUsd30d,
    },
  };
}

function refuseSelf(actingUserId: string, userId: string) {
  if (actingUserId === userId) throw new Error("You can't change yourself.");
}

export async function setUserRole(
  actingUserId: string,
  userId: string,
  role: "user" | "admin",
) {
  refuseSelf(actingUserId, userId);
  await db.$transaction(async (tx) => {
    const before = await tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: { role: true },
    });
    await tx.user.update({ where: { id: userId }, data: { role } });
    await writeAudit(tx, {
      actorId: actingUserId,
      action: "user.role.changed",
      targetType: "user",
      targetId: userId,
      changes: { before, after: { role } },
    });
  });
}

export async function setUserStatus(
  actingUserId: string,
  userId: string,
  status: "active" | "suspended",
) {
  refuseSelf(actingUserId, userId);
  await db.$transaction(async (tx) => {
    const before = await tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: { status: true },
    });
    await tx.user.update({ where: { id: userId }, data: { status } });
    await writeAudit(tx, {
      actorId: actingUserId,
      action: "user.status.changed",
      targetType: "user",
      targetId: userId,
      changes: { before, after: { status } },
    });
  });
}

export async function deleteManagedUser(actingUserId: string, userId: string) {
  refuseSelf(actingUserId, userId);
  const workspaces = await db.workspace.findMany({
    where: { ownerId: userId },
    select: { id: true },
  });
  await writeAudit(db, {
    actorId: actingUserId,
    action: "user.delete.requested",
    targetType: "user",
    targetId: userId,
  });
  try {
    for (const ws of workspaces) await killWorkspaceProcesses(ws.id);
    await db.$transaction(async (tx) => {
      await tx.user.delete({ where: { id: userId } });
      await writeAudit(tx, {
        actorId: actingUserId,
        action: "user.deleted",
        targetType: "user",
        targetId: userId,
      });
    });
  } catch (error) {
    await writeAudit(db, {
      actorId: actingUserId,
      action: "user.delete.failed",
      targetType: "user",
      targetId: userId,
      outcome: "error",
    });
    throw error;
  }
}
