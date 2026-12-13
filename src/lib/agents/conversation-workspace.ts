import "server-only";
import { db } from "@/lib/db";
import { findAgentConversationSandbox } from "@/lib/agents/conversation-sandbox";
import { effectiveStatus } from "@/lib/process/supervisor";

/** The sandbox fields the Work page's file, terminal and screen panels read. */
export function conversationSandboxView(
  sandbox: {
    id: string;
    name: string;
    kind: string;
    deploymentId: string;
    deployment: { status: string };
  },
  readOnly: boolean,
) {
  return {
    id: sandbox.id,
    name: sandbox.name,
    kind: sandbox.kind,
    deploymentId: sandbox.deploymentId,
    status: sandbox.deployment.status,
    readOnly,
    running:
      effectiveStatus(sandbox.deploymentId, sandbox.deployment.status) ===
      "running",
  };
}

/** Read-only: opening Files must not provision a conversation workspace. */
export async function getConversationWorkspaceSandbox(input: {
  workspaceId: string;
  agentId: string;
  conversationId: string;
}) {
  const conversation = await db.conversation.findFirst({
    where: {
      id: input.conversationId,
      agentId: input.agentId,
      agent: { workspaceId: input.workspaceId },
    },
    select: { sandboxId: true, title: true },
  });
  if (!conversation?.sandboxId) return null;
  const mapping = await findAgentConversationSandbox(input);
  if (!mapping) return null;
  const sandbox = await db.sandbox.findFirst({
    where: {
      id: mapping.sandboxId,
      workspaceId: input.workspaceId,
      deploymentId: mapping.deploymentId,
    },
    select: {
      id: true,
      name: true,
      kind: true,
      deploymentId: true,
      deployment: { select: { status: true } },
    },
  });
  return sandbox
    ? {
        ...sandbox,
        name: conversation.title ?? sandbox.name,
        readOnly: mapping.readOnly === true,
      }
    : null;
}
