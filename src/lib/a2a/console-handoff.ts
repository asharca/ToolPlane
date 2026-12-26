import "server-only";
import { Task, TaskState } from "@a2a-js/sdk";
import {
  TaskNotFoundError,
  UnsupportedOperationError,
} from "@a2a-js/sdk/errors";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { AgentRevisionError } from "@/lib/agents/revisions";
import type { AcpEngine } from "@/lib/agents/acp-engine";
import { assertAgentBudget } from "@/lib/agents/usage";
import { wakeAgentWorker } from "@/lib/agents/execution/worker";
import { getConsoleTaskTree } from "./console-tasks";
import type { ConsoleActor } from "./console-service";
import {
  handoffOutputs,
  handoffRequest,
  type HandoffInput,
} from "./handoff-parts";
import {
  assertLocalGrant,
  delegationGrant,
  delegationTarget,
  localTarget,
  LOCAL_LIMITS,
} from "./local-policy";
import { isLocalGrant, permits, type TaskGrant } from "./principal";
import { submitTaskInTransaction } from "./store";

async function source(
  tx: Prisma.TransactionClient,
  ctx: ConsoleActor,
  rootTaskId: string,
  taskId: string,
) {
  const parent = await tx.a2ATask.findFirst({
    where: {
      id: taskId,
      rootTaskId,
      executionBackend: "pi-sdk",
      state: TaskState.TASK_STATE_COMPLETED,
      cancelRequestedAt: null,
      deadlineAt: { gt: new Date() },
      context: {
        workspaceId: ctx.workspaceId,
        targetKind: "local",
        legacyRevisionUnresolved: false,
        expiresAt: { gt: new Date() },
      },
    },
    select: {
      id: true,
      grant: true,
      rootTaskId: true,
      deadlineAt: true,
      snapshot: true,
      context: {
        select: { agentRevisionId: true, agentId: true, ownerKey: true },
      },
    },
  });
  if (!parent) throw new TaskNotFoundError();
  const grant = parent.grant as unknown as TaskGrant;
  if (
    !isLocalGrant(grant) ||
    grant.workspaceId !== ctx.workspaceId ||
    grant.actorId !== ctx.actorId ||
    grant.agentId !== parent.context.agentId ||
    grant.agentRevisionId !== parent.context.agentRevisionId ||
    grant.ownerKey !== parent.context.ownerKey ||
    (grant.ancestorAgentIds[0] ?? grant.agentId) !== ctx.agentId ||
    grant.ancestorTaskIds.length >= LOCAL_LIMITS.depth ||
    !permits(grant, "send") ||
    !permits(grant, "read") ||
    grant.entryPolicy?.externalAppId ||
    grant.entryPolicy?.scopedTokenId ||
    (grant.entryPolicy && !["work", "chat"].includes(grant.entryPolicy.kind))
  )
    throw new TaskNotFoundError();
  return { parent, grant };
}

export type HandoffOptions = {
  targets: Array<{
    id: string;
    name: string;
    revisionId: string;
    acpEngine?: AcpEngine;
    acpEngineVersion?: string;
  }>;
  outputs: Array<{ key: string; label: string }>;
};

export async function getHandoffOptions(
  ctx: ConsoleActor,
  rootTaskId: string,
  taskId: string,
): Promise<HandoffOptions> {
  await getConsoleTaskTree(ctx, rootTaskId, taskId);
  const { parent, grant } = await source(db, ctx, rootTaskId, taskId);
  await assertLocalGrant(grant);
  const caller = await localTarget(
    db,
    ctx.workspaceId,
    grant.agentId,
    grant.ancestorTaskIds.length ? "delegation" : grant.entryPolicy,
    grant.agentRevisionId,
  );
  const targets = [];
  for (const id of caller.targets) {
    try {
      const { target } = await delegationTarget(
        db,
        parent.id,
        grant,
        caller.targets,
        id,
      );
      targets.push({
        id,
        name: target.name,
        revisionId: target.agentRevisionId,
        acpEngine: target.acpEngine,
        acpEngineVersion: target.acpEngineVersion,
      });
    } catch (error) {
      if (
        !(
          error instanceof TaskNotFoundError ||
          error instanceof AgentRevisionError ||
          error instanceof UnsupportedOperationError
        )
      )
        throw error;
    }
  }
  return {
    targets,
    outputs: Array.from(
      handoffOutputs(Task.fromJSON(parent.snapshot)),
      ([key, output]) => ({ key, label: output.label }),
    ),
  };
}

export async function submitHandoff(ctx: ConsoleActor, input: HandoffInput) {
  const { rootTaskId, taskId, targetId, targetRevisionId } = input;
  await getConsoleTaskTree(ctx, rootTaskId, taskId);
  const row = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id=${ctx.workspaceId} FOR UPDATE`;
    const { parent } = await source(tx, ctx, rootTaskId, taskId);
    const grant = await delegationGrant(tx, parent, targetId);
    // Never silently send to a different revision/engine than the user reviewed.
    if (grant.agentRevisionId !== targetRevisionId)
      throw new TaskNotFoundError();
    await assertAgentBudget(tx, targetId);
    return submitTaskInTransaction(
      tx,
      grant,
      handoffRequest(Task.fromJSON(parent.snapshot), input),
      { handoffActorId: ctx.actorId },
    );
  });
  wakeAgentWorker();
  return { taskId: row.id, agentId: targetId };
}
