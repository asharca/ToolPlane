import "server-only";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import {
  aggregateLogs,
  authorizeLogs,
  getA2aMetadata,
  getErrorGroups,
  getLogHistogram,
  logFilterSchema,
  logWhere,
} from "@/lib/observability/queries";
import { effectiveStatusesAsync } from "@/lib/process/supervisor";

export const ADMIN_OVERVIEW_RANGES = ["1h", "24h", "7d", "30d"] as const;
export type AdminOverviewRange = (typeof ADMIN_OVERVIEW_RANGES)[number];

const RANGE_CONFIG: Record<
  AdminOverviewRange,
  { hours: number; buckets: number }
> = {
  "1h": { hours: 1, buckets: 24 },
  "24h": { hours: 24, buckets: 24 },
  "7d": { hours: 168, buckets: 28 },
  "30d": { hours: 720, buckets: 30 },
};

export function parseAdminOverviewRange(
  value: string | undefined,
): AdminOverviewRange {
  return ADMIN_OVERVIEW_RANGES.find((item) => item === value) ?? "24h";
}

export type OverviewUsageSummary = {
  turns: number;
  failedTurns: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

export type OverviewUsageBucket = {
  start: string;
  end: string;
  turns: number;
  failedTurns: number;
  costUsd: number;
};

export type OverviewWorkspaceRank = {
  workspaceId: string;
  name: string;
  slug: string;
  exists: boolean;
  turns: number;
  failedTurns: number;
  costUsd: number;
  totalTokens: number;
  logErrors: number;
};

export type OverviewModelRank = {
  model: string;
  turns: number;
  failedTurns: number;
  costUsd: number;
  totalTokens: number;
};

async function aggregateAgentUsageWindow(
  since: Date,
  until: Date,
): Promise<OverviewUsageSummary> {
  const [row] = await db.$queryRaw<
    Array<{
      turns: number;
      failedTurns: number;
      costUsd: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
    }>
  >(Prisma.sql`
    SELECT
      count(*)::int AS turns,
      count(*) FILTER (WHERE succeeded = false)::int AS "failedTurns",
      (COALESCE(SUM("costMicros"), 0) / 1000000.0)::float8 AS "costUsd",
      COALESCE(SUM("inputTokens"), 0)::float8 AS "inputTokens",
      COALESCE(SUM("outputTokens"), 0)::float8 AS "outputTokens",
      COALESCE(SUM("cacheReadTokens"), 0)::float8 AS "cacheReadTokens",
      COALESCE(SUM("cacheWriteTokens"), 0)::float8 AS "cacheWriteTokens"
    FROM "AgentUsage"
    WHERE "createdAt" >= ${since} AND "createdAt" <= ${until}`);
  return (
    row ?? {
      turns: 0,
      failedTurns: 0,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    }
  );
}

async function getAgentUsageHistogram(
  since: Date,
  until: Date,
  bucketCount: number,
): Promise<OverviewUsageBucket[]> {
  const startMs = since.getTime();
  const endMs = until.getTime();
  const spanMs = Math.max(bucketCount * 1_000, endMs - startMs);
  const bucketMs = spanMs / bucketCount;
  const rows = await db.$queryRaw<
    Array<{ idx: number; turns: number; failedTurns: number; costUsd: number }>
  >(Prisma.sql`
    SELECT
      LEAST(${bucketCount - 1}, GREATEST(0, floor((extract(epoch FROM ("createdAt" - ${since})) * 1000.0) / ${bucketMs})::int)) AS idx,
      count(*)::int AS turns,
      count(*) FILTER (WHERE succeeded = false)::int AS "failedTurns",
      (COALESCE(SUM("costMicros"), 0) / 1000000.0)::float8 AS "costUsd"
    FROM "AgentUsage"
    WHERE "createdAt" >= ${since} AND "createdAt" <= ${until}
    GROUP BY 1
    ORDER BY 1 ASC`);
  const byIdx = new Map(rows.map((row) => [row.idx, row]));
  return Array.from({ length: bucketCount }, (_, idx) => {
    const bStart = Math.round(startMs + idx * bucketMs);
    const bEnd =
      idx === bucketCount - 1
        ? endMs
        : Math.round(startMs + (idx + 1) * bucketMs);
    const hit = byIdx.get(idx);
    return {
      start: new Date(bStart).toISOString(),
      end: new Date(bEnd).toISOString(),
      turns: hit?.turns ?? 0,
      failedTurns: hit?.failedTurns ?? 0,
      costUsd: hit?.costUsd ?? 0,
    };
  });
}

export async function getAdminNavBadges(adminId: string): Promise<{
  attention: number;
  openFeedback: number;
}> {
  await authorizeLogs({ adminId });
  const [openFeedback, unavailableWorkspaces, deploymentRows] =
    await Promise.all([
      db.feedback.count({ where: { status: "open" } }),
      db.workspace.count({ where: { status: "delete_failed" } }),
      db.deployment.findMany({
        where: {
          status: { in: ["running", "provisioning", "failed", "error"] },
        },
        select: { id: true, status: true },
      }),
    ]);
  const statuses = await effectiveStatusesAsync(deploymentRows);
  let abnormalDeployments = 0;
  for (const row of deploymentRows) {
    const status = statuses.get(row.id) ?? row.status;
    if (
      ["failed", "error"].includes(status) ||
      (["running", "provisioning"].includes(row.status) && status === "stopped")
    ) {
      abnormalDeployments += 1;
    }
  }
  return {
    attention: abnormalDeployments + unavailableWorkspaces,
    openFeedback,
  };
}

export async function getSystemOverview(
  adminId: string,
  range: AdminOverviewRange = "24h",
) {
  await authorizeLogs({ adminId });
  const { hours, buckets } = RANGE_CONFIG[range];
  const now = new Date();
  const windowMs = hours * 3_600_000;
  const since = new Date(now.getTime() - windowMs);
  const prevSince = new Date(since.getTime() - windowMs);
  const since7d = new Date(now.getTime() - 7 * 86_400_000);

  const mcpFilters = logFilterSchema.parse({
    domain: "mcp",
    eventName: "gateway.request",
    since,
    until: now,
  });
  const prevMcpFilters = logFilterSchema.parse({
    domain: "mcp",
    eventName: "gateway.request",
    since: prevSince,
    until: since,
  });
  const a2aFilters = logFilterSchema.parse({
    domain: "a2a",
    eventName: "a2a.request",
    direction: "inbound",
    since,
    until: now,
  });
  const prevA2aFilters = logFilterSchema.parse({
    domain: "a2a",
    eventName: "a2a.request",
    direction: "inbound",
    since: prevSince,
    until: since,
  });

  const [
    userCounts,
    workspaces,
    memberships,
    agents,
    installedSkills,
    providers,
    sandboxes,
    deploymentGroups,
    deploymentRows,
    logs,
    prevLogs,
    recentUsers,
    recentFailures,
    unavailableWorkspaces,
    a2aRequests,
    prevA2aRequests,
    requestRows,
    errorGroups,
    agentUsage,
    prevAgentUsage,
    activityHistogram,
    usageHistogram,
    topWorkspaceUsageRows,
    topWorkspaceErrorRows,
    topModelRows,
    activeWorkspaceRows,
    openFeedbackCount,
    topOpenFeedbacks,
  ] = await Promise.all([
    db.$queryRaw<
      Array<{
        users: number;
        admins: number;
        suspended: number;
        newUsers7d: number;
        newUsersInWindow: number;
      }>
    >(Prisma.sql`
      SELECT
        count(*)::int AS users,
        count(*) FILTER (WHERE role = 'admin')::int AS admins,
        count(*) FILTER (WHERE status = 'suspended')::int AS suspended,
        count(*) FILTER (WHERE "createdAt" >= ${since7d})::int AS "newUsers7d",
        count(*) FILTER (WHERE "createdAt" >= ${since})::int AS "newUsersInWindow"
      FROM "User"`),
    db.workspace.count(),
    db.membership.count(),
    db.agent.count(),
    db.installedSkill.count(),
    db.modelProvider.count(),
    db.sandbox.count(),
    db.deployment.groupBy({ by: ["status"], _count: { _all: true } }),
    db.deployment.findMany({
      where: { status: { in: ["running", "provisioning", "failed", "error"] } },
      select: {
        id: true,
        name: true,
        status: true,
        workspaceId: true,
        workspace: { select: { name: true } },
      },
    }),
    aggregateLogs(mcpFilters),
    aggregateLogs(prevMcpFilters),
    db.user.findMany({
      orderBy: { createdAt: "desc" },
      take: 6,
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        status: true,
        createdAt: true,
      },
    }),
    db.logEvent.findMany({
      where: {
        createdAt: { gte: since, lte: now },
        outcome: { in: ["error", "timeout"] },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 8,
      select: {
        id: true,
        message: true,
        eventName: true,
        createdAt: true,
        domain: true,
        outcome: true,
        workspaceId: true,
      },
    }),
    db.workspace.count({ where: { status: "delete_failed" } }),
    aggregateLogs(a2aFilters),
    aggregateLogs(prevA2aFilters),
    db.logEvent.findMany({
      where: { OR: [await logWhere(mcpFilters), await logWhere(a2aFilters)] },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 8,
      select: {
        id: true,
        createdAt: true,
        domain: true,
        rpcMethod: true,
        toolName: true,
        eventName: true,
        actorId: true,
        outcome: true,
        durationMs: true,
        attributes: true,
      },
    }),
    getErrorGroups({ adminId }, { since, until: now }),
    aggregateAgentUsageWindow(since, now),
    aggregateAgentUsageWindow(prevSince, since),
    getLogHistogram({ adminId }, { since, until: now }, buckets),
    getAgentUsageHistogram(since, now, buckets),
    db.$queryRaw<
      Array<{
        workspaceId: string;
        turns: number;
        failedTurns: number;
        costUsd: number;
        totalTokens: number;
      }>
    >(Prisma.sql`
      SELECT
        "workspaceId",
        count(*)::int AS turns,
        count(*) FILTER (WHERE succeeded = false)::int AS "failedTurns",
        (COALESCE(SUM("costMicros"), 0) / 1000000.0)::float8 AS "costUsd",
        COALESCE(SUM("inputTokens" + "outputTokens" + "cacheReadTokens" + "cacheWriteTokens"), 0)::float8 AS "totalTokens"
      FROM "AgentUsage"
      WHERE "createdAt" >= ${since} AND "createdAt" <= ${now}
      GROUP BY "workspaceId"
      ORDER BY "costUsd" DESC, turns DESC
      LIMIT 6`),
    db.$queryRaw<Array<{ workspaceId: string; errors: number }>>(Prisma.sql`
      SELECT "workspaceId", count(*)::int AS errors
      FROM "LogEvent"
      WHERE "createdAt" >= ${since} AND "createdAt" <= ${now}
        AND "workspaceId" IS NOT NULL
        AND (outcome IN ('error', 'timeout') OR level = 'error')
      GROUP BY "workspaceId"
      ORDER BY errors DESC
      LIMIT 20`),
    db.$queryRaw<OverviewModelRank[]>(Prisma.sql`
      SELECT
        COALESCE(model, 'unknown') AS model,
        count(*)::int AS turns,
        count(*) FILTER (WHERE succeeded = false)::int AS "failedTurns",
        (COALESCE(SUM("costMicros"), 0) / 1000000.0)::float8 AS "costUsd",
        COALESCE(SUM("inputTokens" + "outputTokens" + "cacheReadTokens" + "cacheWriteTokens"), 0)::float8 AS "totalTokens"
      FROM "AgentUsage"
      WHERE "createdAt" >= ${since} AND "createdAt" <= ${now}
      GROUP BY 1
      ORDER BY "costUsd" DESC, turns DESC
      LIMIT 6`),
    db.$queryRaw<Array<{ count: number }>>(Prisma.sql`
      SELECT count(DISTINCT active_ws.ws)::int AS count FROM (
        SELECT "workspaceId" AS ws FROM "LogEvent"
        WHERE "createdAt" >= ${since} AND "createdAt" <= ${now} AND "workspaceId" IS NOT NULL
        UNION
        SELECT "workspaceId" AS ws FROM "AgentUsage"
        WHERE "createdAt" >= ${since} AND "createdAt" <= ${now}
      ) active_ws
      INNER JOIN "Workspace" w ON w.id = active_ws.ws`),
    db.feedback.count({ where: { status: "open" } }),
    db.feedback.findMany({
      where: { status: "open" },
      orderBy: [{ occurrences: "desc" }, { lastSeenAt: "desc" }],
      take: 5,
      select: {
        id: true,
        title: true,
        source: true,
        category: true,
        occurrences: true,
        lastSeenAt: true,
        workspace: { select: { id: true, name: true } },
      },
    }),
  ]);
  const {
    users = 0,
    admins = 0,
    suspended = 0,
    newUsers7d = 0,
    newUsersInWindow = 0,
  } = userCounts[0] ?? {};
  const { total, errors, avgMs, p95Ms } = logs;
  const workspaceIdsToResolve = [
    ...new Set([
      ...topWorkspaceUsageRows.map((row) => row.workspaceId),
      ...(topWorkspaceUsageRows.length < 6
        ? topWorkspaceErrorRows.slice(0, 6).map((row) => row.workspaceId)
        : []),
    ]),
  ];
  const [actors, resolvedWorkspaces] = await Promise.all([
    db.user.findMany({
      where: {
        id: {
          in: requestRows.flatMap((row) => (row.actorId ? [row.actorId] : [])),
        },
      },
      select: { id: true, name: true },
    }),
    workspaceIdsToResolve.length
      ? db.workspace.findMany({
          where: { id: { in: workspaceIdsToResolve } },
          select: { id: true, name: true, slug: true },
        })
      : [],
  ]);

  const actorNames = new Map(actors.map((actor) => [actor.id, actor.name]));
  const recentRequests = requestRows.map(({ attributes, ...row }) => ({
    ...row,
    actorName: row.actorId ? (actorNames.get(row.actorId) ?? null) : null,
    clientId: getA2aMetadata(attributes)?.clientId ?? null,
  }));

  const workspaceInfo = new Map(resolvedWorkspaces.map((w) => [w.id, w]));
  const workspaceErrors = new Map(
    topWorkspaceErrorRows.map((row) => [row.workspaceId, row.errors]),
  );
  const topWorkspaces: OverviewWorkspaceRank[] = topWorkspaceUsageRows.map(
    (row) => {
      const ws = workspaceInfo.get(row.workspaceId);
      return {
        workspaceId: row.workspaceId,
        name: ws?.name ?? row.workspaceId,
        slug: ws?.slug ?? "",
        exists: Boolean(ws),
        turns: row.turns,
        failedTurns: row.failedTurns,
        costUsd: row.costUsd,
        totalTokens: row.totalTokens,
        logErrors: workspaceErrors.get(row.workspaceId) ?? 0,
      };
    },
  );
  // If fewer than 6 workspaces had AgentUsage, supplement with existing workspaces that had log errors.
  if (topWorkspaces.length < 6) {
    const seen = new Set(topWorkspaces.map((w) => w.workspaceId));
    for (const row of topWorkspaceErrorRows) {
      if (topWorkspaces.length >= 6) break;
      if (seen.has(row.workspaceId)) continue;
      const ws = workspaceInfo.get(row.workspaceId);
      if (!ws) continue;
      topWorkspaces.push({
        workspaceId: row.workspaceId,
        name: ws.name,
        slug: ws.slug,
        exists: true,
        turns: 0,
        failedTurns: 0,
        costUsd: 0,
        totalTokens: 0,
        logErrors: row.errors,
      });
    }
  }

  const deployments: Record<string, number> = Object.fromEntries(
    deploymentGroups.map((row) => [row.status, row._count._all]),
  );
  const statuses = await effectiveStatusesAsync(deploymentRows);
  const abnormalDeployments = deploymentRows.flatMap((row) => {
    const status = statuses.get(row.id) ?? row.status;
    if (status !== row.status) {
      deployments[row.status] -= 1;
      if (deployments[row.status] === 0) delete deployments[row.status];
      deployments[status] = (deployments[status] ?? 0) + 1;
    }
    return ["failed", "error"].includes(status) ||
      (["running", "provisioning"].includes(row.status) && status === "stopped")
      ? [{ ...row, status }]
      : [];
  });

  return {
    range,
    window: { since, until: now, hours },
    counts: {
      users,
      admins,
      suspended,
      newUsers7d,
      newUsersInWindow,
      workspaces,
      activeWorkspaces: activeWorkspaceRows[0]?.count ?? 0,
      memberships,
      agents,
      installedSkills,
      providers,
      sandboxes,
      deployments,
    },
    requests: {
      total,
      errors,
      avgMs,
      p95Ms,
      previousTotal: prevLogs.total,
      previousErrors: prevLogs.errors,
    },
    a2aRequests: {
      ...a2aRequests,
      previousTotal: prevA2aRequests.total,
      previousErrors: prevA2aRequests.errors,
    },
    agentUsage: {
      ...agentUsage,
      previousTurns: prevAgentUsage.turns,
      previousCostUsd: prevAgentUsage.costUsd,
    },
    activityHistogram,
    usageHistogram,
    topWorkspaces,
    topModels: topModelRows,
    recentRequests,
    recentUsers,
    errorGroups: errorGroups.slice(0, 6),
    errorGroupsWindow: { since, until: now },
    attention: {
      abnormalCount: abnormalDeployments.length,
      abnormalDeployments: abnormalDeployments.slice(0, 8),
      recentFailures,
      unavailableWorkspaces,
      openFeedbackCount,
      topOpenFeedbacks,
    },
  };
}
