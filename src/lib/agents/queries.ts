import "server-only";
import { workspaceAccessWhere } from "@/lib/workspace/scope";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import {
  EXTERNAL_APP_SOURCE_SELECT,
  toExternalAppSource,
} from "@/lib/external-apps/source";
import { effectiveStatusesAsync } from "@/lib/process/supervisor";
import { deploymentLabel } from "@/lib/workspace/deployment-label";
import { skillLabel } from "@/lib/workspace/skill-label";
import { AGENT_ENDPOINT_RUNTIME_MANAGED_BY } from "@/lib/agents/public-api/tool-policy";
import { AgentRevisionConfigSchema } from "./revision-types";
import { AGENT_PI_PACKAGES_INCLUDE } from "./pi-package-includes";
import {
  agentOptionalBuiltinToolOptions,
  isExecutableAgentRuntimeKind,
} from "./runtime-kind";

export type AgentResourceOption = {
  id: string;
  label: string;
  catalogSlug?: string | null;
  description: string | null;
  source: string;
  status: string;
  keywords: string[];
  checked: boolean;
  toolTimeoutSeconds?: number | null;
};

const INSTALLED_SKILL_INCLUDE = {
  include: {
    skill: true,
  },
} as const;

const TOOL_INCLUDE = {
  piPackages: AGENT_PI_PACKAGES_INCLUDE,
  servers: { select: { deploymentId: true } },
  skills: {
    select: {
      installedSkill: INSTALLED_SKILL_INCLUDE,
    },
  },
  toolkits: {
    select: {
      toolkit: {
        select: {
          id: true,
          name: true,
          servers: { select: { deploymentId: true } },
          skills: {
            select: {
              installedSkill: INSTALLED_SKILL_INCLUDE,
            },
          },
        },
      },
    },
  },
  subAgents: {
    select: {
      child: {
        select: {
          id: true,
          name: true,
          slug: true,
          systemPrompt: true,
          runtimeKind: true,
        },
      },
    },
  },
  sandboxes: {
    select: {
      sandboxId: true,
      isDefault: true,
      sandbox: {
        select: {
          id: true,
          name: true,
          slug: true,
          kind: true,
          network: true,
          deploymentId: true,
        },
      },
    },
  },
  knowledgeBases: {
    select: {
      knowledgeBase: {
        select: {
          id: true,
          embeddingModel: true,
          topK: true,
          threshold: true,
          provider: { select: { format: true, baseUrl: true, apiKey: true } },
        },
      },
    },
  },
  // Internal lifecycle/execution callers need the immutable public revision
  // that owns an isolated runtime. Ordinary list/detail/request queries below
  // explicitly exclude these hidden runtime Agents.
  publicRuntimeAllocation: {
    select: {
      id: true,
      revisionId: true,
      revision: {
        select: {
          systemPrompt: true,
          deploymentIds: true,
          toolPolicy: true,
        },
      },
    },
  },
} as const;

export type AgentForRun = Prisma.AgentGetPayload<{
  include: { provider: true } & typeof TOOL_INCLUDE;
}>;

// The relation is the primary visibility boundary. The durable sandbox marker
// keeps the Agent hidden (and fail-closed in the runtime MCP route) if an
// Endpoint/allocation is deleted before its runtime resources are collected.
export const ORDINARY_AGENT_FILTER = {
  publicRuntimeAllocation: { is: null },
  NOT: {
    sandboxes: {
      some: {
        sandbox: {
          config: {
            path: ["managedBy"],
            equals: AGENT_ENDPOINT_RUNTIME_MANAGED_BY,
          },
        },
      },
    },
  },
} as const;

export async function listProviders(workspaceId: string) {
  return db.modelProvider.findMany({
    where: { workspaceId },
    include: { modelRecords: { orderBy: [{ group: "asc" }, { name: "asc" }] } },
    orderBy: { createdAt: "asc" },
  });
}

export async function listAgentDeploymentOptions(
  workspaceId: string,
  selectedBindings?: ReadonlyMap<string, number | null>,
): Promise<AgentResourceOption[]> {
  const deployments = await db.deployment.findMany({
    where: {
      workspaceId,
      OR: [{ source: null }, { source: { not: "sandbox" } }],
    },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      status: true,
      serverId: true,
      name: true,
      source: true,
      sourceRef: true,
      server: {
        select: {
          name: true,
          slug: true,
          description: true,
          categories: { select: { slug: true } },
        },
      },
    },
  });
  const statuses = await effectiveStatusesAsync(deployments);

  return deployments.map((deployment) => {
    const label = deploymentLabel(deployment);
    return {
      id: deployment.id,
      label: label.name,
      catalogSlug: deployment.server?.slug ?? null,
      description: deployment.server?.description ?? label.ref,
      source: label.source,
      status: statuses.get(deployment.id) ?? deployment.status,
      keywords: [
        deployment.server?.slug ?? "",
        deployment.sourceRef ?? "",
        deployment.source ?? "",
        ...(deployment.server?.categories.map((category) => category.slug) ??
          []),
      ].filter((keyword) => keyword.length > 0),
      checked: selectedBindings?.has(deployment.id) ?? false,
      toolTimeoutSeconds: selectedBindings?.get(deployment.id) ?? null,
    };
  });
}

export async function listAgentSkillOptions(
  workspaceId: string,
  selectedIds?: ReadonlySet<string>,
): Promise<AgentResourceOption[]> {
  const skills = await db.installedSkill.findMany({
    where: { workspaceId },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      skillId: true,
      name: true,
      slug: true,
      description: true,
      source: true,
      sourceRef: true,
      status: true,
      userInvocable: true,
      agentInvocable: true,
      skill: { select: { name: true, slug: true, description: true } },
    },
  });

  return skills.map((skill) => {
    const label = skillLabel(skill);
    return {
      id: skill.id,
      label: label.name,
      description: skill.skill?.description ?? skill.description,
      source: label.source,
      status: skill.status,
      keywords: [
        label.slug,
        skill.sourceRef ?? "",
        skill.source ?? "",
        skill.userInvocable ? "user" : "",
        skill.agentInvocable ? "agent" : "",
      ].filter((keyword) => keyword.length > 0),
      checked: selectedIds?.has(skill.id) ?? false,
    };
  });
}

export async function getProvider(workspaceId: string, providerId: string) {
  return db.modelProvider.findFirst({ where: { id: providerId, workspaceId } });
}

export async function getAgentPageData(workspaceId: string, agentId: string) {
  const agent = await db.agent.findFirst({
    where: {
      id: agentId,
      workspaceId,
      ...ORDINARY_AGENT_FILTER,
    },
    select: {
      id: true,
      name: true,
      slug: true,
      runtimeKind: true,
      acpEngine: true,
      ompConfig: true,
      description: true,
      systemPrompt: true,
      contextFiles: true,
      disabledBuiltinTools: true,
      optionalBuiltinTools: true,
      providerId: true,
      model: true,
      maxSteps: true,
      reasoningEffort: true,
      toolApproval: true,
      toolDiscoveryMode: true,
      secretObfuscation: true,
      taskTimeoutSeconds: true,
      mcpToolTimeoutSeconds: true,
      currentRevisionVersion: true,
      advisor: true,
      computerSandboxId: true,
      provider: { select: { name: true } },
      servers: {
        select: {
          deploymentId: true,
          allowedToolNames: true,
          toolTimeoutSeconds: true,
        },
      },
      skills: { select: { installedSkillId: true } },
      toolkits: { select: { toolkitId: true } },
      piPackages: AGENT_PI_PACKAGES_INCLUDE,
      sandboxes: {
        select: {
          sandboxId: true,
          isDefault: true,
          sandbox: {
            select: { id: true, kind: true, network: true, config: true },
          },
        },
      },
      subAgents: { select: { childId: true } },
    },
  });
  return agent;
}

export async function getAgentOptionalBuiltinTools(
  workspaceId: string,
  agentId: string,
) {
  const agent = await db.agent.findFirst({
    where: { id: agentId, workspaceId, ...ORDINARY_AGENT_FILTER },
    select: { runtimeKind: true, retiredAt: true, optionalBuiltinTools: true },
  });
  return agent
    ? {
        optionalBuiltinTools: agent.optionalBuiltinTools,
        optionalBuiltinToolOptions: isExecutableAgentRuntimeKind(
          agent.runtimeKind,
        )
          ? agentOptionalBuiltinToolOptions(
              agent.runtimeKind,
              agent.optionalBuiltinTools,
            )
          : [],
        readOnly: agent.retiredAt !== null || agent.runtimeKind !== "pi-sdk",
      }
    : null;
}

export async function listAgents(workspaceId: string) {
  return db.agent.findMany({
    where: { workspaceId, ...ORDINARY_AGENT_FILTER },
    orderBy: [{ pinned: "desc" }, { createdAt: "desc" }],
    include: {
      provider: { select: { name: true } },
      sandboxes: {
        select: {
          sandboxId: true,
          isDefault: true,
          sandbox: {
            select: {
              id: true,
              name: true,
              kind: true,
              network: true,
              deploymentId: true,
              deployment: { select: { status: true } },
            },
          },
        },
      },
      _count: {
        select: {
          servers: true,
          skills: true,
          toolkits: true,
          sandboxes: true,
          subAgents: true,
          channels: true,
          triggers: { where: { enabled: true } },
        },
      },
    },
  });
}

export async function getAgent(workspaceId: string, agentId: string) {
  return db.agent.findFirst({
    where: { id: agentId, workspaceId },
    include: {
      provider: true,
      ...TOOL_INCLUDE,
      _count: {
        select: {
          conversations: true,
          channels: true,
        },
      },
    },
  });
}

// Used by the chat route: resolves an agent the user may access (owner or member)
// in one query, with provider + tool relations loaded.
export async function getAgentForRequest(agentId: string, userId: string) {
  const agent = await db.agent.findFirst({
    where: {
      id: agentId,
      ...ORDINARY_AGENT_FILTER,
      workspace: workspaceAccessWhere(userId),
    },
    include: { provider: true, ...TOOL_INCLUDE },
  });
  if (agent) {
    const { enrichLogContext } = await import("@/lib/observability/context");
    enrichLogContext({
      workspaceId: agent.workspaceId,
      agentId,
      actorId: userId,
    });
  }
  return agent;
}

// Used by the recursive sub-agent runner: loads a sub-agent scoped to the
// PARENT's workspace, so an agent can only ever delegate to agents in its own
// workspace. Each nesting level loads the next fresh (no deep nested includes).
export async function getAgentForRun(agentId: string, workspaceId: string) {
  return db.agent.findFirst({
    where: {
      id: agentId,
      workspaceId,
      workspace: { status: "active" },
      ...ORDINARY_AGENT_FILTER,
    },
    include: { provider: true, ...TOOL_INCLUDE },
  });
}

export async function listConversations(
  workspaceId: string,
  agentIds: string[],
  options?: { includeExternal?: boolean },
) {
  const include = {
    agent: { select: { runtimeKind: true, retiredAt: true } },
    agentRevision: { select: { agentId: true } },
    publicApiConversation: { select: { id: true } },
    externalConversation: { select: EXTERNAL_APP_SOURCE_SELECT },
  };
  const [conversations, externalConversations] = await Promise.all([
    db.conversation.findMany({
      where: {
        agentId: { in: agentIds },
        agent: { workspaceId },
        workSession: null,
        prewarmedById: null,
        externalConversation: { is: null },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 200,
      include,
    }),
    options?.includeExternal && agentIds.length > 0
      ? db.conversation.findMany({
          where: {
            agentId: { in: agentIds },
            agent: { workspaceId },
            workSession: null,
            prewarmedById: null,
            externalConversation: { isNot: null },
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: 100,
          include,
        })
      : Promise.resolve([]),
  ]);
  return [...conversations, ...externalConversations].map((conversation) => ({
    ...conversation,
    externalApp: toExternalAppSource(conversation.externalConversation),
    readOnly:
      Boolean(conversation.externalConversation) ||
      conversation.agent.runtimeKind !== "pi-sdk" ||
      Boolean(conversation.agent.retiredAt) ||
      conversation.legacyRevisionUnresolved ||
      !conversation.agentRevisionId ||
      conversation.agentRevision?.agentId !== conversation.agentId,
  }));
}

export async function getConversation(
  conversationId: string,
  workspaceId: string,
  options?: { includeExternal?: boolean },
) {
  const conversation = await db.conversation.findFirst({
    where: {
      id: conversationId,
      agent: { workspaceId },
      ...(options?.includeExternal
        ? {}
        : { externalConversation: { is: null } }),
    },
    include: {
      messages: {
        where: { supersededAt: null },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      },
      publicApiConversation: { select: { id: true } },
      externalConversation: { select: EXTERNAL_APP_SOURCE_SELECT },
      workSession: {
        select: {
          id: true,
          runtimeKind: true,
          agentRevisionId: true,
          legacyRevisionUnresolved: true,
        },
      },
      agentRevision: { select: { agentId: true, version: true, config: true } },
      sandbox: {
        select: {
          id: true,
          name: true,
          kind: true,
          deploymentId: true,
          deployment: { select: { status: true } },
        },
      },
      agent: {
        select: {
          runtimeKind: true,
          retiredAt: true,
        },
      },
    },
  });
  if (!conversation) return null;
  const parsed = AgentRevisionConfigSchema.safeParse(
    conversation.agentRevision?.config,
  );
  const config = parsed.success ? parsed.data : null;
  const work = conversation.workSession;
  const readOnly =
    Boolean(conversation.externalConversation) ||
    conversation.agent.runtimeKind !== "pi-sdk" ||
    Boolean(conversation.agent.retiredAt) ||
    conversation.legacyRevisionUnresolved ||
    !conversation.agentRevisionId ||
    !config ||
    config.runtimeKind !== conversation.agent.runtimeKind ||
    conversation.agentRevision?.agentId !== conversation.agentId ||
    Boolean(
      work &&
        (work.legacyRevisionUnresolved ||
          work.runtimeKind !== config.runtimeKind ||
          work.agentRevisionId !== conversation.agentRevisionId),
    );
  const storedOverride = conversation.modelOverride as {
    providerId?: unknown;
    model?: unknown;
  } | null;
  const overrideProvider =
    typeof storedOverride?.providerId === "string"
      ? await db.modelProvider.findFirst({
          where: { id: storedOverride.providerId, workspaceId },
          select: { name: true },
        })
      : null;
  const modelOverride =
    typeof storedOverride?.providerId === "string" &&
    typeof storedOverride.model === "string"
      ? {
          providerId: storedOverride.providerId,
          model: storedOverride.model,
          providerName: overrideProvider?.name ?? null,
        }
      : null;
  return {
    ...conversation,
    externalApp: toExternalAppSource(conversation.externalConversation),
    modelOverride,
    readOnly,
    agentRevisionVersion: conversation.agentRevision?.version ?? null,
    runtimeKind: config?.runtimeKind ?? null,
    modelName: modelOverride?.model ?? config?.model ?? null,
    contextWindow: null,
    contextWindowEstimated: null,
    boundSandbox: conversation.externalConversation
      ? null
      : (conversation.sandbox ?? null),
  };
}
