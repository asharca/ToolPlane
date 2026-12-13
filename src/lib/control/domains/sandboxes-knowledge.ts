import "server-only";
import { z } from "zod";
import { db } from "@/lib/db";
import { workspaceScopeWhere } from "@/lib/workspace/scope";
import {
  effectiveStatus,
  killProcess,
  restartProcess,
  startProcess,
  stopProcess,
} from "@/lib/process/supervisor";
import { resolveSpawnSpec } from "@/lib/process/spawn-spec";
import { indexKnowledgeText, searchKnowledgeBases } from "@/lib/knowledge";
import { KnowledgeError } from "@/lib/knowledge/errors";
import {
  createChatAssistant,
  deleteChatAssistant,
  listChatAssistantsForWorkspace,
  updateChatAssistant,
} from "@/lib/chat/assistants";
import {
  CreateChatAssistantSchema,
  UpdateChatAssistantSchema,
} from "@/lib/chat/schemas";
import { ChatServiceError } from "@/lib/chat/shared";
import {
  ControlError,
  defineControlOperation,
  EmptyInputSchema,
  IdListSchema,
  IdSchema,
} from "../types";

const SandboxIdInput = z.object({ sandboxId: IdSchema }).strict();

const RenameSandboxInput = z
  .object({
    sandboxId: IdSchema,
    name: z.string().trim().min(1).max(80),
  })
  .strict();

const SandboxLifecycleInput = z
  .object({
    sandboxId: IdSchema,
    action: z.enum(["start", "stop", "restart"]),
  })
  .strict();

const KnowledgeIdInput = z.object({ knowledgeBaseId: IdSchema }).strict();

const CreateKnowledgeInput = z
  .object({
    name: z.string().trim().min(1).max(120),
    providerId: IdSchema,
    embeddingModel: z.string().trim().min(1).max(200),
    chunkSize: z.number().int().min(100).max(8_000).default(1200),
    chunkOverlap: z.number().int().min(0).max(2_000).default(200),
    topK: z.number().int().min(1).max(50).default(6),
    threshold: z.number().min(0).max(1).default(0.2),
  })
  .strict();

const UpdateKnowledgeInput = z
  .object({
    knowledgeBaseId: IdSchema,
    name: z.string().trim().min(1).max(120).optional(),
    chunkSize: z.number().int().min(100).max(8_000).optional(),
    chunkOverlap: z.number().int().min(0).max(2_000).optional(),
    topK: z.number().int().min(1).max(50).optional(),
    threshold: z.number().min(0).max(1).optional(),
  })
  .strict();

const AddKnowledgeTextInput = z
  .object({
    knowledgeBaseId: IdSchema,
    filename: z.string().trim().min(1).max(200),
    content: z.string().min(1).max(500_000),
  })
  .strict();

const DeleteKnowledgeDocInput = z
  .object({
    knowledgeBaseId: IdSchema,
    documentId: IdSchema,
  })
  .strict();

const SetKnowledgeAgentsInput = z
  .object({
    knowledgeBaseId: IdSchema,
    agentIds: IdListSchema,
  })
  .strict();

const SearchKnowledgeInput = z
  .object({
    knowledgeBaseId: IdSchema,
    query: z.string().trim().min(1).max(4_000),
  })
  .strict();

const CreateAssistantInput = CreateChatAssistantSchema.omit({
  workspaceId: true,
});

const UpdateAssistantInput = UpdateChatAssistantSchema.extend({
  assistantId: IdSchema,
});

const AssistantIdInput = z.object({ assistantId: IdSchema }).strict();

const LogsQueryInput = z
  .object({
    limit: z.number().int().min(1).max(100).default(25),
    agentId: IdSchema.optional(),
    deploymentId: IdSchema.optional(),
  })
  .strict();

function safeSandboxView(row: {
  id: string;
  name: string;
  slug: string;
  kind: string;
  image: string | null;
  network: string;
  deploymentId: string;
  lastActiveAt: Date;
  createdAt: Date;
  updatedAt: Date;
  deployment: { status: string };
  _count?: { snapshots: number; externalAgentLinks: number };
}) {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    kind: row.kind,
    image: row.image,
    network: row.network,
    deploymentId: row.deploymentId,
    status: effectiveStatus(row.deploymentId, row.deployment.status),
    lastActiveAt: row.lastActiveAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row._count
      ? {
          snapshotCount: row._count.snapshots,
          attachedAgentCount: row._count.externalAgentLinks,
        }
      : {}),
  };
}

export const sandboxesKnowledgeAndMiscOperations = [
  defineControlOperation({
    name: "sandboxes.list",
    domain: "sandboxes",
    description:
      "List sandboxes in this workspace (standalone Docker, SSH, VM, connector). Secrets are never returned.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: EmptyInputSchema,
    async execute({ scope }) {
      const rows = await db.sandbox.findMany({
        where: { workspace: workspaceScopeWhere(scope) },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          name: true,
          slug: true,
          kind: true,
          image: true,
          network: true,
          deploymentId: true,
          lastActiveAt: true,
          createdAt: true,
          updatedAt: true,
          deployment: { select: { status: true } },
          _count: {
            select: { snapshots: true, externalAgentLinks: true },
          },
        },
      });
      return { sandboxes: rows.map(safeSandboxView) };
    },
  }),

  defineControlOperation({
    name: "sandboxes.get",
    domain: "sandboxes",
    description: "Get safe details of one sandbox without exposing secrets.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: SandboxIdInput,
    async execute({ scope }, input) {
      const row = await db.sandbox.findFirst({
        where: {
          id: input.sandboxId,
          workspace: workspaceScopeWhere(scope),
        },
        select: {
          id: true,
          name: true,
          slug: true,
          kind: true,
          image: true,
          network: true,
          deploymentId: true,
          lastActiveAt: true,
          createdAt: true,
          updatedAt: true,
          deployment: { select: { status: true } },
          snapshots: {
            orderBy: { createdAt: "desc" },
            select: { id: true, name: true, status: true, createdAt: true },
          },
          _count: {
            select: { snapshots: true, externalAgentLinks: true },
          },
        },
      });
      if (!row) {
        throw new ControlError("not_found", "Sandbox not found.", 404);
      }
      return {
        sandbox: {
          ...safeSandboxView(row),
          snapshots: row.snapshots,
        },
      };
    },
  }),

  defineControlOperation({
    name: "sandboxes.rename",
    domain: "sandboxes",
    description: "Rename a workspace sandbox.",
    capability: "resources",
    allowInternalAgent: true,
    schema: RenameSandboxInput,
    async execute({ scope }, input) {
      const updated = await db.sandbox.updateMany({
        where: { id: input.sandboxId, workspaceId: scope.id },
        data: { name: input.name },
      });
      if (!updated.count) {
        throw new ControlError("not_found", "Sandbox not found.", 404);
      }
      return { updated: true, sandboxId: input.sandboxId, name: input.name };
    },
  }),

  defineControlOperation({
    name: "sandboxes.lifecycle",
    domain: "sandboxes",
    description: "Start, stop, or restart a standalone Docker sandbox.",
    capability: "resources",
    allowInternalAgent: true,
    schema: SandboxLifecycleInput,
    async execute({ scope }, input) {
      const sandbox = await db.sandbox.findFirst({
        where: {
          id: input.sandboxId,
          workspace: workspaceScopeWhere(scope),
        },
        include: {
          deployment: { include: { server: { select: { name: true } } } },
        },
      });
      if (!sandbox) {
        throw new ControlError("not_found", "Sandbox not found.", 404);
      }
      if (sandbox.kind !== "docker") {
        throw new ControlError(
          "unsupported",
          `Lifecycle control via this action only applies to Docker sandboxes (got ${sandbox.kind}).`,
          400,
        );
      }
      if (input.action === "stop") {
        await stopProcess(sandbox.deploymentId);
        await db.deployment.update({
          where: { id: sandbox.deploymentId },
          data: { status: "stopped" },
        });
        return { sandboxId: sandbox.id, action: "stop", status: "stopped" };
      }
      const spec = resolveSpawnSpec(sandbox.deployment);
      if (input.action === "start") {
        await startProcess(sandbox.deploymentId, spec);
      } else {
        await restartProcess(sandbox.deploymentId, spec);
      }
      return {
        sandboxId: sandbox.id,
        action: input.action,
        status: effectiveStatus(sandbox.deploymentId, "running"),
      };
    },
  }),

  defineControlOperation({
    name: "sandboxes.delete",
    domain: "sandboxes",
    description:
      "Delete a standalone sandbox (cannot delete an active agent-owned conversation sandbox).",
    capability: "resources",
    allowInternalAgent: true,
    destructive: true,
    schema: SandboxIdInput,
    async execute({ scope }, input) {
      const sandbox = await db.sandbox.findFirst({
        where: {
          id: input.sandboxId,
          workspace: workspaceScopeWhere(scope),
        },
        include: {
          _count: { select: { agentLinks: true, conversations: true } },
        },
      });
      if (!sandbox) {
        throw new ControlError("not_found", "Sandbox not found.", 404);
      }
      if (sandbox._count.agentLinks > 0 || sandbox._count.conversations > 0) {
        throw new ControlError(
          "in_use",
          "Cannot delete a sandbox owned by an Agent or active conversation.",
          409,
        );
      }
      await killProcess(sandbox.deploymentId).catch(() => undefined);
      await db.deployment.deleteMany({
        where: { id: sandbox.deploymentId, workspaceId: scope.id },
      });
      return { deleted: true, sandboxId: sandbox.id };
    },
  }),

  defineControlOperation({
    name: "knowledge.list",
    domain: "knowledge",
    description:
      "List knowledge bases in this workspace with document and agent link counts.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: EmptyInputSchema,
    async execute({ scope }) {
      const knowledgeBases = await db.knowledgeBase.findMany({
        where: { workspace: workspaceScopeWhere(scope) },
        orderBy: { updatedAt: "desc" },
        include: {
          provider: { select: { id: true, name: true } },
          agentLinks: {
            select: { agent: { select: { id: true, name: true } } },
          },
          _count: { select: { documents: true } },
        },
      });
      return {
        knowledgeBases: knowledgeBases.map((kb) => ({
          id: kb.id,
          name: kb.name,
          provider: kb.provider,
          embeddingModel: kb.embeddingModel,
          chunkSize: kb.chunkSize,
          chunkOverlap: kb.chunkOverlap,
          topK: kb.topK,
          threshold: kb.threshold,
          documentCount: kb._count.documents,
          agents: kb.agentLinks.map((l) => l.agent),
          createdAt: kb.createdAt,
          updatedAt: kb.updatedAt,
        })),
      };
    },
  }),

  defineControlOperation({
    name: "knowledge.get",
    domain: "knowledge",
    description: "Get one knowledge base with its documents and linked agents.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: KnowledgeIdInput,
    async execute({ scope }, input) {
      const kb = await db.knowledgeBase.findFirst({
        where: {
          id: input.knowledgeBaseId,
          workspace: workspaceScopeWhere(scope),
        },
        include: {
          provider: { select: { id: true, name: true } },
          documents: {
            orderBy: { updatedAt: "desc" },
            select: {
              id: true,
              filename: true,
              sourcePath: true,
              mimeType: true,
              size: true,
              status: true,
              error: true,
              createdAt: true,
            },
          },
          agentLinks: {
            select: { agent: { select: { id: true, name: true } } },
          },
        },
      });
      if (!kb) {
        throw new ControlError("not_found", "Knowledge base not found.", 404);
      }
      return { knowledgeBase: kb };
    },
  }),

  defineControlOperation({
    name: "knowledge.create",
    domain: "knowledge",
    description:
      "Create a new knowledge base backed by a workspace embedding provider.",
    capability: "resources",
    allowInternalAgent: true,
    schema: CreateKnowledgeInput,
    async execute({ scope }, input) {
      const provider = await db.modelProvider.findFirst({
        where: {
          id: input.providerId,
          workspace: workspaceScopeWhere(scope),
        },
        select: { id: true },
      });
      if (!provider) {
        throw new ControlError(
          "invalid_arguments",
          "Embedding provider not found in this workspace.",
          400,
        );
      }
      const created = await db.knowledgeBase.create({
        data: {
          workspaceId: scope.id,
          name: input.name,
          providerId: provider.id,
          embeddingModel: input.embeddingModel,
          chunkSize: input.chunkSize,
          chunkOverlap: input.chunkOverlap,
          topK: input.topK,
          threshold: input.threshold,
        },
      });
      return { created: true, knowledgeBase: created };
    },
  }),

  defineControlOperation({
    name: "knowledge.update",
    domain: "knowledge",
    description: "Update a knowledge base's name or retrieval parameters.",
    capability: "resources",
    allowInternalAgent: true,
    schema: UpdateKnowledgeInput,
    async execute({ scope }, input) {
      const updated = await db.knowledgeBase.updateMany({
        where: { id: input.knowledgeBaseId, workspaceId: scope.id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.chunkSize !== undefined
            ? { chunkSize: input.chunkSize }
            : {}),
          ...(input.chunkOverlap !== undefined
            ? { chunkOverlap: input.chunkOverlap }
            : {}),
          ...(input.topK !== undefined ? { topK: input.topK } : {}),
          ...(input.threshold !== undefined
            ? { threshold: input.threshold }
            : {}),
        },
      });
      if (!updated.count) {
        throw new ControlError("not_found", "Knowledge base not found.", 404);
      }
      return { updated: true, knowledgeBaseId: input.knowledgeBaseId };
    },
  }),

  defineControlOperation({
    name: "knowledge.documents.add_text",
    domain: "knowledge",
    description:
      "Add and index a text/markdown document into a knowledge base.",
    capability: "resources",
    allowInternalAgent: true,
    schema: AddKnowledgeTextInput,
    async execute({ scope }, input) {
      const kb = await db.knowledgeBase.findFirst({
        where: {
          id: input.knowledgeBaseId,
          workspace: workspaceScopeWhere(scope),
        },
        select: { id: true },
      });
      if (!kb) {
        throw new ControlError("not_found", "Knowledge base not found.", 404);
      }
      const doc = await db.knowledgeDocument.create({
        data: {
          knowledgeBaseId: kb.id,
          sourcePath: `control://${input.filename}`,
          filename: input.filename,
          mimeType: "text/plain",
          size: Buffer.byteLength(input.content, "utf8"),
          status: "pending",
        },
      });
      try {
        await indexKnowledgeText(
          { id: doc.id, knowledgeBaseId: kb.id },
          input.content,
        );
      } catch (error) {
        if (error instanceof KnowledgeError) {
          throw new ControlError(error.code, error.message, 400);
        }
        throw error;
      }
      const indexed = await db.knowledgeDocument.findUnique({
        where: { id: doc.id },
        select: { id: true, filename: true, status: true, size: true },
      });
      return { document: indexed };
    },
  }),

  defineControlOperation({
    name: "knowledge.documents.delete",
    domain: "knowledge",
    description: "Delete a document from a knowledge base.",
    capability: "resources",
    allowInternalAgent: true,
    destructive: true,
    schema: DeleteKnowledgeDocInput,
    async execute({ scope }, input) {
      const deleted = await db.knowledgeDocument.deleteMany({
        where: {
          id: input.documentId,
          knowledgeBase: {
            id: input.knowledgeBaseId,
            workspaceId: scope.id,
          },
        },
      });
      if (!deleted.count) {
        throw new ControlError(
          "not_found",
          "Knowledge document not found.",
          404,
        );
      }
      return { deleted: true, documentId: input.documentId };
    },
  }),

  defineControlOperation({
    name: "knowledge.agents.set",
    domain: "knowledge",
    description: "Bind a set of agents to a knowledge base.",
    capability: "resources",
    allowInternalAgent: true,
    schema: SetKnowledgeAgentsInput,
    async execute({ scope }, input) {
      const kb = await db.knowledgeBase.findFirst({
        where: {
          id: input.knowledgeBaseId,
          workspace: workspaceScopeWhere(scope),
        },
        select: { id: true },
      });
      if (!kb) {
        throw new ControlError("not_found", "Knowledge base not found.", 404);
      }
      if (input.agentIds.length > 0) {
        const found = await db.agent.findMany({
          where: { workspaceId: scope.id, id: { in: input.agentIds } },
          select: { id: true },
        });
        if (found.length !== input.agentIds.length) {
          throw new ControlError(
            "invalid_arguments",
            "One or more agentIds do not belong to this workspace.",
            400,
          );
        }
      }
      await db.$transaction(async (tx) => {
        await tx.agentKnowledgeBase.deleteMany({
          where: { knowledgeBaseId: kb.id },
        });
        if (input.agentIds.length > 0) {
          await tx.agentKnowledgeBase.createMany({
            data: input.agentIds.map((agentId) => ({
              agentId,
              knowledgeBaseId: kb.id,
            })),
          });
        }
      });
      return {
        updated: true,
        knowledgeBaseId: kb.id,
        agentIds: input.agentIds,
      };
    },
  }),

  defineControlOperation({
    name: "knowledge.search",
    domain: "knowledge",
    description: "Run semantic search against a knowledge base.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: SearchKnowledgeInput,
    async execute({ scope }, input) {
      const kb = await db.knowledgeBase.findFirst({
        where: {
          id: input.knowledgeBaseId,
          workspace: workspaceScopeWhere(scope),
        },
        include: {
          provider: { select: { format: true, baseUrl: true, apiKey: true } },
        },
      });
      if (!kb) {
        throw new ControlError("not_found", "Knowledge base not found.", 404);
      }
      try {
        const matches = await searchKnowledgeBases([kb], input.query);
        return { knowledgeBaseId: kb.id, matches };
      } catch (error) {
        if (error instanceof KnowledgeError) {
          throw new ControlError(error.code, error.message, 400);
        }
        throw error;
      }
    },
  }),

  defineControlOperation({
    name: "knowledge.delete",
    domain: "knowledge",
    description: "Delete a knowledge base and all its documents.",
    capability: "resources",
    allowInternalAgent: true,
    destructive: true,
    schema: KnowledgeIdInput,
    async execute({ scope }, input) {
      const deleted = await db.knowledgeBase.deleteMany({
        where: { id: input.knowledgeBaseId, workspaceId: scope.id },
      });
      if (!deleted.count) {
        throw new ControlError("not_found", "Knowledge base not found.", 404);
      }
      return { deleted: true, knowledgeBaseId: input.knowledgeBaseId };
    },
  }),

  defineControlOperation({
    name: "assistants.list",
    domain: "assistants",
    description: "List Chat Assistants in this workspace.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: EmptyInputSchema,
    async execute({ scope }) {
      return { assistants: await listChatAssistantsForWorkspace(scope) };
    },
  }),

  defineControlOperation({
    name: "assistants.create",
    domain: "assistants",
    description: "Create a Chat Assistant in this workspace.",
    capability: "agents",
    allowInternalAgent: true,
    schema: CreateAssistantInput,
    async execute({ scope }, input) {
      try {
        return { assistant: await createChatAssistant(scope, input) };
      } catch (error) {
        if (error instanceof ChatServiceError) {
          throw new ControlError("chat_error", error.message, error.status);
        }
        throw error;
      }
    },
  }),

  defineControlOperation({
    name: "assistants.update",
    domain: "assistants",
    description: "Update an existing Chat Assistant.",
    capability: "agents",
    allowInternalAgent: true,
    schema: UpdateAssistantInput,
    async execute({ actorUserId }, input) {
      const { assistantId, ...rest } = input;
      try {
        return {
          assistant: await updateChatAssistant(actorUserId, assistantId, rest),
        };
      } catch (error) {
        if (error instanceof ChatServiceError) {
          throw new ControlError("chat_error", error.message, error.status);
        }
        throw error;
      }
    },
  }),

  defineControlOperation({
    name: "assistants.delete",
    domain: "assistants",
    description: "Delete a Chat Assistant.",
    capability: "agents",
    allowInternalAgent: true,
    destructive: true,
    schema: AssistantIdInput,
    async execute({ actorUserId }, input) {
      try {
        await deleteChatAssistant(actorUserId, input.assistantId);
        return { deleted: true, assistantId: input.assistantId };
      } catch (error) {
        if (error instanceof ChatServiceError) {
          throw new ControlError("chat_error", error.message, error.status);
        }
        throw error;
      }
    },
  }),

  defineControlOperation({
    name: "logs.agent_runs",
    domain: "logs",
    description:
      "Inspect recent agent execution log events in this workspace for debugging.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: LogsQueryInput,
    async execute({ scope }, input) {
      const events = await db.logEvent.findMany({
        where: {
          workspaceId: scope.id,
          domain: "agent",
          ...(input.agentId ? { agentId: input.agentId } : {}),
        },
        orderBy: { occurredAt: "desc" },
        take: input.limit,
        select: {
          id: true,
          occurredAt: true,
          level: true,
          eventName: true,
          message: true,
          outcome: true,
          agentId: true,
          conversationId: true,
          durationMs: true,
        },
      });
      return { events };
    },
  }),

  defineControlOperation({
    name: "logs.mcp_calls",
    domain: "logs",
    description: "Inspect recent MCP call log events in this workspace.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: LogsQueryInput,
    async execute({ scope }, input) {
      const events = await db.logEvent.findMany({
        where: {
          workspaceId: scope.id,
          domain: "mcp",
          ...(input.deploymentId ? { deploymentId: input.deploymentId } : {}),
        },
        orderBy: { occurredAt: "desc" },
        take: input.limit,
        select: {
          id: true,
          occurredAt: true,
          level: true,
          eventName: true,
          message: true,
          outcome: true,
          deploymentId: true,
          durationMs: true,
        },
      });
      return { events };
    },
  }),
];
