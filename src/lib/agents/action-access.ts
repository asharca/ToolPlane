import "server-only";
import { db } from "@/lib/db";
import type { Prisma } from "@prisma/client";
import {
  workspaceAccessWhere,
  type WorkspaceScope,
} from "@/lib/workspace/scope";
import { AgentConfigurationError } from "./agent-mutation-guards";
import type { AcpEngine } from "./acp-engine";

/** Configuration preparation can outlive the initiating membership grant. */
export function agentCreationAuthorization(
  scope: WorkspaceScope,
  acpEngine?: AcpEngine,
) {
  const where = {
    id: scope.id,
    ...workspaceAccessWhere(
      scope.actorUserId,
      acpEngine ? "agents" : scope.capability,
    ),
  };
  return async (tx: Prisma.TransactionClient) => {
    if (!(await tx.workspace.findFirst({ where, select: { id: true } })))
      throw new AgentConfigurationError("resource_binding_unavailable");
  };
}

export async function isManageableAgent(
  workspaceId: string,
  agentId: string,
  configurationActorId?: string,
): Promise<boolean> {
  const agent = await db.agent.findFirst({
    where: {
      id: agentId,
      workspaceId,
      ...(configurationActorId
        ? {
            OR: [
              { acpEngine: null },
              {
                workspace: workspaceAccessWhere(configurationActorId, "agents"),
              },
            ],
          }
        : {}),
    },
    select: {
      publicRuntimeAllocation: { select: { id: true } },
    },
  });
  return Boolean(agent && !agent.publicRuntimeAllocation);
}
