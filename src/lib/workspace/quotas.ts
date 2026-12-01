import "server-only";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import {
  effectiveUserLimits,
  lockStorageWorkspace,
  lockUserLimits,
  userLimitOverrideFields,
} from "@/lib/storage/user-quota";
import { AGENT_QUOTA_EXCEEDED, type QuotaView } from "./quota-contract";

const ownerFields = { ...userLimitOverrideFields, role: true } as const;
const activeAgents = { retiredAt: null } as const;

export class AgentQuotaExceededError extends Error {
  readonly code = AGENT_QUOTA_EXCEEDED;

  constructor() {
    super("This workspace has reached its Agent limit.");
  }
}

/** Hold the workspace and its current owner's locks through the Agent insert. */
export async function assertAgentCapacity(
  tx: Prisma.TransactionClient,
  workspaceId: string,
): Promise<void> {
  const workspace = await lockStorageWorkspace(tx, workspaceId);
  if (!workspace) throw new Error("Workspace not found.");
  const [owner] = await lockUserLimits(tx, workspace.ownerId);
  if (!owner) throw new Error("Workspace owner not found.");
  if (owner.role === "admin") return;

  const { maxAgentsPerWorkspace } = await effectiveUserLimits(tx, owner);
  const used = await tx.agent.count({
    where: { workspaceId, ...activeAgents },
  });
  if (used >= maxAgentsPerWorkspace) throw new AgentQuotaExceededError();
}

export async function getAgentQuota(workspaceId: string): Promise<QuotaView> {
  const { owner, _count } = await db.workspace.findUniqueOrThrow({
    where: { id: workspaceId },
    select: {
      owner: { select: ownerFields },
      _count: { select: { agents: { where: activeAgents } } },
    },
  });
  const limit =
    owner.role === "admin"
      ? null
      : (await effectiveUserLimits(db, owner)).maxAgentsPerWorkspace;
  return { used: _count.agents, limit };
}

export async function getWorkspaceQuota(userId: string): Promise<QuotaView> {
  const owner = await db.user.findUniqueOrThrow({
    where: { id: userId },
    select: { ...ownerFields, _count: { select: { ownedWorkspaces: true } } },
  });
  const limit =
    owner.role === "admin"
      ? null
      : (await effectiveUserLimits(db, owner)).maxOwnedWorkspaces;
  return { used: owner._count.ownedWorkspaces, limit };
}
