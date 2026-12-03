import "server-only";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";

/**
 * The Agent's dedicated computer while "work in the computer" is on: a live
 * full-access attachment, never a revision pin, so toggling applies to every
 * session on its next turn.
 */
export async function liveAgentComputerId(
  workspaceId: string,
  agentId: string,
  client: Pick<Prisma.TransactionClient, "agent"> = db,
): Promise<string | null> {
  const agent = await client.agent.findFirst({
    where: { id: agentId, workspaceId },
    select: {
      computerSandboxId: true,
      externalSandboxes: {
        where: { access: "full", sandbox: { workspaceId } },
        select: { sandboxId: true },
      },
    },
  });
  const id = agent?.computerSandboxId;
  return id && agent.externalSandboxes.some((row) => row.sandboxId === id)
    ? id
    : null;
}
