import "server-only";
import type { Prisma } from "@prisma/client";
import { TaskState } from "@a2a-js/sdk";
import { AgentExecutionBusyError } from "@/lib/agents/agent-execution-gate";
import {
  createConversation,
  deleteConsoleConversation,
} from "@/lib/agents/conversation-mutations";
import { AgentRevisionError } from "@/lib/agents/revisions";
import { chatMessagePath } from "@/lib/chat/branches";
import { ChatServiceError } from "@/lib/chat/shared";
import { createChatThread, deleteChatThread } from "@/lib/chat/threads";
import { db } from "@/lib/db";
import {
  cancelAgentTurn,
  resumeAgentTurn,
  startAgentTurn,
} from "./agent-target";
import {
  cancelAssistantTurn,
  resumeAssistantTurn,
  startAssistantTurn,
} from "./assistant-target";
import {
  takeDailyTurn,
  type ExternalAppPrincipal,
  type ExternalUserPrincipal,
} from "./auth";
import { ExternalAppError } from "./errors";
import { replyText, type StartedTurn } from "./events";
import { mcpIdentity, type EndUserTokens } from "./mcp-identity";

const PAGE_SIZE = 50;
export const ACTIVE_TASKS = [
  TaskState.TASK_STATE_SUBMITTED,
  TaskState.TASK_STATE_WORKING,
];

type Binding = {
  id: string;
  chatThreadId: string | null;
  conversationId: string | null;
};

/** Every read and write goes through this: the app and end user both match. */
async function ownedConversation(
  principal: ExternalUserPrincipal,
  id: string,
): Promise<Binding> {
  const binding = await db.externalAppConversation.findFirst({
    where: {
      id,
      appId: principal.appId,
      subjectHash: principal.subjectHash,
    },
    select: { id: true, chatThreadId: true, conversationId: true },
  });
  if (!binding) throw new ExternalAppError("conversation_not_found");
  return binding;
}

function onTarget<T>(
  binding: Binding,
  handlers: {
    assistant: (threadId: string) => T;
    agent: (conversationId: string) => T;
  },
): T {
  if (binding.chatThreadId) return handlers.assistant(binding.chatThreadId);
  if (binding.conversationId) return handlers.agent(binding.conversationId);
  throw new Error("External conversation has no target");
}

/** MCP connections of the target and whose account end users act as on each. */
export async function externalAppMcp(
  app: Pick<ExternalAppPrincipal, "target" | "sharedMcpIds">,
) {
  const select = {
    id: true,
    name: true,
    source: true,
    installCfg: true,
    server: { select: { name: true } },
  } as const;
  const links =
    app.target.kind === "assistant"
      ? await db.chatAssistantMcpGrant.findMany({
          where: { assistantId: app.target.id },
          orderBy: { deploymentId: "asc" },
          select: { deployment: { select } },
        })
      : await db.agentServer.findMany({
          where: { agentId: app.target.id },
          orderBy: { deploymentId: "asc" },
          select: { deployment: { select } },
        });
  return links.map(({ deployment }) => ({
    id: deployment.id,
    name: deployment.name || deployment.server?.name || deployment.id,
    identity: mcpIdentity(deployment, app.sharedMcpIds),
  }));
}

export async function createExternalConversation(
  principal: ExternalUserPrincipal,
) {
  const { scope, target } = principal;
  // The binding commits with the conversation, so it is never an ordinary one.
  const bind = async (
    tx: Prisma.TransactionClient,
    owner: { chatThreadId: string } | { conversationId: string },
  ) => {
    await tx.externalAppConversation.create({
      data: {
        appId: principal.appId,
        subjectHash: principal.subjectHash,
        ...owner,
      },
    });
  };
  let where: Prisma.ExternalAppConversationWhereUniqueInput;
  try {
    if (target.kind === "assistant") {
      const thread = await createChatThread(
        scope.actorUserId,
        target.id,
        {},
        (tx, chatThreadId) => bind(tx, { chatThreadId }),
      );
      where = { chatThreadId: thread.id };
    } else {
      const conversation = await createConversation(
        scope.id,
        target.id,
        undefined,
        undefined,
        (tx, conversationId) => bind(tx, { conversationId }),
      );
      if (!conversation) throw new ExternalAppError("target_unavailable");
      where = { conversationId: conversation.id };
    }
  } catch (error) {
    if (
      error instanceof ChatServiceError ||
      error instanceof AgentRevisionError
    )
      throw new ExternalAppError("target_unavailable");
    throw error;
  }
  const created = await db.externalAppConversation.findUniqueOrThrow({ where });
  return { id: created.id, created_at: created.createdAt.toISOString() };
}

export async function listExternalConversations(
  principal: ExternalUserPrincipal,
) {
  const rows = await db.externalAppConversation.findMany({
    where: { appId: principal.appId, subjectHash: principal.subjectHash },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    take: PAGE_SIZE,
    select: {
      id: true,
      createdAt: true,
      updatedAt: true,
      chatThread: { select: { title: true } },
      conversation: { select: { title: true } },
    },
  });
  return rows.map((row) => ({
    id: row.id,
    title: row.chatThread?.title ?? row.conversation?.title ?? null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  }));
}

type StoredMessage = {
  id: string;
  role: string;
  parts: Prisma.JsonValue;
  createdAt: Date;
};

async function activeTurnId(binding: Binding): Promise<string | null> {
  return onTarget(binding, {
    assistant: async (threadId) =>
      (
        await db.chatTurn.findFirst({
          where: { threadId, status: "pending" },
          select: { id: true },
        })
      )?.id ?? null,
    agent: async (conversationId) =>
      (
        await db.a2AEntryBinding.findFirst({
          where: {
            kind: "chat",
            sourceId: conversationId,
            lastTask: { state: { in: ACTIVE_TASKS } },
          },
          select: { lastTaskId: true },
        })
      )?.lastTaskId ?? null,
  });
}

export async function readExternalConversation(
  principal: ExternalUserPrincipal,
  id: string,
) {
  const binding = await ownedConversation(principal, id);
  const messages = await onTarget<Promise<StoredMessage[]>>(binding, {
    assistant: async (chatThreadId) => {
      const thread = await db.chatThread.findUniqueOrThrow({
        where: { id: chatThreadId },
        select: {
          activeMessageId: true,
          messages: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
        },
      });
      return chatMessagePath(thread.messages, thread.activeMessageId);
    },
    agent: (conversationId) =>
      db.message.findMany({
        where: { conversationId, supersededAt: null },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      }),
  });
  return {
    id: binding.id,
    active_turn_id: await activeTurnId(binding),
    messages: messages.flatMap((message) => {
      const text = replyText(message.parts);
      return text && ["user", "assistant"].includes(message.role)
        ? [
            {
              id: message.id,
              role: message.role,
              text,
              created_at: message.createdAt.toISOString(),
            },
          ]
        : [];
    }),
  };
}

export async function deleteExternalConversation(
  principal: ExternalUserPrincipal,
  id: string,
) {
  await removeConversation(
    principal.scope.id,
    principal.scope.actorUserId,
    principal.target.id,
    await ownedConversation(principal, id),
  );
}

/** Deletes the thread, or the Agent conversation with its sandbox and files. */
export async function removeConversation(
  workspaceId: string,
  actorId: string,
  targetId: string,
  binding: Binding,
) {
  if (await activeTurnId(binding))
    throw new ExternalAppError("conversation_busy");
  try {
    await onTarget(binding, {
      assistant: (threadId) => deleteChatThread(actorId, threadId),
      agent: async (conversationId) => {
        await deleteConsoleConversation(workspaceId, targetId, conversationId);
      },
    });
  } catch (error) {
    if (
      error instanceof AgentExecutionBusyError ||
      (error instanceof ChatServiceError && error.status === 409)
    )
      throw new ExternalAppError("conversation_busy");
    throw error;
  }
}

async function countActiveTurns(appId: string): Promise<number> {
  const [turns, conversations] = await Promise.all([
    db.chatTurn.count({
      where: {
        status: "pending",
        thread: { externalConversation: { is: { appId } } },
      },
    }),
    db.externalAppConversation.findMany({
      where: { appId, conversationId: { not: null } },
      select: { conversationId: true },
    }),
  ]);
  const ids = conversations.flatMap((row) => row.conversationId ?? []);
  return (
    turns +
    (ids.length
      ? await db.a2AEntryBinding.count({
          where: {
            kind: "chat",
            sourceId: { in: ids },
            lastTask: { state: { in: ACTIVE_TASKS } },
          },
        })
      : 0)
  );
}

export async function startExternalTurn(
  principal: ExternalUserPrincipal,
  id: string,
  input: { text: string; idempotencyKey: string; tokens: EndUserTokens },
  signal: AbortSignal,
) {
  const binding = await ownedConversation(principal, id);
  const missing = (await externalAppMcp(principal)).filter(
    (mcp) => mcp.identity === "user" && !input.tokens[mcp.id],
  );
  if (missing.length)
    throw new ExternalAppError("mcp_token_required", {
      mcp: missing.map(({ id, name }) => ({ id, name })),
    });
  // A retry of the running turn resubscribes instead of taking another slot.
  if (
    !(await activeTurnId(binding)) &&
    (await countActiveTurns(principal.appId)) >= principal.maxConcurrent
  )
    throw new ExternalAppError("concurrency_limited", {}, 5);
  await takeDailyTurn(principal);
  const turn = await onTarget<Promise<StartedTurn>>(binding, {
    assistant: (threadId) => startAssistantTurn(principal, threadId, input),
    agent: (conversationId) =>
      startAgentTurn(principal, conversationId, input, signal),
  }).catch(async (error: unknown) => {
    const refused =
      error instanceof ExternalAppError && error.code === "target_unavailable";
    throw refused && (await activeTurnId(binding))
      ? new ExternalAppError("conversation_busy")
      : error;
  });
  await db.externalAppConversation.updateMany({
    where: { id: binding.id },
    data: { updatedAt: new Date() },
  });
  return turn;
}

export async function resumeExternalTurn(
  principal: ExternalUserPrincipal,
  id: string,
  turnId: string,
  signal: AbortSignal,
) {
  const binding = await ownedConversation(principal, id);
  return onTarget(binding, {
    assistant: (threadId) => resumeAssistantTurn(principal, threadId, turnId),
    agent: (conversationId) => resumeAgentTurn(conversationId, turnId, signal),
  });
}

export async function cancelExternalTurn(
  principal: ExternalUserPrincipal,
  id: string,
  turnId: string,
): Promise<boolean> {
  const binding = await ownedConversation(principal, id);
  return onTarget(binding, {
    assistant: (threadId) => cancelAssistantTurn(principal, threadId, turnId),
    agent: (conversationId) => cancelAgentTurn(conversationId, turnId),
  });
}

/** Rechecked while a stream is open, so a disabled app stops receiving output. */
export async function externalAccessIsLive(
  principal: ExternalUserPrincipal,
  id: string,
): Promise<boolean> {
  return Boolean(
    await db.externalAppConversation.findFirst({
      where: {
        id,
        appId: principal.appId,
        subjectHash: principal.subjectHash,
        app: { status: "active", keys: { some: {} } },
      },
      select: { id: true },
    }),
  );
}
