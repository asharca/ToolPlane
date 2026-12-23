import "server-only";
import { TaskState } from "@a2a-js/sdk";
import { db } from "@/lib/db";
import {
  workspaceScopeWhere,
  type WorkspaceScope,
} from "@/lib/workspace/scope";

export type ExternalAppUsageRange = "7d" | "30d";

export type ExternalAppEndUserBreakdown = {
  endUser: string;
  turns: number;
  completedTurns: number;
  failedTurns: number;
  cancelledTurns: number;
  runningTurns: number;
  avgLatencyMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  costMicros: string | null;
  costUsd: number | null;
};

export type ExternalAppDailyUsage = {
  date: string;
  turns: number;
  completedTurns: number;
  failedTurns: number;
  cancelledTurns: number;
  costMicros: string | null;
  costUsd: number | null;
};

export type ExternalAppUsageReport = {
  appId: string;
  appName: string;
  targetKind: "agent" | "assistant";
  targetName: string;
  range: ExternalAppUsageRange;
  since: string;
  turns: {
    total: number;
    completed: number;
    failed: number;
    cancelled: number;
    running: number;
    avgLatencyMs: number | null;
  };
  usage: {
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
    costMicros: string | null;
    costUsd: number | null;
  };
  byEndUser: ExternalAppEndUserBreakdown[];
  daily: ExternalAppDailyUsage[];
};

type TurnOutcome = "completed" | "failed" | "cancelled" | "running";

function mapA2AState(state: TaskState): TurnOutcome {
  if (
    state === TaskState.TASK_STATE_COMPLETED ||
    state === TaskState.TASK_STATE_INPUT_REQUIRED
  ) {
    return "completed";
  }
  if (state === TaskState.TASK_STATE_CANCELED) return "cancelled";
  if (
    state === TaskState.TASK_STATE_FAILED ||
    state === TaskState.TASK_STATE_REJECTED
  ) {
    return "failed";
  }
  return "running";
}

function mapChatTurnStatus(status: string): TurnOutcome {
  if (status === "completed" || status === "succeeded") return "completed";
  if (status === "cancelled" || status === "canceled" || status === "stopped") {
    return "cancelled";
  }
  if (status === "failed" || status === "error") return "failed";
  return "running";
}

export function parseUsageRange(
  raw: string | null,
): ExternalAppUsageRange | null {
  if (raw === null || raw === "") return "30d";
  if (raw === "7d" || raw === "30d") return raw;
  return null;
}

export async function getExternalAppUsageReport(
  scope: WorkspaceScope,
  appId: string,
  range: ExternalAppUsageRange = "30d",
): Promise<ExternalAppUsageReport | null> {
  const app = await db.externalApp.findFirst({
    where: {
      id: appId,
      workspace: workspaceScopeWhere(scope),
    },
    select: {
      id: true,
      name: true,
      agentId: true,
      assistantId: true,
      agent: { select: { name: true } },
      assistant: { select: { name: true } },
    },
  });
  if (!app) return null;

  const days = range === "7d" ? 7 : 30;
  const since = new Date();
  since.setUTCHours(0, 0, 0, 0);
  since.setUTCDate(since.getUTCDate() - (days - 1));

  const targetKind: "agent" | "assistant" = app.agentId ? "agent" : "assistant";
  const targetName = app.agent?.name ?? app.assistant?.name ?? "";

  const responses = await db.externalAppResponse.findMany({
    where: {
      appId: app.id,
      createdAt: { gte: since },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      subjectHash: true,
      turnId: true,
      createdAt: true,
    },
  });

  const turnIds = responses.flatMap((row) => (row.turnId ? [row.turnId] : []));

  const outcomeByTurnId = new Map<
    string,
    { outcome: TurnOutcome; latencyMs: number | null }
  >();
  const usageByTaskId = new Map<
    string,
    {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      costMicros: bigint;
    }
  >();

  if (targetKind === "agent" && turnIds.length > 0) {
    const [tasks, usages] = await Promise.all([
      db.a2ATask.findMany({
        where: { id: { in: turnIds } },
        select: {
          id: true,
          state: true,
          createdAt: true,
          statusAt: true,
          updatedAt: true,
        },
      }),
      db.agentUsage.findMany({
        where: {
          workspaceId: scope.id,
          taskId: { in: turnIds },
        },
        select: {
          taskId: true,
          inputTokens: true,
          outputTokens: true,
          cacheReadTokens: true,
          cacheWriteTokens: true,
          costMicros: true,
        },
      }),
    ]);

    for (const task of tasks) {
      const outcome = mapA2AState(task.state);
      const latencyMs =
        outcome === "running"
          ? null
          : Math.max(
              0,
              (task.statusAt ?? task.updatedAt).getTime() -
                task.createdAt.getTime(),
            );
      outcomeByTurnId.set(task.id, { outcome, latencyMs });
    }
    for (const u of usages) {
      usageByTaskId.set(u.taskId, {
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        cacheReadTokens: u.cacheReadTokens,
        cacheWriteTokens: u.cacheWriteTokens,
        costMicros: u.costMicros,
      });
    }
  } else if (targetKind === "assistant" && turnIds.length > 0) {
    const chatTurns = await db.chatTurn.findMany({
      where: { id: { in: turnIds } },
      select: {
        id: true,
        status: true,
        createdAt: true,
        startedAt: true,
        completedAt: true,
      },
    });
    for (const turn of chatTurns) {
      const outcome = mapChatTurnStatus(turn.status);
      const latencyMs = turn.completedAt
        ? Math.max(
            0,
            turn.completedAt.getTime() -
              (turn.startedAt ?? turn.createdAt).getTime(),
          )
        : null;
      outcomeByTurnId.set(turn.id, { outcome, latencyMs });
    }
  }

  let totalCompleted = 0;
  let totalFailed = 0;
  let totalCancelled = 0;
  let totalRunning = 0;
  let totalLatencySum = 0;
  let totalLatencyCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheWriteTokens = 0;
  let totalCostMicros = BigInt(0);

  type UserBucket = {
    endUser: string;
    turns: number;
    completedTurns: number;
    failedTurns: number;
    cancelledTurns: number;
    runningTurns: number;
    latencySum: number;
    latencyCount: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    costMicros: bigint;
  };
  const userBuckets = new Map<string, UserBucket>();

  type DayBucket = {
    date: string;
    turns: number;
    completedTurns: number;
    failedTurns: number;
    cancelledTurns: number;
    costMicros: bigint;
  };
  const dayBuckets = new Map<string, DayBucket>();

  for (const row of responses) {
    const turnInfo = row.turnId ? outcomeByTurnId.get(row.turnId) : undefined;
    const outcome: TurnOutcome = turnInfo?.outcome ?? "running";
    const latencyMs = turnInfo?.latencyMs ?? null;
    const usage =
      targetKind === "agent" && row.turnId
        ? usageByTaskId.get(row.turnId)
        : undefined;

    if (outcome === "completed") totalCompleted += 1;
    else if (outcome === "failed") totalFailed += 1;
    else if (outcome === "cancelled") totalCancelled += 1;
    else totalRunning += 1;

    if (latencyMs !== null) {
      totalLatencySum += latencyMs;
      totalLatencyCount += 1;
    }

    if (usage) {
      totalInputTokens += usage.inputTokens;
      totalOutputTokens += usage.outputTokens;
      totalCacheReadTokens += usage.cacheReadTokens;
      totalCacheWriteTokens += usage.cacheWriteTokens;
      totalCostMicros += usage.costMicros;
    }

    const userBucket = userBuckets.get(row.subjectHash) ?? {
      endUser: row.subjectHash.slice(0, 12),
      turns: 0,
      completedTurns: 0,
      failedTurns: 0,
      cancelledTurns: 0,
      runningTurns: 0,
      latencySum: 0,
      latencyCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costMicros: BigInt(0),
    };
    userBucket.turns += 1;
    if (outcome === "completed") userBucket.completedTurns += 1;
    else if (outcome === "failed") userBucket.failedTurns += 1;
    else if (outcome === "cancelled") userBucket.cancelledTurns += 1;
    else userBucket.runningTurns += 1;
    if (latencyMs !== null) {
      userBucket.latencySum += latencyMs;
      userBucket.latencyCount += 1;
    }
    if (usage) {
      userBucket.inputTokens += usage.inputTokens;
      userBucket.outputTokens += usage.outputTokens;
      userBucket.cacheReadTokens += usage.cacheReadTokens;
      userBucket.cacheWriteTokens += usage.cacheWriteTokens;
      userBucket.costMicros += usage.costMicros;
    }
    userBuckets.set(row.subjectHash, userBucket);

    const dateKey = row.createdAt.toISOString().slice(0, 10);
    const dayBucket = dayBuckets.get(dateKey) ?? {
      date: dateKey,
      turns: 0,
      completedTurns: 0,
      failedTurns: 0,
      cancelledTurns: 0,
      costMicros: BigInt(0),
    };
    dayBucket.turns += 1;
    if (outcome === "completed") dayBucket.completedTurns += 1;
    else if (outcome === "failed") dayBucket.failedTurns += 1;
    else if (outcome === "cancelled") dayBucket.cancelledTurns += 1;
    if (usage) dayBucket.costMicros += usage.costMicros;
    dayBuckets.set(dateKey, dayBucket);
  }

  const byEndUser: ExternalAppEndUserBreakdown[] = [...userBuckets.values()]
    .sort((a, b) => b.turns - a.turns || a.endUser.localeCompare(b.endUser))
    .map((bucket) => ({
      endUser: bucket.endUser,
      turns: bucket.turns,
      completedTurns: bucket.completedTurns,
      failedTurns: bucket.failedTurns,
      cancelledTurns: bucket.cancelledTurns,
      runningTurns: bucket.runningTurns,
      avgLatencyMs:
        bucket.latencyCount > 0
          ? Math.round(bucket.latencySum / bucket.latencyCount)
          : null,
      inputTokens: targetKind === "agent" ? bucket.inputTokens : null,
      outputTokens: targetKind === "agent" ? bucket.outputTokens : null,
      cacheReadTokens: targetKind === "agent" ? bucket.cacheReadTokens : null,
      cacheWriteTokens: targetKind === "agent" ? bucket.cacheWriteTokens : null,
      costMicros: targetKind === "agent" ? bucket.costMicros.toString() : null,
      costUsd:
        targetKind === "agent" ? Number(bucket.costMicros) / 1_000_000 : null,
    }));

  const daily: ExternalAppDailyUsage[] = [...dayBuckets.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((bucket) => ({
      date: bucket.date,
      turns: bucket.turns,
      completedTurns: bucket.completedTurns,
      failedTurns: bucket.failedTurns,
      cancelledTurns: bucket.cancelledTurns,
      costMicros: targetKind === "agent" ? bucket.costMicros.toString() : null,
      costUsd:
        targetKind === "agent" ? Number(bucket.costMicros) / 1_000_000 : null,
    }));

  return {
    appId: app.id,
    appName: app.name,
    targetKind,
    targetName,
    range,
    since: since.toISOString(),
    turns: {
      total: responses.length,
      completed: totalCompleted,
      failed: totalFailed,
      cancelled: totalCancelled,
      running: totalRunning,
      avgLatencyMs:
        totalLatencyCount > 0
          ? Math.round(totalLatencySum / totalLatencyCount)
          : null,
    },
    usage: {
      inputTokens: targetKind === "agent" ? totalInputTokens : null,
      outputTokens: targetKind === "agent" ? totalOutputTokens : null,
      cacheReadTokens: targetKind === "agent" ? totalCacheReadTokens : null,
      cacheWriteTokens: targetKind === "agent" ? totalCacheWriteTokens : null,
      costMicros: targetKind === "agent" ? totalCostMicros.toString() : null,
      costUsd:
        targetKind === "agent" ? Number(totalCostMicros) / 1_000_000 : null,
    },
    byEndUser,
    daily,
  };
}
