import "server-only";
import type { Prisma } from "@prisma/client";
import { TaskState } from "@a2a-js/sdk";
import type {
  Conversation,
  ConversationDeletedResource,
} from "openai/resources/conversations/conversations";
import type { ConversationItem } from "openai/resources/conversations/items";
import { AgentExecutionBusyError } from "@/lib/agents/agent-execution-gate";
import {
  createConversation,
  deleteConsoleConversation,
} from "@/lib/agents/conversation-mutations";
import { AgentRevisionError } from "@/lib/agents/revisions";
import { deleteWorkspaceAttachmentFile } from "@/lib/attachments/storage";
import { chatMessagePath } from "@/lib/chat/branches";
import { ChatServiceError } from "@/lib/chat/shared";
import { createChatThread, deleteChatThread } from "@/lib/chat/threads";
import { db } from "@/lib/db";
import { logSystemEvent } from "@/lib/observability/system";
import type { ExternalUserPrincipal } from "./auth";
import { ExternalAppError } from "./errors";
import { replyFiles, replyText } from "./events";
import { internalId, publicId, unixSeconds } from "./protocol";

export const ACTIVE_TASKS = [
  TaskState.TASK_STATE_SUBMITTED,
  TaskState.TASK_STATE_WORKING,
];

export type ConversationBinding = {
  id: string;
  chatThreadId: string | null;
  conversationId: string | null;
};

/** Every read and write goes through this: the app and end user both match. */
export async function ownedConversation(
  principal: ExternalUserPrincipal,
  id: string,
) {
  const binding = await db.externalAppConversation.findFirst({
    where: {
      id: internalId("conversation", id) ?? "",
      appId: principal.appId,
      subjectHash: principal.subjectHash,
    },
  });
  if (!binding) throw new ExternalAppError("conversation_not_found");
  return binding;
}

export function onTarget<T>(
  binding: ConversationBinding,
  handlers: {
    assistant: (threadId: string) => T;
    agent: (conversationId: string) => T;
  },
): T {
  if (binding.chatThreadId) return handlers.assistant(binding.chatThreadId);
  if (binding.conversationId) return handlers.agent(binding.conversationId);
  throw new Error("External conversation has no target");
}

function conversationObject(row: {
  id: string;
  createdAt: Date;
  metadata: Prisma.JsonValue;
}): Conversation {
  return {
    id: publicId("conversation", row.id),
    object: "conversation",
    created_at: unixSeconds(row.createdAt),
    metadata: row.metadata,
  };
}

export async function bindConversation(
  principal: ExternalUserPrincipal,
  metadata: Record<string, string> = {},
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
        widgetPublicId:
          principal.auth.kind === "widget" ? principal.auth.publicId : null,
        metadata,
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
  return db.externalAppConversation.findUniqueOrThrow({ where });
}

export async function createExternalConversation(
  principal: ExternalUserPrincipal,
  metadata: Record<string, string> | undefined,
): Promise<Conversation> {
  return conversationObject(await bindConversation(principal, metadata));
}

export async function readExternalConversation(
  principal: ExternalUserPrincipal,
  id: string,
): Promise<Conversation> {
  return conversationObject(await ownedConversation(principal, id));
}

export async function updateExternalConversation(
  principal: ExternalUserPrincipal,
  id: string,
  metadata: Record<string, string>,
): Promise<Conversation> {
  const binding = await ownedConversation(principal, id);
  return conversationObject(
    await db.externalAppConversation.update({
      where: { id: binding.id },
      data: { metadata },
    }),
  );
}

type StoredMessage = { id: string; role: string; parts: Prisma.JsonValue };

/** Messages in order, oldest first. */
export async function listConversationItems(
  principal: ExternalUserPrincipal,
  id: string,
): Promise<ConversationItem[]> {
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
  return messages.flatMap((message): ConversationItem[] => {
    const text = replyText(message.parts);
    const files = replyFiles(message.parts);
    if (!text && !files.length) return [];
    const item = {
      id: `msg_${message.id}`,
      type: "message",
      status: "completed",
    } as const;
    if (message.role === "user")
      return [
        {
          ...item,
          role: "user",
          content: [
            ...(text ? [{ type: "input_text" as const, text }] : []),
            ...files.map((file) => ({
              type: "input_file" as const,
              file_id: publicId("file", file.id),
              filename: file.name,
            })),
          ],
        },
      ];
    if (message.role !== "assistant") return [];
    return [
      {
        ...item,
        role: "assistant",
        content: [
          {
            type: "output_text",
            text,
            annotations: files.map((file) => ({
              type: "file_path" as const,
              file_id: publicId("file", file.id),
              index: text.length,
            })),
          },
        ],
      } as ConversationItem,
    ];
  });
}

export async function hasActiveTurn(
  binding: ConversationBinding,
): Promise<boolean> {
  const active = await onTarget(binding, {
    assistant: (threadId) =>
      db.chatTurn.count({ where: { threadId, status: "pending" } }),
    agent: (conversationId) =>
      db.a2AEntryBinding.count({
        where: {
          kind: "chat",
          sourceId: conversationId,
          lastTask: { state: { in: ACTIVE_TASKS } },
        },
      }),
  });
  return active > 0;
}

export async function countActiveTurns(
  appId: string,
  options: { widgetOnly?: boolean } = {},
): Promise<number> {
  const widgetFilter = options.widgetOnly
    ? { widgetPublicId: { not: null } }
    : {};
  const [turns, conversations] = await Promise.all([
    db.chatTurn.count({
      where: {
        status: "pending",
        thread: { externalConversation: { is: { appId, ...widgetFilter } } },
      },
    }),
    db.externalAppConversation.findMany({
      where: { appId, conversationId: { not: null }, ...widgetFilter },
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

export function countActiveWidgetTurns(appId: string): Promise<number> {
  return countActiveTurns(appId, { widgetOnly: true });
}

export async function deleteExternalConversation(
  principal: ExternalUserPrincipal,
  id: string,
): Promise<ConversationDeletedResource> {
  await removeConversation(
    principal.scope.id,
    principal.scope.actorUserId,
    principal.target.id,
    await ownedConversation(principal, id),
  );
  return { id, object: "conversation.deleted", deleted: true };
}

/** Deletes the thread, or the Agent conversation with its sandbox, and their files. */
export async function removeConversation(
  workspaceId: string,
  actorId: string,
  targetId: string,
  binding: ConversationBinding,
) {
  if (await hasActiveTurn(binding))
    throw new ExternalAppError("conversation_busy");
  const files = await db.workspaceAttachment.findMany({
    where: onTarget<Prisma.WorkspaceAttachmentWhereInput>(binding, {
      assistant: (chatThreadId) => ({ chatThreadId }),
      agent: (conversationId) => ({ conversationId }),
    }),
    select: { workspaceId: true, storagePath: true },
  });
  try {
    await onTarget(binding, {
      assistant: (threadId) =>
        deleteChatThread(actorId, threadId, { allowExternal: true }),
      agent: async (conversationId) => {
        await deleteConsoleConversation(workspaceId, targetId, conversationId, {
          allowExternal: true,
        });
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
  // The rows went with the conversation; their stored objects do not.
  await Promise.all(
    files.map((file) =>
      deleteWorkspaceAttachmentFile(file.workspaceId, file.storagePath).catch(
        (error: unknown) =>
          logSystemEvent("attachments.storage.cleanup_failed", {
            error,
            level: "warn",
            workspaceId,
          }),
      ),
    ),
  );
}

/** Rechecked while a stream is open, so a disabled app stops receiving output. */
export async function externalAccessIsLive(
  principal: ExternalUserPrincipal,
  bindingId: string,
): Promise<boolean> {
  return Boolean(
    await db.externalAppConversation.count({
      where: {
        id: bindingId,
        appId: principal.appId,
        subjectHash: principal.subjectHash,
        app:
          principal.auth.kind === "widget"
            ? {
                status: "active",
                widgetEnabled: true,
                widgetPublicId: principal.auth.publicId,
              }
            : { status: "active", keys: { some: {} } },
      },
    }),
  );
}
