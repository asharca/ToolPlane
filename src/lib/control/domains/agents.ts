import "server-only";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { AGENT_STEP_BOUNDS, REASONING_LEVELS } from "@/lib/agents/constants";
import { ACP_ENGINES } from "@/lib/agents/acp-engine";
import { agentCreationAuthorization } from "@/lib/agents/action-access";
import {
  AGENT_CONTROL_RUNTIME_KINDS,
  agentOptionalBuiltinToolOptions,
} from "@/lib/agents/runtime-kind";
import {
  EXTERNAL_SANDBOX_ACCESS,
  MAX_EXTERNAL_SANDBOXES,
} from "@/lib/sandboxes/external";
import {
  AgentControlError,
  getAgentControlAgent,
  listAgentControlAgents,
  sendAgentControlMessage,
} from "@/lib/agents/control-service";
import {
  cloneAgent,
  createConfiguredAgent,
  deleteAgent,
} from "@/lib/agents/mutations";
import {
  setAgentTools,
  updateAgent,
  updateAgentModelSelection,
  updateAgentOptionalBuiltinTools,
  type AgentConfig,
} from "@/lib/agents/agent-draft-mutations";
import { AgentConfigurationError } from "@/lib/agents/agent-mutation-guards";
import { AgentQuotaExceededError } from "@/lib/workspace/quotas";
import { McpPinningError } from "@/lib/process/mcp-pinning";
import { McpRecipePinError } from "@/lib/process/mcp-definition";
import {
  AgentRevisionError,
  captureAgentRevisionConfig,
  prepareAgentRevisionMcpDeployments,
  publishAgentRevision,
  rollbackAgentRevision,
} from "@/lib/agents/revisions";
import { agentPermissionAdditions } from "@/lib/agents/permission-additions";
import {
  AgentConversationRevisionError,
  listAgentRevisionChangelog,
} from "@/lib/agents/conversation-revisions";
import {
  AgentAdvisorSchema,
  OptionalBuiltinToolsSchema,
} from "@/lib/agents/revision-types";
import { ToolApprovalPolicySchema } from "@/lib/agents/tool-approval-policy";
import {
  OmpConfigError,
  readOmpInstructions,
  saveOmpInstructionsDraft,
} from "@/lib/agents/omp-config-server";
import { OmpInstructionFilesSchema } from "@/lib/agents/omp-config";
import {
  listPlatformSubagents,
  savePlatformSubagents,
  SubagentSettingsSchema,
} from "@/lib/agents/platform-subagents";
import {
  StreamRulesSchema,
  streamRuleValidationCode,
} from "@/lib/agents/stream-rules";
import {
  AgentExecutionBusyError,
  withAgentDraftLease,
} from "@/lib/agents/agent-execution-gate";
import {
  AgentComputerError,
  getAgentComputerState,
  setAgentComputerEnabled,
  wakeAgentComputer,
} from "@/lib/agents/computer";
import {
  AgentDesktopError,
  getAgentDesktopState,
  setAgentDesktopEnabled,
} from "@/lib/agents/desktop";
import { ORDINARY_AGENT_FILTER } from "@/lib/agents/queries";
import {
  forgetAgentMemory,
  recallAgentMemories,
  retainAgentMemory,
} from "@/lib/agents/memories";
import {
  AgentMemoryError,
  MemoryRecallInput,
  MemoryRetainInput,
} from "@/lib/agents/memory-inputs";
import {
  newTriggerSecret,
  nextTriggerRun,
  triggerDto,
} from "@/lib/agents/triggers";
import { webhookAuthKinds } from "@/lib/agents/trigger-webhooks";
import { encryptSecretText } from "@/lib/security/secrets";
import {
  createAgentChannelConnection,
  deleteAgentChannelConnection,
  getAgentChannelConnection,
  listAgentChannelConnections,
  updateAgentChannelConnectionCredentials,
} from "@/lib/agents/channel-connections";
import { toAgentChannelConnectionClientView } from "@/lib/agents/channel-connection-client";
import {
  liveAgentChannelStatus,
  startAgentChannelRunner,
  stopAgentChannelRunner,
} from "@/lib/agents/channel-runtime";
import { getMessagingPlatform } from "@/lib/agents/platforms";
import { workspaceScopeWhere } from "@/lib/workspace/scope";
import {
  ControlError,
  defineControlOperation,
  EmptyInputSchema,
  IdListSchema,
  IdSchema,
} from "../types";

const ExternalSandboxInputSchema = z
  .object({
    sandboxId: IdSchema,
    access: z.enum(EXTERNAL_SANDBOX_ACCESS).default("read"),
  })
  .strict();

const PiPackageInputSchema = z
  .object({
    marketInstallId: IdSchema,
    releaseId: IdSchema.optional(),
  })
  .strict();

const AgentIdInput = z.object({ agentId: IdSchema }).strict();

const CreateAgentInput = z
  .object({
    name: z.string().trim().min(1).max(60),
    description: z.string().trim().max(500).nullable().optional(),
    runtime: z.enum(AGENT_CONTROL_RUNTIME_KINDS).default("pi-sdk"),
    acpEngine: z.enum(ACP_ENGINES).optional(),
    systemPrompt: z.string().max(100_000).nullable().optional(),
    contextFiles: z.boolean().optional(),
    providerId: IdSchema.nullable().optional(),
    model: z.string().trim().min(1).max(200).nullable().optional(),
    maxSteps: z
      .number()
      .int()
      .min(AGENT_STEP_BOUNDS.min)
      .max(AGENT_STEP_BOUNDS.max)
      .default(AGENT_STEP_BOUNDS.default),
    reasoningEffort: z.enum(REASONING_LEVELS).nullable().optional(),
    toolApproval: ToolApprovalPolicySchema.optional(),
    secretObfuscation: z.boolean().optional(),
    taskTimeoutSeconds: z
      .number()
      .int()
      .min(30)
      .max(86_400)
      .nullable()
      .optional(),
    mcpToolTimeoutSeconds: z
      .number()
      .int()
      .min(5)
      .max(3_600)
      .nullable()
      .optional(),
    advisor: AgentAdvisorSchema.nullable().optional(),
    disabledBuiltinTools: z
      .array(z.string().trim().min(1).max(64))
      .max(50)
      .optional(),
    optionalBuiltinTools: OptionalBuiltinToolsSchema.optional(),
    piPackages: z.array(PiPackageInputSchema).max(16).optional(),
    deploymentIds: IdListSchema.default([]),
    installedSkillIds: IdListSchema.default([]),
    toolkitIds: IdListSchema.default([]),
    knowledgeBaseIds: IdListSchema.optional(),
    externalSandboxes: z
      .array(ExternalSandboxInputSchema)
      .max(MAX_EXTERNAL_SANDBOXES)
      .default([]),
    publish: z.boolean().default(false),
  })
  .strict();

const UpdateAgentInput = z
  .object({
    agentId: IdSchema,
    name: z.string().trim().min(1).max(60).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    systemPrompt: z.string().max(100_000).nullable().optional(),
    contextFiles: z.boolean().optional(),
    providerId: IdSchema.nullable().optional(),
    model: z.string().trim().min(1).max(200).nullable().optional(),
    maxSteps: z
      .number()
      .int()
      .min(AGENT_STEP_BOUNDS.min)
      .max(AGENT_STEP_BOUNDS.max)
      .optional(),
    reasoningEffort: z.enum(REASONING_LEVELS).nullable().optional(),
    toolApproval: ToolApprovalPolicySchema.optional(),
    secretObfuscation: z.boolean().optional(),
    taskTimeoutSeconds: z
      .number()
      .int()
      .min(30)
      .max(86_400)
      .nullable()
      .optional(),
    mcpToolTimeoutSeconds: z
      .number()
      .int()
      .min(5)
      .max(3_600)
      .nullable()
      .optional(),
    advisor: AgentAdvisorSchema.nullable().optional(),
    disabledBuiltinTools: z
      .array(z.string().trim().min(1).max(64))
      .max(50)
      .optional(),
    optionalBuiltinTools: OptionalBuiltinToolsSchema.optional(),
    piPackages: z.array(PiPackageInputSchema).max(16).optional(),
    deploymentIds: IdListSchema.optional(),
    installedSkillIds: IdListSchema.optional(),
    toolkitIds: IdListSchema.optional(),
    knowledgeBaseIds: IdListSchema.optional(),
    externalSandboxes: z
      .array(ExternalSandboxInputSchema)
      .max(MAX_EXTERNAL_SANDBOXES)
      .optional(),
    publish: z.boolean().default(false),
  })
  .strict();

const UpdateAgentModelInput = z
  .object({
    agentId: IdSchema,
    providerId: IdSchema.nullable(),
    model: z.string().trim().min(1).max(200).nullable(),
    publish: z.boolean().default(false),
  })
  .strict();

const CloneAgentInput = z
  .object({
    agentId: IdSchema,
    name: z.string().trim().min(1).max(60).optional(),
  })
  .strict();

const RevisionsListInput = z
  .object({
    agentId: IdSchema,
    beforeVersion: z.number().int().min(1).optional(),
  })
  .strict();

const PublishRevisionInput = z
  .object({
    agentId: IdSchema,
    expectedRevisionId: IdSchema.nullable().optional(),
  })
  .strict();

const RollbackRevisionInput = z
  .object({
    agentId: IdSchema,
    revisionId: IdSchema,
    expectedRevisionId: IdSchema.optional(),
  })
  .strict();

const SetInstructionsInput = z
  .object({
    agentId: IdSchema,
    files: OmpInstructionFilesSchema,
    publish: z.boolean().default(false),
  })
  .strict();

const SetOptionalBuiltinToolsInput = z
  .object({
    agentId: IdSchema,
    optionalBuiltinTools: OptionalBuiltinToolsSchema,
    publish: z.boolean().default(false),
  })
  .strict();

const SetStreamRulesInput = z
  .object({
    agentId: IdSchema,
    streamRules: z.unknown(),
  })
  .strict();

const SetSubagentsInput = SubagentSettingsSchema.extend({
  agentId: IdSchema,
  publish: z.boolean().default(false),
}).strict();

const SetComputerInput = z
  .object({
    agentId: IdSchema,
    enabled: z.boolean(),
  })
  .strict();

const SetDesktopInput = z
  .object({
    agentId: IdSchema,
    enabled: z.boolean(),
    conversationId: IdSchema.optional(),
  })
  .strict();

const SetBudgetInput = z
  .object({
    agentId: IdSchema,
    monthlyBudgetUsd: z.number().min(0).max(1_000_000).nullable(),
    budgetAlertPercent: z.number().int().min(1).max(100).nullable().optional(),
  })
  .strict();

const ListMemoriesInput = z
  .object({
    agentId: IdSchema,
    query: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .strict();

const CreateMemoryInput = MemoryRetainInput.extend({
  agentId: IdSchema,
}).strict();

const DeleteMemoryInput = z
  .object({
    agentId: IdSchema,
    memoryId: IdSchema,
  })
  .strict();

const CreateTriggerInput = z
  .object({
    agentId: IdSchema,
    kind: z.enum(["cron", "webhook"]),
    name: z.string().trim().min(1).max(80),
    prompt: z.string().trim().min(1).max(10_000),
    enabled: z.boolean().default(true),
    cron: z.string().trim().min(1).max(120).nullable().optional(),
    timezone: z.string().trim().min(1).max(80).default("UTC"),
    webhookAuth: z.enum(webhookAuthKinds).default("bearer"),
    webhookSecret: z.string().min(8).max(256).optional(),
    webhookIgnoredSenders: z
      .array(z.string().trim().min(1).max(100))
      .max(20)
      .optional(),
    deliveryConnectionId: IdSchema.nullable().optional(),
    deliveryChatId: z.string().trim().min(1).max(256).nullable().optional(),
  })
  .strict();

const UpdateTriggerInput = z
  .object({
    agentId: IdSchema,
    triggerId: IdSchema,
    name: z.string().trim().min(1).max(80).optional(),
    prompt: z.string().trim().min(1).max(10_000).optional(),
    enabled: z.boolean().optional(),
    cron: z.string().trim().min(1).max(120).nullable().optional(),
    timezone: z.string().trim().min(1).max(80).optional(),
    deliveryConnectionId: IdSchema.nullable().optional(),
    deliveryChatId: z.string().trim().min(1).max(256).nullable().optional(),
  })
  .strict();

const DeleteTriggerInput = z
  .object({
    agentId: IdSchema,
    triggerId: IdSchema,
  })
  .strict();

const CreateChannelInput = z
  .object({
    agentId: IdSchema,
    platform: z.string().trim().min(1).max(40),
    name: z.string().trim().min(1).max(120),
    credentials: z
      .record(z.string().max(80), z.string().max(8_000))
      .default({}),
  })
  .strict();

const UpdateChannelInput = z
  .object({
    connectionId: IdSchema,
    name: z.string().trim().min(1).max(120).optional(),
    credentials: z.record(z.string().max(80), z.string().max(8_000)).optional(),
  })
  .strict();

const ChannelIdInput = z
  .object({
    connectionId: IdSchema,
  })
  .strict();

const SendChatInput = z
  .object({
    agentId: IdSchema,
    message: z.string().trim().min(1).max(20_000),
    conversationId: IdSchema.optional(),
  })
  .strict();

function mapAgentError(error: unknown): never {
  if (error instanceof ControlError) throw error;
  if (error instanceof AgentControlError) {
    const status =
      error.code === "not_found"
        ? 404
        : error.code === "unavailable"
          ? 503
          : 400;
    throw new ControlError(error.code, error.message, status);
  }
  if (error instanceof AgentQuotaExceededError) {
    throw new ControlError("quota_exceeded", error.message, 409);
  }
  if (error instanceof AgentConfigurationError) {
    throw new ControlError("invalid_arguments", error.message, 400);
  }
  if (error instanceof McpPinningError || error instanceof McpRecipePinError) {
    throw new ControlError(error.code, error.message, 409);
  }
  if (error instanceof AgentRevisionError) {
    const status =
      error.code === "AGENT_NOT_FOUND"
        ? 404
        : error.code === "AGENT_REVISION_CONFLICT"
          ? 409
          : 400;
    throw new ControlError(error.code, error.message, status);
  }
  if (error instanceof AgentConversationRevisionError) {
    throw new ControlError(error.code, error.message, error.status);
  }
  if (error instanceof OmpConfigError) {
    throw new ControlError(error.code, error.message, error.status);
  }
  if (error instanceof AgentExecutionBusyError) {
    throw new ControlError("agent_busy", error.message, 409);
  }
  if (error instanceof AgentComputerError) {
    throw new ControlError(error.code, error.message, 409);
  }
  if (error instanceof AgentDesktopError) {
    throw new ControlError(error.code, error.message, 409);
  }
  if (error instanceof AgentMemoryError) {
    throw new ControlError(error.reason, error.message, 400);
  }
  throw error;
}

async function getCurrentRevisionId(
  workspaceId: string,
  agentId: string,
): Promise<string | null> {
  const agent = await db.agent.findFirst({
    where: { id: agentId, workspaceId },
    select: { currentRevisionVersion: true },
  });
  if (!agent) {
    throw new ControlError("not_found", "Agent not found.", 404);
  }
  if (!agent.currentRevisionVersion) return null;
  const rev = await db.agentRevision.findFirst({
    where: { agentId, version: agent.currentRevisionVersion },
    select: { id: true },
  });
  return rev?.id ?? null;
}

async function publishAgentDraftNow(
  workspaceId: string,
  agentId: string,
  expectedRevisionId?: string | null,
) {
  await prepareAgentRevisionMcpDeployments(workspaceId, agentId);
  const expected =
    expectedRevisionId !== undefined
      ? expectedRevisionId
      : await getCurrentRevisionId(workspaceId, agentId);
  return publishAgentRevision(workspaceId, agentId, {
    expectedRevisionId: expected,
  });
}

async function syncAgentKnowledgeBases(
  workspaceId: string,
  agentId: string,
  knowledgeBaseIds: string[],
) {
  if (knowledgeBaseIds.length > 0) {
    const found = await db.knowledgeBase.findMany({
      where: { workspaceId, id: { in: knowledgeBaseIds } },
      select: { id: true },
    });
    if (found.length !== knowledgeBaseIds.length) {
      throw new ControlError(
        "invalid_arguments",
        "One or more knowledgeBaseIds do not belong to this workspace.",
        400,
      );
    }
  }
  await db.$transaction(async (tx) => {
    await tx.agentKnowledgeBase.deleteMany({ where: { agentId } });
    if (knowledgeBaseIds.length > 0) {
      await tx.agentKnowledgeBase.createMany({
        data: knowledgeBaseIds.map((knowledgeBaseId) => ({
          agentId,
          knowledgeBaseId,
        })),
      });
    }
  });
}

export const agentOperations = [
  defineControlOperation({
    name: "agents.list",
    domain: "agents",
    description:
      "List all agents in this workspace with readiness, model config, revision state, and resource counts.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: EmptyInputSchema,
    async execute({ scope }) {
      return listAgentControlAgents(scope.id);
    },
  }),

  defineControlOperation({
    name: "agents.get",
    domain: "agents",
    description:
      "Get full safe configuration of one agent including bindings, optional/disabled builtin tools, knowledge bases, budget, and revision state. Never returns secrets.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: AgentIdInput,
    async execute({ scope }, input) {
      try {
        const [summary, extra] = await Promise.all([
          getAgentControlAgent(scope.id, scope.slug, input.agentId),
          db.agent.findFirst({
            where: { id: input.agentId, workspaceId: scope.id },
            select: {
              description: true,
              contextFiles: true,
              disabledBuiltinTools: true,
              optionalBuiltinTools: true,
              reasoningEffort: true,
              toolApproval: true,
              secretObfuscation: true,
              taskTimeoutSeconds: true,
              mcpToolTimeoutSeconds: true,
              advisor: true,
              streamRules: true,
              monthlyBudgetMicros: true,
              budgetAlertedMonth: true,
              currentRevisionVersion: true,
              knowledgeBases: {
                select: {
                  knowledgeBase: { select: { id: true, name: true } },
                },
              },
              piPackages: {
                select: { marketInstallId: true, releaseId: true },
              },
              triggers: {
                select: {
                  id: true,
                  name: true,
                  kind: true,
                  enabled: true,
                  cron: true,
                  lastStatus: true,
                },
              },
            },
          }),
        ]);
        return {
          ...summary,
          settings: extra
            ? {
                description: extra.description,
                contextFiles: extra.contextFiles,
                disabledBuiltinTools: extra.disabledBuiltinTools,
                optionalBuiltinTools: extra.optionalBuiltinTools,
                reasoningEffort: extra.reasoningEffort,
                toolApproval: extra.toolApproval,
                secretObfuscation: extra.secretObfuscation,
                taskTimeoutSeconds: extra.taskTimeoutSeconds,
                mcpToolTimeoutSeconds: extra.mcpToolTimeoutSeconds,
                advisor: extra.advisor,
                streamRules: extra.streamRules,
                monthlyBudgetUsd:
                  extra.monthlyBudgetMicros !== null
                    ? Number(extra.monthlyBudgetMicros) / 1_000_000
                    : null,
                budgetAlertedMonth: extra.budgetAlertedMonth,
                currentRevisionVersion: extra.currentRevisionVersion,
                knowledgeBases: extra.knowledgeBases.map(
                  (k) => k.knowledgeBase,
                ),
                piPackages: extra.piPackages,
                triggers: extra.triggers,
              }
            : null,
        };
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.create",
    domain: "agents",
    description:
      "Create a new Pi SDK Agent with full configuration and bindings. Set publish=true to immediately publish revision v1 so it can execute right away.",
    capability: "agents",
    allowInternalAgent: true,
    schema: CreateAgentInput,
    async execute({ scope }, input) {
      if (input.model && !input.providerId) {
        throw new ControlError(
          "invalid_arguments",
          "A model requires providerId.",
          400,
        );
      }
      try {
        const cfg: AgentConfig = {
          name: input.name,
          description: input.description,
          systemPrompt: input.systemPrompt?.trim() || null,
          contextFiles: input.contextFiles,
          providerId: input.providerId ?? null,
          model: input.model ?? null,
          maxSteps: input.maxSteps,
          reasoningEffort: input.reasoningEffort,
          toolApproval: input.toolApproval,
          secretObfuscation: input.secretObfuscation,
          taskTimeoutSeconds: input.taskTimeoutSeconds,
          mcpToolTimeoutSeconds: input.mcpToolTimeoutSeconds,
          advisor: input.advisor,
          disabledBuiltinTools: input.disabledBuiltinTools,
          optionalBuiltinTools: input.optionalBuiltinTools,
          piPackages: input.piPackages,
        };
        const created = await createConfiguredAgent(
          scope.id,
          cfg,
          {
            deploymentIds: input.deploymentIds,
            installedSkillIds: input.installedSkillIds,
            toolkitIds: input.toolkitIds,
            externalSandboxes: input.externalSandboxes,
          },
          {
            runtime: input.runtime,
            acpEngine: input.acpEngine,
            authorize: agentCreationAuthorization(scope, input.acpEngine),
          },
        );
        if (input.knowledgeBaseIds) {
          await syncAgentKnowledgeBases(
            scope.id,
            created.id,
            input.knowledgeBaseIds,
          );
        }
        let publishedRevision: { id: string; version: number } | null = null;
        if (input.publish) {
          const rev = await publishAgentDraftNow(scope.id, created.id, null);
          publishedRevision = { id: rev.id, version: rev.version };
        }
        const agent = await getAgentControlAgent(
          scope.id,
          scope.slug,
          created.id,
        );
        return {
          created: true,
          published: Boolean(publishedRevision),
          revision: publishedRevision,
          agent,
        };
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.update",
    domain: "agents",
    description:
      "Update an existing Agent's settings, model, builtin tools, MCP/Skill/Toolkit/Sandbox/KnowledgeBase/PiPackage bindings. Set publish=true to immediately publish a new Revision.",
    capability: "agents",
    allowInternalAgent: true,
    schema: UpdateAgentInput,
    async execute({ scope }, input) {
      try {
        const existing = await db.agent.findFirst({
          where: { id: input.agentId, workspaceId: scope.id },
          include: {
            servers: { select: { deploymentId: true } },
            skills: { select: { installedSkillId: true } },
            toolkits: { select: { toolkitId: true } },
            externalSandboxes: { select: { sandboxId: true, access: true } },
          },
        });
        if (!existing) {
          throw new ControlError("not_found", "Agent not found.", 404);
        }

        const hasConfigChange =
          input.name !== undefined ||
          input.description !== undefined ||
          input.systemPrompt !== undefined ||
          input.contextFiles !== undefined ||
          input.providerId !== undefined ||
          input.model !== undefined ||
          input.maxSteps !== undefined ||
          input.reasoningEffort !== undefined ||
          input.toolApproval !== undefined ||
          input.secretObfuscation !== undefined ||
          input.taskTimeoutSeconds !== undefined ||
          input.mcpToolTimeoutSeconds !== undefined ||
          input.advisor !== undefined ||
          input.disabledBuiltinTools !== undefined ||
          input.optionalBuiltinTools !== undefined ||
          input.piPackages !== undefined;

        if (hasConfigChange) {
          await updateAgent(scope.id, input.agentId, {
            name: input.name ?? existing.name,
            description:
              input.description !== undefined
                ? input.description
                : existing.description,
            systemPrompt:
              input.systemPrompt !== undefined
                ? input.systemPrompt
                : existing.systemPrompt,
            contextFiles: input.contextFiles,
            providerId:
              input.providerId !== undefined
                ? input.providerId
                : existing.providerId,
            model: input.model !== undefined ? input.model : existing.model,
            maxSteps: input.maxSteps ?? existing.maxSteps,
            reasoningEffort: input.reasoningEffort,
            toolApproval: input.toolApproval,
            secretObfuscation: input.secretObfuscation,
            taskTimeoutSeconds: input.taskTimeoutSeconds,
            mcpToolTimeoutSeconds: input.mcpToolTimeoutSeconds,
            advisor: input.advisor,
            disabledBuiltinTools: input.disabledBuiltinTools,
            optionalBuiltinTools: input.optionalBuiltinTools,
            piPackages: input.piPackages,
          });
        }

        const hasToolChange =
          input.deploymentIds !== undefined ||
          input.installedSkillIds !== undefined ||
          input.toolkitIds !== undefined ||
          input.externalSandboxes !== undefined;

        if (hasToolChange) {
          await setAgentTools(scope.id, input.agentId, {
            deploymentIds:
              input.deploymentIds ??
              existing.servers.map((d) => d.deploymentId),
            installedSkillIds:
              input.installedSkillIds ??
              existing.skills.map((s) => s.installedSkillId),
            toolkitIds:
              input.toolkitIds ?? existing.toolkits.map((t) => t.toolkitId),
            externalSandboxes: input.externalSandboxes,
          });
        }

        if (input.knowledgeBaseIds !== undefined) {
          await syncAgentKnowledgeBases(
            scope.id,
            input.agentId,
            input.knowledgeBaseIds,
          );
        }

        let publishedRevision: { id: string; version: number } | null = null;
        if (input.publish) {
          const rev = await publishAgentDraftNow(scope.id, input.agentId);
          publishedRevision = { id: rev.id, version: rev.version };
        }

        return {
          updated: true,
          published: Boolean(publishedRevision),
          revision: publishedRevision,
          agent: await getAgentControlAgent(
            scope.id,
            scope.slug,
            input.agentId,
          ),
        };
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.update_model",
    domain: "agents",
    description:
      "Quickly change an Agent's model provider and model ID, optionally publishing a new revision immediately.",
    capability: "agents",
    allowInternalAgent: true,
    schema: UpdateAgentModelInput,
    async execute({ scope }, input) {
      try {
        await updateAgentModelSelection(
          scope.id,
          input.agentId,
          input.providerId,
          input.model,
        );
        let publishedRevision: { id: string; version: number } | null = null;
        if (input.publish) {
          const rev = await publishAgentDraftNow(scope.id, input.agentId);
          publishedRevision = { id: rev.id, version: rev.version };
        }
        return {
          updated: true,
          published: Boolean(publishedRevision),
          revision: publishedRevision,
          agent: await getAgentControlAgent(
            scope.id,
            scope.slug,
            input.agentId,
          ),
        };
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.clone",
    domain: "agents",
    description:
      "Clone an existing Agent and its configuration into a new draft Agent.",
    capability: "agents",
    allowInternalAgent: true,
    schema: CloneAgentInput,
    async execute({ scope }, input) {
      try {
        const cloned = await cloneAgent(scope.id, input.agentId, input.name);
        if (!cloned) {
          throw new ControlError("not_found", "Agent not found.", 404);
        }
        return {
          cloned: true,
          agent: await getAgentControlAgent(scope.id, scope.slug, cloned.id),
        };
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.delete",
    domain: "agents",
    description: "Permanently delete an Agent in this workspace.",
    capability: "agents",
    allowInternalAgent: true,
    destructive: true,
    schema: AgentIdInput,
    async execute({ caller, scope }, input) {
      if (caller.kind === "agent-runtime" && caller.agentId === input.agentId) {
        throw new ControlError(
          "forbidden",
          "An agent cannot delete itself while running.",
          403,
        );
      }
      try {
        const existing = await db.agent.findFirst({
          where: { id: input.agentId, workspaceId: scope.id },
          select: { id: true },
        });
        if (!existing) {
          throw new ControlError("not_found", "Agent not found.", 404);
        }
        await deleteAgent(scope.id, input.agentId);
        return { deleted: true, agentId: input.agentId };
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.revisions.list",
    domain: "agents",
    description: "List published revision history and changelog for an Agent.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: RevisionsListInput,
    async execute({ scope }, input) {
      try {
        return await listAgentRevisionChangelog({
          workspaceId: scope.id,
          agentId: input.agentId,
          beforeVersion: input.beforeVersion,
        });
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.revisions.preview",
    domain: "agents",
    description:
      "Preview the immutable revision configuration and any newly added permissions before publishing.",
    capability: "agents",
    allowInternalAgent: true,
    readOnly: true,
    schema: AgentIdInput,
    async execute({ scope }, input) {
      try {
        await prepareAgentRevisionMcpDeployments(scope.id, input.agentId);
        const agent = await db.agent.findFirst({
          where: { id: input.agentId, workspaceId: scope.id },
          select: { id: true, currentRevisionVersion: true },
        });
        if (!agent) {
          throw new ControlError("not_found", "Agent not found.", 404);
        }
        const current = agent.currentRevisionVersion
          ? await db.agentRevision.findFirst({
              where: {
                agentId: input.agentId,
                version: agent.currentRevisionVersion,
              },
              select: { id: true, version: true, config: true },
            })
          : null;
        const nextConfig = await captureAgentRevisionConfig(db, input.agentId);
        const permissionAdditions = agentPermissionAdditions(
          (current?.config as Parameters<typeof agentPermissionAdditions>[0]) ??
            null,
          nextConfig,
        );
        return {
          expectedRevisionId: current?.id ?? null,
          currentVersion: current?.version ?? null,
          permissionAdditions,
          config: nextConfig,
        };
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.revisions.publish",
    domain: "agents",
    description:
      "Publish the Agent's current draft configuration as a new active immutable Revision so it takes effect immediately.",
    capability: "agents",
    allowInternalAgent: true,
    schema: PublishRevisionInput,
    async execute({ scope }, input) {
      try {
        const revision = await publishAgentDraftNow(
          scope.id,
          input.agentId,
          input.expectedRevisionId,
        );
        return {
          published: true,
          revisionId: revision.id,
          version: revision.version,
        };
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.revisions.rollback",
    domain: "agents",
    description:
      "Rollback an Agent to a previous Revision by publishing a new rollback Revision.",
    capability: "agents",
    allowInternalAgent: true,
    schema: RollbackRevisionInput,
    async execute({ scope }, input) {
      try {
        const expected =
          input.expectedRevisionId ??
          (await getCurrentRevisionId(scope.id, input.agentId));
        if (!expected) {
          throw new ControlError(
            "invalid_state",
            "Agent has no active revision to roll back from.",
            409,
          );
        }
        const revision = await rollbackAgentRevision(
          scope.id,
          input.agentId,
          input.revisionId,
          expected,
        );
        return {
          rolledBack: true,
          revisionId: revision.id,
          version: revision.version,
        };
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.instructions.get",
    domain: "agents",
    description:
      "Read instruction files (AGENTS.md / custom rules) attached to an Agent.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: AgentIdInput,
    async execute({ scope }, input) {
      try {
        return await readOmpInstructions(scope, input.agentId);
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.instructions.set",
    domain: "agents",
    description:
      "Save instruction files draft for an Agent, optionally publishing a new revision.",
    capability: "agents",
    allowInternalAgent: true,
    schema: SetInstructionsInput,
    async execute({ scope }, input) {
      try {
        await saveOmpInstructionsDraft(scope, {
          agentId: input.agentId,
          files: input.files,
        });
        let revision: { id: string; version: number } | null = null;
        if (input.publish) {
          const rev = await publishAgentDraftNow(scope.id, input.agentId);
          revision = { id: rev.id, version: rev.version };
        }
        return {
          saved: true,
          agentId: input.agentId,
          published: Boolean(revision),
          revision,
        };
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.optional_builtin_tools.get",
    domain: "agents",
    description:
      "List available and enabled optional built-in tools for an Agent (e.g. web_search, memory_retain, eval, task, workspace_control).",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: AgentIdInput,
    async execute({ scope }, input) {
      const agent = await db.agent.findFirst({
        where: { id: input.agentId, workspaceId: scope.id },
        select: { runtimeKind: true, optionalBuiltinTools: true },
      });
      if (!agent) {
        throw new ControlError("not_found", "Agent not found.", 404);
      }
      return {
        agentId: input.agentId,
        optionalBuiltinTools: agent.optionalBuiltinTools,
        options:
          agent.runtimeKind === "pi-sdk"
            ? agentOptionalBuiltinToolOptions(
                "pi-sdk",
                agent.optionalBuiltinTools,
              )
            : [],
      };
    },
  }),

  defineControlOperation({
    name: "agents.optional_builtin_tools.set",
    domain: "agents",
    description:
      "Update an Agent's enabled optional built-in tools, optionally publishing immediately.",
    capability: "agents",
    allowInternalAgent: true,
    schema: SetOptionalBuiltinToolsInput,
    async execute({ scope }, input) {
      try {
        const updated = await updateAgentOptionalBuiltinTools(
          scope.id,
          input.agentId,
          input.optionalBuiltinTools,
        );
        if (!updated) {
          throw new ControlError("not_found", "Agent not found.", 404);
        }
        let revision: { id: string; version: number } | null = null;
        if (input.publish) {
          const rev = await publishAgentDraftNow(scope.id, input.agentId);
          revision = { id: rev.id, version: rev.version };
        }
        return {
          agentId: input.agentId,
          optionalBuiltinTools: updated.optionalBuiltinTools,
          published: Boolean(revision),
          revision,
        };
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.stream_rules.get",
    domain: "agents",
    description:
      "Get output stream filtering/redaction rules configured on an Agent.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: AgentIdInput,
    async execute({ scope }, input) {
      const agent = await db.agent.findFirst({
        where: {
          id: input.agentId,
          workspaceId: scope.id,
          ...ORDINARY_AGENT_FILTER,
        },
        select: { streamRules: true },
      });
      if (!agent) {
        throw new ControlError("not_found", "Agent not found.", 404);
      }
      return { agentId: input.agentId, streamRules: agent.streamRules };
    },
  }),

  defineControlOperation({
    name: "agents.stream_rules.set",
    domain: "agents",
    description: "Set output stream rules on an Agent.",
    capability: "agents",
    allowInternalAgent: true,
    schema: SetStreamRulesInput,
    async execute({ scope }, input) {
      const parsed = StreamRulesSchema.safeParse(input.streamRules);
      if (!parsed.success) {
        throw new ControlError(
          streamRuleValidationCode(parsed.error),
          "Invalid stream rules.",
          400,
        );
      }
      try {
        return await withAgentDraftLease(input.agentId, async () => {
          const agent = await db.agent.findFirst({
            where: {
              id: input.agentId,
              workspaceId: scope.id,
              ...ORDINARY_AGENT_FILTER,
            },
            select: {
              id: true,
              runtimeKind: true,
              acpEngine: true,
              retiredAt: true,
            },
          });
          if (!agent) {
            throw new ControlError("not_found", "Agent not found.", 404);
          }
          if (agent.runtimeKind !== "pi-sdk" || agent.retiredAt) {
            throw new ControlError(
              "AGENT_EXECUTION_RETIRED",
              "Historical agents are read-only.",
              409,
            );
          }
          if (agent.acpEngine && parsed.data.length)
            throw new ControlError(
              "ACP_PERMISSION_UNSUPPORTED",
              "ACP does not support Pi stream rules.",
              409,
            );
          await db.agent.update({
            where: { id: agent.id },
            data: {
              streamRules: parsed.data as unknown as Prisma.InputJsonValue,
            },
          });
          return { agentId: agent.id, streamRules: parsed.data };
        });
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.subagents.get",
    domain: "agents",
    description: "Get subagent delegation settings for an Agent.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: AgentIdInput,
    async execute({ scope }, input) {
      return listPlatformSubagents(scope, input.agentId);
    },
  }),

  defineControlOperation({
    name: "agents.subagents.set",
    domain: "agents",
    description: "Configure subagent delegation settings for an Agent.",
    capability: "agents",
    allowInternalAgent: true,
    schema: SetSubagentsInput,
    async execute({ scope }, input) {
      const result = await savePlatformSubagents(scope, input.agentId, {
        native: input.native,
        agentIds: input.agentIds,
        nativePolicy: input.nativePolicy,
      });
      let revision: { id: string; version: number } | null = null;
      if (input.publish) {
        const rev = await publishAgentDraftNow(scope.id, input.agentId);
        revision = { id: rev.id, version: rev.version };
      }
      return { ...result, published: Boolean(revision), revision };
    },
  }),

  defineControlOperation({
    name: "agents.computer.get",
    domain: "agents",
    description: "Get dedicated VM computer state for an Agent.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: AgentIdInput,
    async execute({ scope }, input) {
      try {
        return await getAgentComputerState(scope, input.agentId);
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.computer.set",
    domain: "agents",
    description: "Enable or disable the dedicated computer for an Agent.",
    capability: "agents",
    allowInternalAgent: true,
    schema: SetComputerInput,
    async execute({ scope }, input) {
      try {
        return await setAgentComputerEnabled(
          scope,
          input.agentId,
          input.enabled,
        );
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.computer.wake",
    domain: "agents",
    description: "Wake the dedicated computer for an Agent.",
    capability: "agents",
    allowInternalAgent: true,
    schema: AgentIdInput,
    async execute({ scope }, input) {
      try {
        return await wakeAgentComputer(scope, input.agentId);
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.desktop.get",
    domain: "agents",
    description: "Get desktop browser sandbox state for an Agent.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: AgentIdInput,
    async execute({ scope }, input) {
      try {
        return await getAgentDesktopState(scope, input.agentId);
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.desktop.set",
    domain: "agents",
    description: "Enable or disable desktop browser image for an Agent.",
    capability: "agents",
    allowInternalAgent: true,
    schema: SetDesktopInput,
    async execute({ scope }, input) {
      try {
        return await setAgentDesktopEnabled(
          scope,
          input.agentId,
          input.enabled,
          input.conversationId,
        );
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.budget.set",
    domain: "agents",
    description:
      "Configure monthly USD budget limit and alert threshold for an Agent.",
    capability: "agents",
    allowInternalAgent: true,
    schema: SetBudgetInput,
    async execute({ scope }, input) {
      const updated = await db.agent.updateMany({
        where: {
          id: input.agentId,
          workspaceId: scope.id,
          ...ORDINARY_AGENT_FILTER,
        },
        data: {
          monthlyBudgetMicros:
            input.monthlyBudgetUsd !== null
              ? BigInt(Math.round(input.monthlyBudgetUsd * 1_000_000))
              : null,
        },
      });
      if (!updated.count) {
        throw new ControlError("not_found", "Agent not found.", 404);
      }
      return {
        agentId: input.agentId,
        monthlyBudgetUsd: input.monthlyBudgetUsd,
      };
    },
  }),

  defineControlOperation({
    name: "agents.memories.list",
    domain: "agents",
    description: "Search or list durable memories stored on an Agent.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: ListMemoriesInput,
    async execute({ scope }, input) {
      try {
        const parsed = MemoryRecallInput.parse({
          query: input.query ?? "",
          limit: input.limit ?? 20,
        });
        return await recallAgentMemories(
          db,
          { workspaceId: scope.id, agentId: input.agentId },
          parsed,
        );
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.memories.create",
    domain: "agents",
    description: "Add a durable memory fact to an Agent.",
    capability: "agents",
    allowInternalAgent: true,
    schema: CreateMemoryInput,
    async execute({ scope }, input) {
      try {
        const { agentId, ...rest } = input;
        return await retainAgentMemory(
          db,
          { workspaceId: scope.id, agentId },
          rest,
          { creatorType: "user" },
        );
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.memories.delete",
    domain: "agents",
    description: "Delete one memory entry from an Agent.",
    capability: "agents",
    allowInternalAgent: true,
    destructive: true,
    schema: DeleteMemoryInput,
    async execute({ scope }, input) {
      try {
        const deleted = await forgetAgentMemory(
          db,
          { workspaceId: scope.id, agentId: input.agentId },
          input.memoryId,
        );
        return { deleted, memoryId: input.memoryId };
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),

  defineControlOperation({
    name: "agents.triggers.list",
    domain: "agents",
    description: "List scheduled (cron) and webhook triggers for an Agent.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: AgentIdInput,
    async execute({ scope }, input) {
      const triggers = await db.agentTrigger.findMany({
        where: {
          agentId: input.agentId,
          workspace: workspaceScopeWhere(scope),
        },
        orderBy: { createdAt: "desc" },
        include: {
          deliveryConnection: {
            select: { id: true, name: true, platform: true },
          },
        },
      });
      return { triggers: triggers.map(triggerDto) };
    },
  }),

  defineControlOperation({
    name: "agents.triggers.create",
    domain: "agents",
    description: "Create a cron or webhook trigger for an Agent.",
    capability: "agents",
    allowInternalAgent: true,
    schema: CreateTriggerInput,
    async execute({ scope, actorUserId }, input) {
      const agent = await db.agent.findFirst({
        where: {
          id: input.agentId,
          workspaceId: scope.id,
          ...ORDINARY_AGENT_FILTER,
        },
        select: { id: true },
      });
      if (!agent) {
        throw new ControlError("not_found", "Agent not found.", 404);
      }
      if (input.kind === "cron" && !input.cron) {
        throw new ControlError(
          "invalid_arguments",
          "Cron triggers require a cron expression.",
          400,
        );
      }
      let nextRunAt: Date | null = null;
      if (input.kind === "cron" && input.cron) {
        try {
          nextRunAt = input.enabled
            ? nextTriggerRun(input.cron, input.timezone)
            : null;
        } catch {
          throw new ControlError(
            "invalid_arguments",
            "Invalid cron expression or timezone.",
            400,
          );
        }
      }
      let secretPlaintext: string | undefined;
      let secretHash: string | null = null;
      let webhookSecret: Prisma.InputJsonValue | undefined;
      if (input.kind === "webhook") {
        if (input.webhookAuth === "github") {
          const raw = input.webhookSecret ?? newTriggerSecret().secret;
          secretPlaintext = raw;
          webhookSecret = encryptSecretText(
            raw,
          ) as unknown as Prisma.InputJsonValue;
        } else {
          const generated = newTriggerSecret();
          secretPlaintext = generated.secret;
          secretHash = generated.secretHash;
        }
      }
      const created = await db.agentTrigger.create({
        data: {
          workspaceId: scope.id,
          agentId: input.agentId,
          kind: input.kind,
          name: input.name,
          prompt: input.prompt,
          enabled: input.enabled,
          cron: input.kind === "cron" ? (input.cron ?? null) : null,
          timezone: input.kind === "cron" ? input.timezone : null,
          nextRunAt,
          secretHash,
          webhookAuth: input.webhookAuth,
          ...(webhookSecret ? { webhookSecret } : {}),
          webhookIgnoredSenders: input.webhookIgnoredSenders ?? [],
          deliveryConnectionId: input.deliveryConnectionId ?? null,
          deliveryChatId: input.deliveryChatId ?? null,
          actorId: actorUserId,
        },
        include: {
          deliveryConnection: {
            select: { id: true, name: true, platform: true },
          },
        },
      });
      return {
        trigger: triggerDto(created),
        ...(secretPlaintext ? { webhookSecret: secretPlaintext } : {}),
      };
    },
  }),

  defineControlOperation({
    name: "agents.triggers.update",
    domain: "agents",
    description:
      "Update a trigger's name, prompt, enabled status, schedule, or delivery target.",
    capability: "agents",
    allowInternalAgent: true,
    schema: UpdateTriggerInput,
    async execute({ scope }, input) {
      const existing = await db.agentTrigger.findFirst({
        where: {
          id: input.triggerId,
          agentId: input.agentId,
          workspaceId: scope.id,
        },
      });
      if (!existing) {
        throw new ControlError("not_found", "Trigger not found.", 404);
      }
      const nextCron = input.cron !== undefined ? input.cron : existing.cron;
      const nextTz = input.timezone ?? existing.timezone ?? "UTC";
      const nextEnabled = input.enabled ?? existing.enabled;
      let nextRunAt = existing.nextRunAt;
      if (existing.kind === "cron") {
        if (nextEnabled && nextCron) {
          try {
            nextRunAt = nextTriggerRun(nextCron, nextTz);
          } catch {
            throw new ControlError(
              "invalid_arguments",
              "Invalid cron expression or timezone.",
              400,
            );
          }
        } else {
          nextRunAt = null;
        }
      }
      const updated = await db.agentTrigger.update({
        where: { id: existing.id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.cron !== undefined ? { cron: input.cron } : {}),
          ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
          ...(input.deliveryConnectionId !== undefined
            ? { deliveryConnectionId: input.deliveryConnectionId }
            : {}),
          ...(input.deliveryChatId !== undefined
            ? { deliveryChatId: input.deliveryChatId }
            : {}),
          nextRunAt,
        },
        include: {
          deliveryConnection: {
            select: { id: true, name: true, platform: true },
          },
        },
      });
      return { trigger: triggerDto(updated) };
    },
  }),

  defineControlOperation({
    name: "agents.triggers.delete",
    domain: "agents",
    description: "Delete an Agent trigger.",
    capability: "agents",
    allowInternalAgent: true,
    destructive: true,
    schema: DeleteTriggerInput,
    async execute({ scope }, input) {
      const deleted = await db.agentTrigger.deleteMany({
        where: {
          id: input.triggerId,
          agentId: input.agentId,
          workspaceId: scope.id,
        },
      });
      if (!deleted.count) {
        throw new ControlError("not_found", "Trigger not found.", 404);
      }
      return { deleted: true, triggerId: input.triggerId };
    },
  }),

  defineControlOperation({
    name: "agents.channels.list",
    domain: "agents",
    description:
      "List messaging channel connections (Telegram, Lark/Feishu, Discord, etc.) in this workspace.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: z.object({ agentId: IdSchema.optional() }).strict(),
    async execute({ scope }, input) {
      const rows = await listAgentChannelConnections(scope.id, input.agentId);
      return {
        channels: rows.map((row) =>
          toAgentChannelConnectionClientView({
            ...row,
            status: liveAgentChannelStatus(row.id) ?? row.status,
          }),
        ),
      };
    },
  }),

  defineControlOperation({
    name: "agents.channels.create",
    domain: "agents",
    description: "Create a messaging channel connection for an Agent.",
    capability: "agents",
    allowInternalAgent: true,
    schema: CreateChannelInput,
    async execute({ scope }, input) {
      const platform = getMessagingPlatform(input.platform);
      if (!platform) {
        throw new ControlError(
          "invalid_arguments",
          `Unsupported messaging platform: ${input.platform}`,
          400,
        );
      }
      const created = await createAgentChannelConnection({
        workspaceId: scope.id,
        agentId: input.agentId,
        platform: platform.slug,
        name: input.name,
        credentials: input.credentials,
      });
      if ("error" in created && created.error) {
        throw new ControlError("channel_error", created.error, 400);
      }
      if (!created.connection) {
        throw new ControlError(
          "channel_error",
          "Failed to create channel connection.",
          500,
        );
      }
      return {
        channel: toAgentChannelConnectionClientView(created.connection),
      };
    },
  }),

  defineControlOperation({
    name: "agents.channels.update",
    domain: "agents",
    description: "Update a messaging channel connection's name or credentials.",
    capability: "agents",
    allowInternalAgent: true,
    schema: UpdateChannelInput,
    async execute({ scope, actorUserId }, input) {
      const updated = await updateAgentChannelConnectionCredentials({
        workspaceId: scope.id,
        connectionId: input.connectionId,
        name: input.name,
        credentials: input.credentials ?? {},
        actorId: actorUserId,
      });
      if (updated.error) {
        throw new ControlError("channel_error", updated.error, 400);
      }
      if (!updated.connection) {
        throw new ControlError(
          "not_found",
          "Channel connection not found.",
          404,
        );
      }
      return {
        channel: toAgentChannelConnectionClientView(updated.connection),
      };
    },
  }),

  defineControlOperation({
    name: "agents.channels.start",
    domain: "agents",
    description: "Start a messaging channel runner.",
    capability: "agents",
    allowInternalAgent: true,
    schema: ChannelIdInput,
    async execute({ scope }, input) {
      const conn = await getAgentChannelConnection(
        scope.id,
        input.connectionId,
      );
      if (!conn) {
        throw new ControlError(
          "not_found",
          "Channel connection not found.",
          404,
        );
      }
      const result = await startAgentChannelRunner(scope.id, conn.id);
      if (result.error) {
        throw new ControlError("channel_error", result.error, 400);
      }
      return { started: true, connectionId: conn.id };
    },
  }),

  defineControlOperation({
    name: "agents.channels.stop",
    domain: "agents",
    description: "Stop a running messaging channel runner.",
    capability: "agents",
    allowInternalAgent: true,
    schema: ChannelIdInput,
    async execute({ scope }, input) {
      const conn = await getAgentChannelConnection(
        scope.id,
        input.connectionId,
      );
      if (!conn) {
        throw new ControlError(
          "not_found",
          "Channel connection not found.",
          404,
        );
      }
      await stopAgentChannelRunner(scope.id, conn.id);
      return { stopped: true, connectionId: conn.id };
    },
  }),

  defineControlOperation({
    name: "agents.channels.delete",
    domain: "agents",
    description: "Stop and delete a messaging channel connection.",
    capability: "agents",
    allowInternalAgent: true,
    destructive: true,
    schema: ChannelIdInput,
    async execute({ scope }, input) {
      const conn = await getAgentChannelConnection(
        scope.id,
        input.connectionId,
      );
      if (!conn) {
        throw new ControlError(
          "not_found",
          "Channel connection not found.",
          404,
        );
      }
      await stopAgentChannelRunner(scope.id, conn.id).catch(() => undefined);
      await deleteAgentChannelConnection(scope.id, conn.id);
      return { deleted: true, connectionId: conn.id };
    },
  }),

  defineControlOperation({
    name: "agents.chat.send",
    domain: "agents",
    description:
      "Send a message to a published Agent and wait for its persisted reply. Pass conversationId to continue an existing conversation.",
    capability: "agents",
    allowInternalAgent: true,
    destructive: true,
    schema: SendChatInput,
    async execute({ scope }, input) {
      try {
        return await sendAgentControlMessage(scope, input);
      } catch (error) {
        mapAgentError(error);
      }
    },
  }),
];
