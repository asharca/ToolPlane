import "server-only";
import { db } from "@/lib/db";
import {
  type AgentSessionIdentity,
  agentSessionWorkspaceRoot,
  isFlatSessionLayout,
  newSessionWorkspaceIsFlat,
} from "./session-paths";

/**
 * The workspace root the session's next turn uses: its writable session
 * sandbox's, otherwise the root a newly provisioned sandbox will receive.
 */
export async function resolveAgentSessionWorkspaceRoot(
  input: AgentSessionIdentity & { workspaceId: string },
): Promise<string> {
  const identity = input.conversationId
    ? { conversationId: input.conversationId }
    : { a2aContextId: input.a2aContextId };
  const owner = identity.conversationId
    ? await db.conversation.findFirst({
        where: {
          id: identity.conversationId,
          agent: { workspaceId: input.workspaceId },
        },
        select: { sandboxId: true },
      })
    : await db.a2AContext.findFirst({
        where: { id: identity.a2aContextId, workspaceId: input.workspaceId },
        select: { sandboxId: true },
      });
  if (!owner) throw new Error("Conversation/context not found.");
  const sandbox = owner.sandboxId
    ? await db.sandbox.findFirst({
        where: { id: owner.sandboxId, workspaceId: input.workspaceId },
        select: { config: true },
      })
    : null;
  const config = sandbox?.config as Record<string, unknown> | null | undefined;
  if (
    config?.scope === "session" &&
    config.readOnly !== true &&
    config.migrationArchive !== true
  )
    return agentSessionWorkspaceRoot(identity, isFlatSessionLayout(config));
  const checkpoint = await db.piSessionCheckpoint.findUnique({
    where: identity.conversationId
      ? { conversationId: identity.conversationId }
      : { contextId: identity.a2aContextId },
    select: { flatWorkspace: true },
  });
  return agentSessionWorkspaceRoot(
    identity,
    newSessionWorkspaceIsFlat({ hasSandbox: Boolean(sandbox), checkpoint }),
  );
}
