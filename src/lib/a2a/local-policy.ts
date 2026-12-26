import "server-only";
import { workspaceAccessWhere } from "@/lib/workspace/scope";
import { createHash } from "node:crypto";
import type { A2ATask, Prisma } from "@prisma/client";
import { TaskState } from "@a2a-js/sdk";
import {
  TaskNotFoundError,
  UnsupportedOperationError,
} from "@a2a-js/sdk/errors";
import { db } from "@/lib/db";
import { requireAgentRevision } from "@/lib/agents/revisions";
import { ORDINARY_AGENT_FILTER } from "@/lib/agents/queries";
import { A2A_LIMITS } from "./model";
import {
  A2A_SCOPES,
  isLocalGrant,
  type LocalA2AGrant,
  type TaskGrant,
} from "./principal";
import {
  collaborationPolicy,
  CollaborationApprovalRequiredError,
} from "./collaboration-policy";

export const LOCAL_LIMITS = {
  depth: 3,
  tasksPerRoot: 16,
  resumes: 16,
  queuedPerWorkspace: 16,
  tasksPerOwner: 256,
  requestBytes: 65_536,
} as const;
type Database = Prisma.TransactionClient;
const missing = () => new TaskNotFoundError();
export function localOwnerKey(...values: string[]) {
  return createHash("sha256")
    .update(JSON.stringify(["toolplane:a2a:local:v1", ...values]))
    .digest("hex");
}
export function localEntryOwnerKey(
  workspaceId: string,
  agentId: string,
  actorId: string,
  entry: NonNullable<LocalA2AGrant["entryPolicy"]>,
) {
  return localOwnerKey(
    "entry",
    workspaceId,
    agentId,
    actorId,
    entry.kind,
    entry.sourceId,
    ...(entry.conversationId ? [entry.conversationId] : []),
  );
}
export async function assertLocalActor(
  tx: Database,
  workspaceId: string,
  actorId: string,
) {
  const [workspaceCount, userCount] = await Promise.all([
    tx.workspace.count({
      where: {
        id: workspaceId,
        owner: { status: "active" },
        ...workspaceAccessWhere(actorId),
      },
    }),
    tx.user.count({ where: { id: actorId, status: "active" } }),
  ]);
  if (!workspaceCount || !userCount) throw missing();
}
export type LocalTargetReason =
  | "SUBAGENT_RUNTIME_UNAVAILABLE"
  | "SUBAGENT_SANDBOX_REQUIRED"
  | "SUBAGENT_MODEL_REQUIRED"
  | "SUBAGENT_REVISION_OUTDATED"
  | "A2A_INBOUND_DISABLED";
const reasons = new WeakMap<TaskNotFoundError, LocalTargetReason>();
/** Same opaque A2A error on the wire; the reason is only for authorized configuration views. */
function unavailable(reason: LocalTargetReason) {
  const error = new TaskNotFoundError();
  reasons.set(error, reason);
  return error;
}
export function localTargetReason(error: unknown) {
  return error instanceof TaskNotFoundError ? reasons.get(error) : undefined;
}
/**
 * Hash configured capabilities. Direct ingress needs the target's inbound opt-in;
 * delegation is authorized by the caller's reviewed parent-child edge instead,
 * which callers must check separately (childGrant / assertLocalGrant).
 */
export async function localTarget(
  tx: Database,
  workspaceId: string,
  agentId: string,
  entry?: LocalA2AGrant["entryPolicy"] | "delegation",
  revisionId?: string,
) {
  if (entry && entry !== "delegation" && entry.sourceAgentId !== agentId)
    throw missing();
  const agent = await tx.agent.findFirst({
    where: {
      ...ORDINARY_AGENT_FILTER,
      id: agentId,
      workspaceId,
    },
    select: {
      id: true,
      name: true,
      runtimeKind: true,
      a2aInboundEnabled: true,
      a2aOutboundEnabled: true,
      sandboxes: {
        select: {
          sandboxId: true,
          sandbox: {
            select: {
              workspaceId: true,
              kind: true,
              network: true,
            },
          },
        },
      },
      skills: {
        orderBy: { installedSkillId: "asc" },
        select: { installedSkillId: true },
      },
      subAgents: { orderBy: { childId: "asc" }, select: { childId: true } },
    },
  });
  if (agent?.runtimeKind !== "pi-sdk")
    throw unavailable("SUBAGENT_RUNTIME_UNAVAILABLE");
  if (!entry && !agent.a2aInboundEnabled)
    throw unavailable("A2A_INBOUND_DISABLED");
  if (
    agent.sandboxes.length !== 1 ||
    agent.sandboxes[0].sandbox.workspaceId !== workspaceId ||
    agent.sandboxes[0].sandbox.kind !== "docker" ||
    agent.sandboxes[0].sandbox.network === "none"
  )
    throw unavailable("SUBAGENT_SANDBOX_REQUIRED");
  const revision = await requireAgentRevision(tx, agentId, revisionId);
  const config = revision.config;
  if (!entry && !config.a2a.inboundEnabled)
    throw unavailable("A2A_INBOUND_DISABLED");
  const sandbox = agent.sandboxes[0];
  if (!config.providerId || !config.model)
    throw unavailable("SUBAGENT_MODEL_REQUIRED");
  // A pending draft selection is not a revocation of the published provider.
  const provider = await tx.modelProvider.findFirst({
    where: { id: config.providerId, workspaceId },
    select: { apiKey: true },
  });
  if (!provider?.apiKey.trim()) throw unavailable("SUBAGENT_MODEL_REQUIRED");
  if (sandbox.sandboxId !== config.sandboxTemplateId)
    throw unavailable("SUBAGENT_REVISION_OUTDATED");
  const skills = config.skills
    .filter((skill) =>
      agent.skills.some(
        (link) => link.installedSkillId === skill.installedSkillId,
      ),
    )
    .map((skill) => skill.installedSkillId);
  const binding = createHash("sha256")
    .update(JSON.stringify([agent.id, revision.id]))
    .digest("hex");
  return {
    id: agent.id,
    name: agent.name,
    binding,
    agentRevisionId: revision.id,
    acpEngine: config.acpEngine,
    acpEngineVersion: config.acpEngineVersion,
    // The pinned revision's limit, or the system default.
    timeoutSeconds: config.taskTimeoutSeconds ?? A2A_LIMITS.deadlineSeconds,
    sandboxId: agent.sandboxes[0].sandboxId,
    providerId: config.providerId,
    targets:
      config.a2a.outboundEnabled && agent.a2aOutboundEnabled
        ? config.a2a.policy.targets
            .filter((target) => target.kind === "local")
            .map((target) => target.targetId)
            .filter((id) => agent.subAgents.some((link) => link.childId === id))
        : [],
    capabilityIds: skills,
  };
}
/** Recheck ancestor policies against final depth, including any remote leaf. */
export async function assertLocalGrant(
  grant: LocalA2AGrant,
  tx: Database = db,
  delegationDepth = grant.ancestorTaskIds.length,
) {
  if (
    grant.expiresAt <= Date.now() ||
    !Number.isSafeInteger(delegationDepth) ||
    delegationDepth < grant.ancestorTaskIds.length ||
    delegationDepth > LOCAL_LIMITS.depth ||
    grant.ancestorTaskIds.length !== grant.ancestorAgentIds.length
  )
    throw missing();
  if (
    grant.entryPolicy &&
    grant.ancestorTaskIds.length === 0 &&
    grant.ownerKey !==
      localEntryOwnerKey(
        grant.workspaceId,
        grant.agentId,
        grant.actorId,
        grant.entryPolicy,
      ) &&
    grant.ownerKey !==
      localOwnerKey(grant.workspaceId, grant.agentId, grant.actorId)
  )
    throw missing();
  await assertLocalActor(tx, grant.workspaceId, grant.actorId);
  if (!grant.agentRevisionId) throw missing();
  if (grant.entryPolicy)
    await (
      await import("@/lib/agents/execution/entry-policy")
    ).assertEntryPolicy(tx, grant);
  const entry =
    grant.ancestorTaskIds.length === 0 ? grant.entryPolicy : "delegation";
  if (
    (
      await localTarget(
        tx,
        grant.workspaceId,
        grant.agentId,
        entry,
        grant.agentRevisionId,
      )
    ).binding !== grant.targetBinding
  )
    throw missing();
  for (let index = 0; index < grant.ancestorTaskIds.length; index++) {
    const ancestor = await tx.a2ATask.findUnique({
      where: { id: grant.ancestorTaskIds[index] },
      select: {
        id: true,
        grant: true,
        cancelRequestedAt: true,
        deadlineAt: true,
        state: true,
      },
    });
    if (
      !ancestor ||
      ancestor.cancelRequestedAt ||
      ancestor.deadlineAt <= new Date() ||
      [
        TaskState.TASK_STATE_FAILED,
        TaskState.TASK_STATE_REJECTED,
        TaskState.TASK_STATE_CANCELED,
      ].includes(ancestor.state)
    )
      throw missing();
    const authority = ancestor.grant as unknown as TaskGrant;
    if (
      !isLocalGrant(authority) ||
      authority.workspaceId !== grant.workspaceId ||
      authority.actorId !== grant.actorId ||
      authority.agentId !== grant.ancestorAgentIds[index]
    )
      throw missing();
    const current = await localTarget(
      tx,
      grant.workspaceId,
      authority.agentId,
      authority.ancestorTaskIds.length === 0
        ? authority.entryPolicy
        : "delegation",
      authority.agentRevisionId,
    );
    const next = grant.ancestorAgentIds[index + 1] ?? grant.agentId;
    const policy = await collaborationPolicy(
      tx,
      grant.workspaceId,
      authority.agentId,
      "local",
      next,
      ancestor.id,
    );
    if (delegationDepth > policy.maxDepth) throw missing();
    if (
      current.binding !== authority.targetBinding ||
      !current.targets.includes(next)
    )
      throw missing();
  }
}
export async function createLocalRootGrant(
  workspaceId: string,
  agentId: string,
  actorId: string,
): Promise<LocalA2AGrant> {
  await assertLocalActor(db, workspaceId, actorId);
  const target = await localTarget(db, workspaceId, agentId);
  return {
    kind: "local",
    workspaceId,
    agentId,
    actorId,
    agentRevisionId: target.agentRevisionId,
    targetBinding: target.binding,
    ownerKey: localOwnerKey(workspaceId, agentId, actorId),
    expiresAt: Date.now() + target.timeoutSeconds * 1000,
    scopes: [...A2A_SCOPES],
    maxConcurrent: 4,
    timeoutSeconds: target.timeoutSeconds,
    retentionDays: 7,
    ancestorTaskIds: [],
    ancestorAgentIds: [],
  };
}
/** Ordinary ingress is bound to its live source, not the A2A opt-in switch. */
export async function createLocalEntryGrant(
  tx: Database,
  workspaceId: string,
  agentId: string,
  actorId: string,
  entry: NonNullable<LocalA2AGrant["entryPolicy"]>,
): Promise<LocalA2AGrant> {
  await assertLocalActor(tx, workspaceId, actorId);
  const owner =
    entry.kind === "work"
      ? await tx.workSession.findFirst({
          where: { id: entry.sourceId, agentId, workspaceId },
          select: { agentRevisionId: true, legacyRevisionUnresolved: true },
        })
      : await tx.conversation.findFirst({
          where: {
            id: entry.conversationId ?? entry.sourceId,
            agentId,
            agent: { workspaceId },
          },
          select: { agentRevisionId: true, legacyRevisionUnresolved: true },
        });
  if (!owner?.agentRevisionId || owner.legacyRevisionUnresolved)
    throw missing();
  const target = await localTarget(
    tx,
    workspaceId,
    agentId,
    entry,
    owner.agentRevisionId,
  );
  return {
    kind: "local",
    workspaceId,
    agentId,
    actorId,
    agentRevisionId: target.agentRevisionId,
    entryPolicy: entry,
    targetBinding: target.binding,
    ownerKey: localEntryOwnerKey(workspaceId, agentId, actorId, entry),
    expiresAt: Date.now() + target.timeoutSeconds * 1000,
    scopes: [...A2A_SCOPES],
    maxConcurrent: 4,
    timeoutSeconds: target.timeoutSeconds,
    retentionDays: 7,
    ancestorTaskIds: [],
    ancestorAgentIds: [],
  };
}
export async function childGrant(
  parentId: string,
  lease: string,
  targetId: string,
): Promise<LocalA2AGrant> {
  const parent = await db.a2ATask.findUnique({ where: { id: parentId } });
  if (
    !parent ||
    parent.state !== TaskState.TASK_STATE_WORKING ||
    parent.phase !== "executing" ||
    parent.leaseToken !== lease ||
    parent.cancelRequestedAt
  )
    throw missing();
  return delegationGrant(db, parent, targetId);
}

/** Lease-backed runtime delegation and explicit console handoff share the same edge checks. */
export async function delegationGrant(
  tx: Database,
  parent: Pick<A2ATask, "id" | "grant" | "rootTaskId" | "deadlineAt">,
  targetId: string,
): Promise<LocalA2AGrant> {
  const authority = parent.grant as unknown as TaskGrant;
  if (!isLocalGrant(authority)) throw missing();
  await assertLocalGrant(authority, tx);
  const caller = await localTarget(
    tx,
    authority.workspaceId,
    authority.agentId,
    authority.ancestorTaskIds.length === 0
      ? authority.entryPolicy
      : "delegation",
    authority.agentRevisionId,
  );
  const { chain, target, policy } = await delegationTarget(
    tx,
    parent.id,
    authority,
    caller.targets,
    targetId,
  );
  return {
    ...authority,
    modelOverride: undefined,
    agentId: targetId,
    agentRevisionId: target.agentRevisionId,
    timeoutSeconds: Math.min(
      authority.timeoutSeconds,
      target.timeoutSeconds,
      policy.timeoutSeconds,
    ),
    maxConcurrent: Math.min(authority.maxConcurrent, policy.maxConcurrent),
    targetBinding: target.binding,
    parentTaskId: parent.id,
    rootTaskId: parent.rootTaskId ?? parent.id,
    ancestorTaskIds: [...authority.ancestorTaskIds, parent.id],
    ancestorAgentIds: chain,
    ownerKey: localOwnerKey(
      authority.workspaceId,
      parent.id,
      targetId,
      authority.actorId,
    ),
    expiresAt: Math.min(authority.expiresAt, parent.deadlineAt.getTime()),
  };
}

export async function delegationTarget(
  tx: Database,
  parentId: string,
  authority: LocalA2AGrant,
  targets: readonly string[],
  targetId: string,
) {
  const chain = [...authority.ancestorAgentIds, authority.agentId];
  if (chain.includes(targetId) || chain.length > LOCAL_LIMITS.depth)
    throw new UnsupportedOperationError("Delegation cycle or depth limit.");
  if (!targets.includes(targetId)) throw missing();
  const policy = await collaborationPolicy(
    tx,
    authority.workspaceId,
    authority.agentId,
    "local",
    targetId,
    parentId,
  );
  if (chain.length > policy.maxDepth)
    throw new CollaborationApprovalRequiredError(
      "Approved delegation depth exceeded.",
    );
  const target = await localTarget(
    tx,
    authority.workspaceId,
    targetId,
    "delegation",
  );
  if (target.capabilityIds.some((id) => !policy.capabilityIds.includes(id)))
    throw new CollaborationApprovalRequiredError(
      "Target capabilities exceed the approved policy.",
    );
  return { chain, target, policy };
}
