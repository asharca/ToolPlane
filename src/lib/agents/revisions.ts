import "server-only";
import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { marketReleaseChecksum } from "@/lib/pi-packages/artifact";
import {
  buildInstalledSkillMarkdown,
  installedSkillExtraFiles,
} from "@/lib/skills/artifact";
import { assertMarketReleasesExecutable } from "@/lib/pi-packages/revocation";
import {
  resolveDockerImageDigest,
  digestDockerVolume,
} from "@/lib/sandboxes/runtime";
import { AGENT_PI_PACKAGES_INCLUDE } from "./pi-package-includes";
import {
  AgentRevisionConfigSchema,
  AgentEnvironmentSnapshotSchema,
  AgentA2APolicySchema,
  AgentSkillSnapshotSchema,
  AgentAdvisorSchema,
} from "./revision-types";
import { GovernanceRulesSchema } from "@/lib/governance/contract";
import type {
  AgentRevisionConfig,
  AgentEnvironmentSnapshot,
} from "./revision-types";
import { resolveAgentPiPackages } from "./resolve";
import {
  pluginTarget,
  resolvePluginResources,
} from "@/lib/plugins/compatibility";
import { missingPluginMcpTools } from "./pi-package-mcp";
import { isSupportedPiVersion, PI_SDK_VERSION } from "./pi-version";
import { assertAgentEnvironmentCredentialReferences } from "./environment-credentials";
import { assertAgentPluginEnvReady } from "@/lib/plugins/env-store";
import { preflightPiSdkCapabilities } from "./sandbox-runtime";
import { nativePiMcpToolName } from "./sandbox-runtime/mcp-extension";
import {
  MCP_RESULT_TO_FILE_TOOL,
  SANDBOX_FILE_TRANSFER_TOOL,
} from "./native-tools";
import {
  mcpDefinitionChecksum,
  prepareSessionMcpDefinition,
  prepareExistingSessionMcpDefinition,
  mcpRuntimeFilesChecksum,
} from "@/lib/process/mcp-definition";
import { ensureWorkspaceMcpDeploymentPinned } from "@/lib/process/mcp-pinning";
import {
  exposedMcpToolNames,
  sameToolNames,
} from "@/lib/workspace/mcp-tool-exposure";
import { readMcpToolCatalog } from "@/lib/process/mcp-tool-catalog";
import { piRuntimeCatalog } from "@/lib/agents/execution/runtime-tool-catalog";
import {
  externalSandboxTools,
  isExternalSandboxAccess,
  narrowExternalSandboxAccess,
} from "@/lib/sandboxes/external";
import { isExecutableAgentRuntimeKind } from "./runtime-kind";
import { preparePiRuntime } from "./pi-runtime";
import { resolveCapabilitySubagents } from "./subagents";
import { resolveAgentModelOverride } from "./turn-model";
import {
  ACP_ENGINE_VERSIONS,
  acpEngineConfigError,
  acpSupportsProvider,
  isAcpEngine,
} from "./acp-engine";

export class AgentRevisionError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = "AgentRevisionError";
  }
}

function assertEnginePin(engine: string | null, config: AgentRevisionConfig) {
  if (
    config.runtimeKind !== "pi-sdk" ||
    config.acpEngine !== (engine ?? undefined)
  )
    throw new AgentRevisionError("ACP_ENGINE_INVALID");
  const error = acpEngineConfigError(config);
  if (error) throw new AgentRevisionError(error);
}

function parsePublicationConfig(value: unknown): AgentRevisionConfig {
  const parsed = AgentRevisionConfigSchema.safeParse(value);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    if (field === "acpEngine" || field === "acpEngineVersion")
      throw new AgentRevisionError("ACP_ENGINE_INVALID");
    throw new AgentRevisionError(
      field === "fallbackModels"
        ? "AGENT_FALLBACK_MODELS_INVALID"
        : field === "roleModels"
          ? "AGENT_ROLE_MODELS_INVALID"
          : "AGENT_REVISION_CONFIG_INVALID",
    );
  }
  return parsed.data;
}

/** Omission selects the published default. An explicit null is unresolved history. */
export async function requireAgentRevision(
  tx: Prisma.TransactionClient,
  agentId: string,
  revisionId?: string | null,
) {
  return loadAgentRevision(tx, agentId, revisionId, "execute");
}

/** A previous engine version remains inspectable as the source of an explicit upgrade. */
export async function readUpgradeSourceRevision(
  tx: Prisma.TransactionClient,
  agentId: string,
  revisionId: string,
) {
  return loadAgentRevision(tx, agentId, revisionId, "upgrade-source");
}

async function loadAgentRevision(
  tx: Prisma.TransactionClient,
  agentId: string,
  revisionId: string | null | undefined,
  purpose: "execute" | "upgrade-source",
) {
  const agent = await tx.agent.findUnique({
    where: { id: agentId },
    select: {
      runtimeKind: true,
      acpEngine: true,
      retiredAt: true,
      currentRevisionVersion: true,
      workspace: { select: { status: true } },
    },
  });
  if (
    !agent ||
    !isExecutableAgentRuntimeKind(agent.runtimeKind) ||
    agent.retiredAt ||
    agent.workspace.status !== "active"
  )
    throw new AgentRevisionError("AGENT_EXECUTION_RETIRED");
  if (revisionId === null)
    throw new AgentRevisionError("AGENT_REVISION_UNRESOLVED");
  const revision =
    revisionId === undefined
      ? await tx.agentRevision.findUnique({
          where: {
            agentId_version: { agentId, version: agent.currentRevisionVersion },
          },
        })
      : await tx.agentRevision.findFirst({
          where: { id: revisionId, agentId },
        });
  if (!revision) throw new AgentRevisionError("AGENT_REVISION_UNRESOLVED");
  const config = AgentRevisionConfigSchema.parse(revision.config);
  if (
    config.runtimeKind !== "pi-sdk" ||
    config.runtimeKind !== agent.runtimeKind
  )
    throw new AgentRevisionError("AGENT_RUNTIME_MISMATCH");
  if (purpose === "execute") assertEnginePin(agent.acpEngine, config);
  else if (config.acpEngine !== (agent.acpEngine ?? undefined))
    throw new AgentRevisionError("ACP_ENGINE_INVALID");
  await assertMarketReleasesExecutable(
    tx,
    config.packages.map((pkg) => pkg.releaseId),
  );
  return { id: revision.id, version: revision.version, config };
}

export const pinCurrentAgentRevision = (
  tx: Prisma.TransactionClient,
  agentId: string,
) => requireAgentRevision(tx, agentId);

/** The single-resource review and publication use the same complete installed artifact. */
export async function captureInstalledSkillSnapshot(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  installedSkillId: string,
) {
  const skill = await tx.installedSkill.findFirst({
    where: { id: installedSkillId, workspaceId, status: "published" },
    include: {
      skill: true,
    },
  });
  if (!skill) throw new AgentRevisionError("resource_binding_unavailable");
  const artifact = {
    name: skill.name ?? skill.skill?.name ?? skill.id,
    slug: skill.slug ?? skill.skill?.slug ?? skill.id,
    description: skill.description ?? skill.skill?.description ?? null,
    markdown: buildInstalledSkillMarkdown(skill),
    files: installedSkillExtraFiles(skill),
  };
  return AgentSkillSnapshotSchema.parse({
    installedSkillId: skill.id,
    ...artifact,
    checksum: marketReleaseChecksum(artifact),
    userInvocable: skill.userInvocable,
    agentInvocable: skill.agentInvocable,
    effort: skill.effort,
  });
}

const captureInclude = {
  servers: {
    select: {
      deploymentId: true,
      allowedToolNames: true,
      toolTimeoutSeconds: true,
      deployment: true,
    },
  },
  skills: { include: { installedSkill: { include: { skill: true } } } },
  knowledgeBases: true,
  sandboxes: { include: { sandbox: true } },
  externalSandboxes: {
    orderBy: { createdAt: "asc" },
    select: { sandboxId: true, access: true },
  },
  piPackages: AGENT_PI_PACKAGES_INCLUDE,
} as const;

/** Resolve and capture attached MCP recipes before entering a revision transaction. */
export async function prepareAgentRevisionMcpDeployments(
  workspaceId: string,
  agentId: string,
) {
  const agent = await db.agent.findFirst({
    where: {
      id: agentId,
      workspaceId,
      runtimeKind: { in: ["pi-sdk"] },
      retiredAt: null,
      workspace: { status: "active" },
    },
    select: { servers: { select: { deploymentId: true } } },
  });
  if (!agent) throw new AgentRevisionError("AGENT_NOT_FOUND");
  for (const { deploymentId } of agent.servers) {
    const deployment = await ensureWorkspaceMcpDeploymentPinned({
      workspaceId,
      deploymentId,
    });
    await prepareSessionMcpDefinition(deployment);
  }
}

/** Capture artifacts, not mutable Skill ids or credentials. Transaction callers must prepare MCP deployments first. */
export async function captureAgentRevisionConfig(
  tx: Prisma.TransactionClient,
  agentId: string,
  environment?: AgentEnvironmentSnapshot,
): Promise<AgentRevisionConfig> {
  if (tx === db) {
    const owner = await db.agent.findUnique({
      where: { id: agentId },
      select: { workspaceId: true },
    });
    if (!owner) throw new AgentRevisionError("AGENT_NOT_FOUND");
    await prepareAgentRevisionMcpDeployments(owner.workspaceId, agentId);
  }
  const agent = await tx.agent.findUnique({
    where: { id: agentId },
    include: captureInclude,
  });
  if (
    !agent ||
    !isExecutableAgentRuntimeKind(agent.runtimeKind) ||
    agent.retiredAt
  )
    throw new AgentRevisionError("AGENT_EXECUTION_RETIRED");
  const previous =
    agent.currentRevisionVersion > 0
      ? await tx.agentRevision.findUnique({
          where: {
            agentId_version: { agentId, version: agent.currentRevisionVersion },
          },
        })
      : null;
  const prior = previous
    ? AgentRevisionConfigSchema.parse(previous.config)
    : null;
  const template = agent.sandboxes.find((link) => link.isDefault)?.sandbox;
  if (
    template?.config &&
    typeof template.config === "object" &&
    !Array.isArray(template.config) &&
    template.config.readOnly === true
  )
    throw new AgentRevisionError("AGENT_EXECUTION_RETIRED");
  const frozenEnvironment =
    environment ??
    prior?.environment ??
    (template?.image
      ? {
          kind: "docker" as const,
          image: await resolveDockerImageDigest(template.image),
          network: template.network,
          piVersion: PI_SDK_VERSION,
          initialSnapshot: null,
          credentialReferences: [],
        }
      : null);
  if (!frozenEnvironment)
    throw new AgentRevisionError("AGENT_ENVIRONMENT_REQUIRED");
  if (agent.acpEngine != null && !isAcpEngine(agent.acpEngine))
    throw new AgentRevisionError("ACP_ENGINE_INVALID");
  const packages = resolveAgentPiPackages(agent);
  const advisor = agent.advisor
    ? AgentAdvisorSchema.parse(agent.advisor)
    : undefined;
  let modelProviderIds = prior?.modelProviderIds ?? [];
  // Replacing or disabling the advisor must not retain its exclusive grant.
  // Shared fallback/role providers keep their existing authorization.
  const previousAdvisorProviderId = prior?.advisor?.providerId;
  if (
    previousAdvisorProviderId &&
    previousAdvisorProviderId !== advisor?.providerId &&
    previousAdvisorProviderId !== agent.providerId &&
    !prior?.fallbackModels?.some(
      (target) => target.providerId === previousAdvisorProviderId,
    ) &&
    !Object.values(prior?.roleModels ?? {}).some(
      (target) => target?.providerId === previousAdvisorProviderId,
    )
  ) {
    modelProviderIds = modelProviderIds.filter(
      (id) => id !== previousAdvisorProviderId,
    );
  }
  if (advisor && !modelProviderIds.includes(advisor.providerId))
    modelProviderIds = [...modelProviderIds, advisor.providerId];
  const parsedGovernanceRules =
    Array.isArray(agent.governanceRules) && agent.governanceRules.length > 0
      ? GovernanceRulesSchema.parse(agent.governanceRules)
      : undefined;
  return AgentRevisionConfigSchema.parse({
    schemaVersion: 1,
    runtimeKind: agent.runtimeKind,
    ...(agent.acpEngine
      ? {
          acpEngine: agent.acpEngine,
          acpEngineVersion: ACP_ENGINE_VERSIONS[agent.acpEngine],
        }
      : {}),
    systemPrompt: agent.systemPrompt,
    contextFiles: agent.contextFiles,
    providerId: agent.providerId,
    model: agent.model,
    modelProviderIds,
    ...(prior?.fallbackModels !== undefined
      ? { fallbackModels: prior.fallbackModels }
      : {}),
    ...(prior?.roleModels !== undefined
      ? { roleModels: prior.roleModels }
      : {}),
    ...(advisor ? { advisor } : {}),
    maxSteps: agent.maxSteps,
    ...(agent.reasoningEffort != null
      ? { reasoningEffort: agent.reasoningEffort }
      : {}),
    ...(agent.streamRules != null ? { streamRules: agent.streamRules } : {}),
    toolApproval: agent.toolApproval ?? { mode: "off" },
    ...(parsedGovernanceRules
      ? { governanceRules: parsedGovernanceRules }
      : {}),
    ...(agent.toolDiscoveryMode === "deferred"
      ? { toolDiscoveryMode: "deferred" as const }
      : {}),
    secretObfuscation: agent.secretObfuscation,
    ...(agent.taskTimeoutSeconds != null
      ? { taskTimeoutSeconds: agent.taskTimeoutSeconds }
      : {}),
    ...(agent.mcpToolTimeoutSeconds != null
      ? { mcpToolTimeoutSeconds: agent.mcpToolTimeoutSeconds }
      : {}),
    disabledBuiltinTools: agent.disabledBuiltinTools,
    optionalBuiltinTools: agent.optionalBuiltinTools,
    sandboxTemplateId: template?.id ?? null,
    environment: frozenEnvironment,
    // The dedicated computer follows the live switch, never a revision pin.
    externalSandboxes: agent.externalSandboxes.flatMap(
      ({ sandboxId, access }) =>
        sandboxId === agent.computerSandboxId ? [] : [{ sandboxId, access }],
    ),
    // Dynamic native roles and platform A2A use no hand-authored definition pins.
    subagents: [],
    subagentMode: agent.subagentMode,
    nativeSubagentPolicy: {
      maxConcurrency: agent.nativeSubagentMaxConcurrency,
      maxDepth: agent.nativeSubagentMaxDepth,
    },
    skills: agent.skills.map(({ installedSkill: skill }) => {
      const artifact = {
        name: skill.name ?? skill.skill?.name ?? skill.id,
        slug: skill.slug ?? skill.skill?.slug ?? skill.id,
        description: skill.description ?? skill.skill?.description ?? null,
        markdown: buildInstalledSkillMarkdown(skill),
        files: installedSkillExtraFiles(skill),
      };
      return {
        installedSkillId: skill.id,
        ...artifact,
        checksum: marketReleaseChecksum(artifact),
        userInvocable: skill.userInvocable,
        agentInvocable: skill.agentInvocable,
        effort: skill.effort,
      };
    }),
    knowledgeBaseIds: agent.knowledgeBases.map(
      (entry) => entry.knowledgeBaseId,
    ),
    packages: packages.map((pkg) => ({
      marketInstallId: pkg.marketInstallId,
      releaseId: pkg.releaseId,
      integrity: pkg.checksum,
    })),
    // The live binding is authoritative: `all` bindings are kept equal to the
    // catalog, `selected` bindings hold the user's explicit subset.
    mcpGrants: await Promise.all(
      agent.servers.map(
        async ({
          deploymentId,
          deployment,
          allowedToolNames,
          toolTimeoutSeconds,
        }) => ({
          deploymentId,
          ...(await prepareSessionMcpDefinition(deployment, {
            prepare: false,
          })),
          runtimeFilesChecksum: await mcpRuntimeFilesChecksum(tx, deploymentId),
          allowedToolNames: exposedMcpToolNames(deployment, allowedToolNames),
          ...(toolTimeoutSeconds != null ? { toolTimeoutSeconds } : {}),
        }),
      ),
    ),
    a2a: {
      inboundEnabled: agent.a2aInboundEnabled,
      outboundEnabled: agent.a2aOutboundEnabled,
      policy: AgentA2APolicySchema.parse(
        agent.a2aPolicy ?? { schemaVersion: 1, targets: [] },
      ),
    },
  });
}

async function validateRevisionAuthorization(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  agentId: string,
  config: AgentRevisionConfig,
) {
  const agent = await tx.agent.findFirst({
    where: {
      id: agentId,
      workspaceId,
      runtimeKind: config.runtimeKind,
      retiredAt: null,
      workspace: { status: "active" },
    },
    include: captureInclude,
  });
  if (!agent) throw new AgentRevisionError("AGENT_EXECUTION_RETIRED");
  assertEnginePin(agent.acpEngine, config);
  if (
    agent.acpEngine &&
    (!isDeepStrictEqual(
      config.toolApproval ?? { mode: "off" },
      agent.toolApproval ?? { mode: "off" },
    ) ||
      !isDeepStrictEqual(
        config.governanceRules ?? [],
        agent.governanceRules ?? [],
      ) ||
      !isDeepStrictEqual(config.streamRules ?? [], agent.streamRules ?? []) ||
      agent.disabledBuiltinTools.length > 0)
  )
    throw new AgentRevisionError("AGENT_REVISION_CONFLICT");
  if (
    (config.optionalBuiltinTools ?? []).some(
      (name) => !agent.optionalBuiltinTools.includes(name),
    )
  )
    throw new AgentRevisionError("AGENT_GRANT_REVOKED");
  if ((config.subagentMode ?? "platform") !== agent.subagentMode)
    throw new AgentRevisionError("SUBAGENT_MODE_CONFLICT");
  if (
    config.subagentMode === "native" &&
    (!config.nativeSubagentPolicy ||
      config.nativeSubagentPolicy.maxConcurrency >
        agent.nativeSubagentMaxConcurrency ||
      config.nativeSubagentPolicy.maxDepth > agent.nativeSubagentMaxDepth)
  )
    throw new AgentRevisionError("SUBAGENT_POLICY_REVOKED");
  if (config.providerId && config.providerId !== agent.providerId)
    throw new AgentRevisionError("AGENT_PROVIDER_REVOKED");
  if (agent.acpEngine && config.providerId) {
    const provider = await tx.modelProvider.findFirst({
      where: { id: config.providerId, workspaceId },
      select: { format: true },
    });
    if (!provider || !acpSupportsProvider(agent.acpEngine, provider.format))
      throw new AgentRevisionError("AGENT_MODEL_UNAVAILABLE");
  }
  const targets = [
    ...(config.fallbackModels ?? []),
    ...Object.values(config.roleModels ?? {}).filter(
      (target) => target !== undefined,
    ),
  ];
  const selectedProviders = new Set([
    agent.providerId,
    ...targets.map((target) => target.providerId),
    ...(agent.advisor
      ? [AgentAdvisorSchema.parse(agent.advisor).providerId]
      : []),
  ]);
  if (config.modelProviderIds.some((id) => !selectedProviders.has(id)))
    throw new AgentRevisionError("AGENT_PROVIDER_REVOKED");
  for (const target of targets) {
    if (!config.modelProviderIds.includes(target.providerId))
      throw new AgentRevisionError("AGENT_PROVIDER_REVOKED");
    try {
      if (!/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/.test(target.model))
        throw new Error("invalid model gateway target");
      const { provider } = await resolveAgentModelOverride(
        workspaceId,
        target,
        config.runtimeKind,
        tx,
      );
      const url = new URL(provider.baseUrl);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password
      )
        throw new Error("invalid gateway");
    } catch {
      throw new AgentRevisionError("AGENT_MODEL_UNAVAILABLE");
    }
  }
  if (config.advisor) {
    const provider = await tx.modelProvider.findFirst({
      where: {
        id: config.advisor.providerId,
        workspaceId,
      },
    });
    if (
      !provider?.apiKey.trim() ||
      !provider.models.includes(config.advisor.model)
    )
      throw new AgentRevisionError("AGENT_PROVIDER_REVOKED");
  }
  const skills = new Set(agent.skills.map((entry) => entry.installedSkillId));
  const knowledge = new Set(
    agent.knowledgeBases.map((entry) => entry.knowledgeBaseId),
  );
  const deployments = new Set(agent.servers.map((entry) => entry.deploymentId));
  if (
    config.skills.some((skill) => !skills.has(skill.installedSkillId)) ||
    config.knowledgeBaseIds.some((id) => !knowledge.has(id)) ||
    config.mcpGrants.some((grant) => !deployments.has(grant.deploymentId))
  )
    throw new AgentRevisionError("AGENT_GRANT_REVOKED");
  for (const pinned of config.externalSandboxes) {
    const live = agent.externalSandboxes.find(
      (entry) => entry.sandboxId === pinned.sandboxId,
    );
    if (
      !live ||
      !isExternalSandboxAccess(live.access) ||
      narrowExternalSandboxAccess(pinned.access, live.access) !== pinned.access
    )
      throw new AgentRevisionError("AGENT_GRANT_REVOKED");
  }
  for (const grant of config.mcpGrants) {
    const deployment = agent.servers.find(
      (entry) => entry.deploymentId === grant.deploymentId,
    )?.deployment;
    const liveTools =
      agent.servers.find((entry) => entry.deploymentId === grant.deploymentId)
        ?.allowedToolNames ?? [];
    if (grant.allowedToolNames.some((name) => !liveTools.includes(name)))
      throw new AgentRevisionError("AGENT_GRANT_REVOKED");
    if (
      !deployment ||
      grant.definitionChecksum !== mcpDefinitionChecksum(deployment) ||
      grant.runtimeFilesChecksum !==
        (await mcpRuntimeFilesChecksum(tx, grant.deploymentId))
    )
      throw new AgentRevisionError("MCP_DEFINITION_CHANGED");
    const prepared = await prepareExistingSessionMcpDefinition(
      deployment,
      grant.runtimeImageDigest,
    );
    if (prepared.runtimeImageDigest !== grant.runtimeImageDigest)
      throw new AgentRevisionError("MCP_DEFINITION_CHANGED");
  }
  for (const skill of config.skills) {
    if (
      skill.checksum !==
      marketReleaseChecksum({
        name: skill.name,
        slug: skill.slug,
        description: skill.description,
        markdown: skill.markdown,
        files: skill.files,
      })
    )
      throw new AgentRevisionError("AGENT_SKILL_CHECKSUM_MISMATCH");
  }
  if (
    (config.a2a.inboundEnabled && !agent.a2aInboundEnabled) ||
    (config.a2a.outboundEnabled && !agent.a2aOutboundEnabled)
  )
    throw new AgentRevisionError("AGENT_A2A_GRANT_REVOKED");
  const livePolicy = AgentA2APolicySchema.parse(
    agent.a2aPolicy ?? { schemaVersion: 1, targets: [] },
  );
  for (const target of config.a2a.policy.targets) {
    const matches = livePolicy.targets.filter(
      (entry) =>
        entry.kind === target.kind && entry.targetId === target.targetId,
    );
    const liveTarget = matches[0];
    if (
      matches.length !== 1 ||
      !liveTarget ||
      target.capabilityIds.some(
        (id) => !liveTarget.capabilityIds.includes(id),
      ) ||
      target.maxCalls > liveTarget.maxCalls ||
      target.maxDepth > liveTarget.maxDepth ||
      target.maxConcurrent > liveTarget.maxConcurrent ||
      target.timeoutSeconds > liveTarget.timeoutSeconds ||
      target.maxInputBytes > liveTarget.maxInputBytes ||
      (liveTarget.budget &&
        (!target.budget ||
          target.budget.currency !== liveTarget.budget.currency ||
          target.budget.maxAuthorizedCostMicros >
            liveTarget.budget.maxAuthorizedCostMicros ||
          target.budget.authorizedCostPerCallMicros <
            liveTarget.budget.authorizedCostPerCallMicros))
    )
      throw new AgentRevisionError("AGENT_A2A_GRANT_REVOKED");
  }
  const packages = [];
  let retainedRevisionId: string | undefined;
  for (const pin of config.packages) {
    const binding = agent.piPackages.find(
      (entry) =>
        entry.marketInstallId === pin.marketInstallId &&
        entry.releaseId === pin.releaseId,
    );
    if (
      binding?.marketInstall.status !== "ready" ||
      binding.marketInstall.listing.status !== "published"
    ) {
      const retained = await tx.agentRevision.findFirst({
        where: {
          agentId,
          config: { path: ["packages"], array_contains: [pin] },
        },
        select: { id: true },
      });
      if (!retained) throw new AgentRevisionError("PI_PACKAGE_UNAVAILABLE");
      retainedRevisionId = retained.id;
    }
    const marketInstall =
      binding?.marketInstall ??
      (await tx.marketInstall.findFirst({
        where: { id: pin.marketInstallId, targetWorkspaceId: workspaceId },
        include: { listing: true },
      }));
    const release =
      binding?.release ??
      (await tx.marketRelease.findUnique({ where: { id: pin.releaseId } }));
    if (!marketInstall || !release || release.checksum !== pin.integrity)
      throw new AgentRevisionError("PI_PACKAGE_UNAVAILABLE");
    packages.push({
      marketInstallId: pin.marketInstallId,
      marketInstall,
      releaseId: pin.releaseId,
      release,
    });
  }
  const resolvedPackages = resolveAgentPiPackages({
    ...agent,
    piPackages: packages,
    agentRevisionId: retainedRevisionId,
  });
  const target = pluginTarget(config);
  const grants = config.mcpGrants.map((grant) => {
    const live = agent.servers.find(
      (item) => item.deploymentId === grant.deploymentId,
    );
    return {
      deploymentId: grant.deploymentId,
      allowedToolNames: live
        ? exposedMcpToolNames(live.deployment, grant.allowedToolNames)
        : [],
    };
  });
  for (const pkg of resolvedPackages) {
    const binding = packages.find(
      (item) => item.marketInstallId === pkg.marketInstallId,
    );
    const snapshot = pkg.manifest.package;
    if (
      !binding ||
      resolvePluginResources(snapshot, target).compatibility.status ===
        "unsupported"
    )
      throw new AgentRevisionError("PI_PACKAGE_UNAVAILABLE");
    if (
      missingPluginMcpTools(
        snapshot.toolplane?.mcp,
        binding.marketInstall.resourceMap,
        grants,
      ).length
    )
      throw new AgentRevisionError("AGENT_GRANT_REVOKED");
  }
  await assertMarketReleasesExecutable(
    tx,
    config.packages.map((pkg) => pkg.releaseId),
  );
  const children = await resolveCapabilitySubagents(
    tx,
    workspaceId,
    agentId,
    config,
  );
  if (children.length !== (config.subagents?.length ?? 0))
    throw new AgentRevisionError("SUBAGENT_REVOKED");
  if (config.nativeRoleModels?.length)
    throw new AgentRevisionError("AGENT_EXECUTION_RETIRED");
  await assertAgentEnvironmentCredentialReferences(
    tx,
    workspaceId,
    agentId,
    config.environment.credentialReferences,
  );
  try {
    await assertAgentPluginEnvReady(
      tx,
      workspaceId,
      packages,
      config.environment.credentialReferences.map((ref) => ref.name),
    );
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === "PI_PACKAGE_ENV_INCOMPLETE" ||
        error.message === "PI_PACKAGE_ENV_CONFLICT")
    ) {
      throw new AgentRevisionError(error.message);
    }
    throw error;
  }
  return { servers: agent.servers, resolvedPackages };
}

export type PublishAgentRevisionInput = {
  expectedRevisionId: string | null;
  config?: unknown;
  environment?: AgentEnvironmentSnapshot;
};

type RevisionPublication = {
  expectedRevisionId: string | null;
  config: unknown;
  purpose?: "candidate" | "rollback" | "published";
};

function revisionCapabilities(
  config: AgentRevisionConfig,
  authorized: Awaited<ReturnType<typeof validateRevisionAuthorization>>,
) {
  const nativeToolNames = config.mcpGrants.flatMap((grant, serverIndex) => {
    const deployment = authorized.servers.find(
      (entry) => entry.deploymentId === grant.deploymentId,
    )?.deployment;
    if (!deployment) throw new AgentRevisionError("AGENT_GRANT_REVOKED");
    return readMcpToolCatalog(deployment.installCfg)
      .filter(
        (tool) =>
          grant.allowedToolNames.includes(tool.name) &&
          (deployment.mcpToolExposure !== "allowlist" ||
            deployment.mcpAllowedTools.includes(tool.name)),
      )
      .map((tool, toolIndex) =>
        nativePiMcpToolName(serverIndex, toolIndex, tool.name),
      );
  });
  if (nativeToolNames.length || config.externalSandboxes.length)
    nativeToolNames.push(MCP_RESULT_TO_FILE_TOOL);
  // Session servers: MCP grants, then external sandboxes, then the task server.
  for (const [index, entry] of config.externalSandboxes.entries())
    nativeToolNames.push(
      ...externalSandboxTools(entry.access).map((tool, toolIndex) =>
        nativePiMcpToolName(config.mcpGrants.length + index, toolIndex, tool),
      ),
    );
  nativeToolNames.push(
    ...piRuntimeCatalog(
      config.a2a.outboundEnabled,
      config.optionalBuiltinTools,
    ).map((tool, toolIndex) =>
      nativePiMcpToolName(
        config.mcpGrants.length + config.externalSandboxes.length,
        toolIndex,
        tool.name,
      ),
    ),
  );
  if (config.externalSandboxes.length)
    nativeToolNames.push(SANDBOX_FILE_TRANSFER_TOOL);
  return {
    pluginTarget: pluginTarget(config),
    optionalBuiltinTools: config.optionalBuiltinTools,
    piPackages: authorized.resolvedPackages,
    skills: config.skills.map((skill) => ({
      skillId: null,
      skill: null,
      name: skill.name,
      slug: skill.slug,
      content: skill.markdown,
      files: skill.files,
      userInvocable: skill.userInvocable,
      agentInvocable: skill.agentInvocable,
    })),
    toolNames: nativeToolNames,
  };
}

async function publicationSnapshot(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  agentId: string,
  config: AgentRevisionConfig,
) {
  const initialSnapshot = config.environment.initialSnapshot;
  if (initialSnapshot) {
    const snapshot = await tx.sandboxSnapshot.findFirst({
      where: {
        id: initialSnapshot.snapshotId,
        volumeName: initialSnapshot.volumeName,
        status: "ready",
        sandboxId: config.sandboxTemplateId ?? "",
        sandbox: { workspaceId, agentLinks: { some: { agentId } } },
      },
      select: { id: true, updatedAt: true },
    });
    if (!snapshot)
      throw new AgentRevisionError("AGENT_INITIAL_SNAPSHOT_INVALID");
    return snapshot;
  }
  return null;
}

async function preparePublication(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  agentId: string,
  input: RevisionPublication,
) {
  const config = parsePublicationConfig(input.config);
  if (config.subagents?.length)
    throw new AgentRevisionError("SUBAGENT_AUTHORING_RETIRED");
  if (!isExecutableAgentRuntimeKind(config.runtimeKind))
    throw new AgentRevisionError("AGENT_EXECUTION_RETIRED");
  AgentEnvironmentSnapshotSchema.parse(config.environment);
  if (config.runtimeKind === "pi-sdk") {
    if (!isSupportedPiVersion(config.environment.piVersion))
      throw new AgentRevisionError("PI_SDK_VERSION_MISMATCH");
    // Legacy pins run on the installed SDK, so republished configs record it.
    config.environment.piVersion = PI_SDK_VERSION;
  }
  // The dedicated computer follows the live switch; new revisions never pin it.
  const owner = await tx.agent.findFirst({
    where: { id: agentId, workspaceId },
    select: { computerSandboxId: true },
  });
  const computerIds = [config.computerSandboxId, owner?.computerSandboxId];
  delete config.computerSandboxId;
  config.externalSandboxes = config.externalSandboxes.filter(
    (entry) => !computerIds.includes(entry.sandboxId),
  );
  if (input.expectedRevisionId && !input.purpose) {
    const existing = await tx.agentRevision.findFirst({
      where: { id: input.expectedRevisionId, agentId, agent: { workspaceId } },
      select: { config: true },
    });
    if (existing && isDeepStrictEqual(existing.config, config))
      return { config, unchanged: true } as const;
  }
  const authorized = await validateRevisionAuthorization(
    tx,
    workspaceId,
    agentId,
    config,
  );
  const snapshot = await publicationSnapshot(tx, workspaceId, agentId, config);
  const initial = config.environment.initialSnapshot;
  if (
    initial &&
    (await digestDockerVolume(initial.volumeName)) !== initial.checksum
  )
    throw new AgentRevisionError("AGENT_INITIAL_SNAPSHOT_INVALID");
  const capabilities = revisionCapabilities(config, authorized);
  await preflightPiSdkCapabilities(capabilities);
  return { config, unchanged: false, snapshot, capabilities } as const;
}

export async function publishAgentRevisionInTransaction(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  agentId: string,
  input: RevisionPublication,
) {
  const prepared = await preparePublication(tx, workspaceId, agentId, input);
  return commitPublication(tx, workspaceId, agentId, input, prepared);
}

async function commitPublication(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  agentId: string,
  input: RevisionPublication,
  prepared: Awaited<ReturnType<typeof preparePublication>>,
) {
  await tx.$queryRaw`SELECT id FROM "Agent" WHERE id=${agentId} AND "workspaceId"=${workspaceId} FOR UPDATE`;
  const owner = await tx.agent.findFirst({
    where: { id: agentId, workspaceId },
    select: { currentRevisionVersion: true },
  });
  if (!owner) throw new AgentRevisionError("AGENT_NOT_FOUND");
  const current = owner.currentRevisionVersion
    ? await tx.agentRevision.findUnique({
        where: {
          agentId_version: { agentId, version: owner.currentRevisionVersion },
        },
        select: { id: true },
      })
    : null;
  if ((current?.id ?? null) !== input.expectedRevisionId)
    throw new AgentRevisionError("AGENT_REVISION_CONFLICT");
  const { config } = prepared;
  const authorized = await validateRevisionAuthorization(
    tx,
    workspaceId,
    agentId,
    config,
  );
  if (prepared.unchanged && current)
    return { id: current.id, version: owner.currentRevisionVersion, config };
  if (
    prepared.unchanged ||
    !isDeepStrictEqual(
      prepared.capabilities,
      revisionCapabilities(config, authorized),
    )
  )
    throw new AgentRevisionError("AGENT_REVISION_CONFLICT");
  if (
    !isDeepStrictEqual(
      prepared.snapshot,
      await publicationSnapshot(tx, workspaceId, agentId, config),
    )
  )
    throw new AgentRevisionError("AGENT_INITIAL_SNAPSHOT_INVALID");
  // Candidates consume sequence numbers but never become the default implicitly.
  const latest = await tx.agentRevision.aggregate({
    where: { agentId },
    _max: { version: true },
  });
  const revision = await tx.agentRevision.create({
    data: {
      agentId,
      version: (latest._max.version ?? 0) + 1,
      parentRevisionId: current?.id ?? null,
      purpose: input.purpose ?? "published",
      config: config as Prisma.InputJsonValue,
    },
  });
  if (input.purpose !== "candidate")
    await tx.agent.update({
      where: { id: agentId },
      data: { currentRevisionVersion: revision.version },
    });
  return { id: revision.id, version: revision.version, config };
}

/**
 * Follow MCP catalog, exposure and recipe changes for MCP grants the current
 * revision already holds. Publishes the applied configuration with only those
 * grants refreshed; unapplied Agent edits are never published here. Returns the
 * new revision, or null when the applied grants are already current.
 */
export async function refreshAgentRevisionMcpGrants(
  workspaceId: string,
  agentId: string,
) {
  const agent = await db.agent.findFirst({
    where: {
      id: agentId,
      workspaceId,
      runtimeKind: { in: ["pi-sdk"] },
      retiredAt: null,
    },
    select: {
      currentRevisionVersion: true,
      servers: { include: { deployment: true } },
    },
  });
  if (!agent?.currentRevisionVersion) return null;
  const current = await db.agentRevision.findUnique({
    where: {
      agentId_version: { agentId, version: agent.currentRevisionVersion },
    },
  });
  if (!current) return null;
  const applied = AgentRevisionConfigSchema.parse(current.config);
  const recipeChanged = async (
    grant: AgentRevisionConfig["mcpGrants"][number],
    deployment: Parameters<typeof mcpDefinitionChecksum>[0],
  ) =>
    grant.definitionChecksum !== mcpDefinitionChecksum(deployment) ||
    grant.runtimeFilesChecksum !==
      (await mcpRuntimeFilesChecksum(db, grant.deploymentId));
  let stale = false;
  for (const grant of applied.mcpGrants) {
    const binding = agent.servers.find(
      (entry) => entry.deploymentId === grant.deploymentId,
    );
    if (!binding) continue;
    if (await recipeChanged(grant, binding.deployment)) {
      // Image capture must happen outside the publication transaction.
      await ensureWorkspaceMcpDeploymentPinned({
        workspaceId,
        deploymentId: grant.deploymentId,
      });
      await prepareSessionMcpDefinition(binding.deployment);
      stale = true;
    } else if (
      !sameToolNames(
        grant.allowedToolNames,
        exposedMcpToolNames(binding.deployment, binding.allowedToolNames),
      )
    )
      stale = true;
  }
  if (!stale) return null;
  const live = await db.agent.findFirst({
    where: { id: agentId, workspaceId },
    select: {
      servers: { include: { deployment: true } },
      externalSandboxes: { select: { sandboxId: true, access: true } },
    },
  });
  if (!live) throw new AgentRevisionError("AGENT_NOT_FOUND");
  const mcpGrants = await Promise.all(
    applied.mcpGrants.map(async (grant) => {
      const binding = live.servers.find(
        (entry) => entry.deploymentId === grant.deploymentId,
      );
      // A removed binding is a revocation; runtime already narrows it.
      if (!binding) return grant;
      return {
        ...grant,
        ...(await prepareSessionMcpDefinition(binding.deployment, {
          prepare: false,
        })),
        runtimeFilesChecksum: await mcpRuntimeFilesChecksum(
          db,
          grant.deploymentId,
        ),
        allowedToolNames: exposedMcpToolNames(
          binding.deployment,
          binding.allowedToolNames,
        ),
      };
    }),
  );
  // Never widen: keep only still-attached sandboxes at the lower access.
  const externalSandboxes = applied.externalSandboxes.flatMap((entry) => {
    const attached = live.externalSandboxes.find(
      (item) => item.sandboxId === entry.sandboxId,
    );
    return attached && isExternalSandboxAccess(attached.access)
      ? [
          {
            sandboxId: entry.sandboxId,
            access: narrowExternalSandboxAccess(entry.access, attached.access),
          },
        ]
      : [];
  });
  // Publication drops the historical computer pin; it follows the live switch.
  return publishAgentRevision(workspaceId, agentId, {
    expectedRevisionId: current.id,
    config: { ...applied, mcpGrants, externalSandboxes },
  });
}

/** Removing a default package grants nothing; preserve all other applied scopes, even revoked ones. */
export async function removeAgentRevisionPackageInTransaction(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  agentId: string,
  expectedRevisionId: string,
  marketInstallId: string,
) {
  await tx.$queryRaw`SELECT id FROM "Agent" WHERE id=${agentId} AND "workspaceId"=${workspaceId} FOR UPDATE`;
  const owner = await tx.agent.findFirst({
    where: { id: agentId, workspaceId },
    select: {
      currentRevisionVersion: true,
      runtimeKind: true,
      retiredAt: true,
    },
  });
  if (!owner) throw new AgentRevisionError("AGENT_NOT_FOUND");
  if (!isExecutableAgentRuntimeKind(owner.runtimeKind) || owner.retiredAt)
    throw new AgentRevisionError("AGENT_EXECUTION_RETIRED");
  const current = await tx.agentRevision.findUnique({
    where: {
      agentId_version: { agentId, version: owner.currentRevisionVersion },
    },
  });
  if (!current) throw new AgentRevisionError("AGENT_REVISION_UNRESOLVED");
  if (current.id !== expectedRevisionId)
    throw new AgentRevisionError("AGENT_REVISION_CONFLICT");
  const applied = AgentRevisionConfigSchema.parse(current.config);
  const config = {
    ...applied,
    packages: applied.packages.filter(
      (pkg) => pkg.marketInstallId !== marketInstallId,
    ),
    ...(applied.nativeRoleModels !== undefined
      ? {
          nativeRoleModels: applied.nativeRoleModels.filter(
            (role) => role.marketInstallId !== marketInstallId,
          ),
        }
      : {}),
  };
  const revision = await tx.agentRevision.create({
    data: {
      agentId,
      version: owner.currentRevisionVersion + 1,
      config: config as Prisma.InputJsonValue,
    },
  });
  await tx.agent.update({
    where: { id: agentId },
    data: { currentRevisionVersion: revision.version },
  });
  return { id: revision.id, version: revision.version, config };
}

export async function publishAgentRevision(
  workspaceId: string,
  agentId: string,
  input: PublishAgentRevisionInput,
) {
  const owner = await db.agent.findFirst({
    where: { id: agentId, workspaceId },
    select: { id: true },
  });
  if (!owner) throw new AgentRevisionError("AGENT_NOT_FOUND");
  const config =
    input.config === undefined
      ? await captureAgentRevisionConfig(db, agentId, input.environment)
      : input.config;
  const preparedConfig = parsePublicationConfig(config);
  if (!isExecutableAgentRuntimeKind(preparedConfig.runtimeKind))
    throw new AgentRevisionError("AGENT_EXECUTION_RETIRED");
  if (preparedConfig.runtimeKind === "pi-sdk") await preparePiRuntime();
  const publication = { ...input, config: preparedConfig };
  const prepared = await preparePublication(
    db,
    workspaceId,
    agentId,
    publication,
  );
  return db.$transaction(
    (tx) => commitPublication(tx, workspaceId, agentId, publication, prepared),
    { timeout: 120_000 },
  );
}

/** Rollback is a newly authorized publication, never a pointer rewind. */
export async function rollbackAgentRevision(
  workspaceId: string,
  agentId: string,
  revisionId: string,
  expectedRevisionId: string,
) {
  const owner = await db.agent.findFirst({
    where: { id: agentId, workspaceId },
    select: { runtimeKind: true },
  });
  if (!owner) throw new AgentRevisionError("AGENT_NOT_FOUND");
  if (owner.runtimeKind === "pi-sdk") await preparePiRuntime();
  const revision = await requireAgentRevision(db, agentId, revisionId);
  const publication = {
    expectedRevisionId,
    config: revision.config,
    purpose: "rollback" as const,
  };
  const prepared = await preparePublication(
    db,
    workspaceId,
    agentId,
    publication,
  );
  return db.$transaction(
    (tx) => commitPublication(tx, workspaceId, agentId, publication, prepared),
    { timeout: 120_000 },
  );
}

/** Immutable execution settings, narrowed by current ownership and revocation. */
export async function resolvePinnedAgent<
  T extends { id: string; workspaceId: string; runtimeKind: string },
>(
  agent: T,
  revisionId: string | null | undefined,
  options?: { workspaceId?: string },
) {
  if (!revisionId) throw new AgentRevisionError("AGENT_REVISION_UNRESOLVED");
  if (options?.workspaceId && options.workspaceId !== agent.workspaceId)
    throw new AgentRevisionError("AGENT_NOT_FOUND");
  return db.$transaction(async (tx) => {
    const { config, id } = await requireAgentRevision(tx, agent.id, revisionId);
    const live = await tx.agent.findFirst({
      where: { id: agent.id, workspaceId: agent.workspaceId },
      include: {
        ...captureInclude,
        knowledgeBases: {
          include: { knowledgeBase: { include: { provider: true } } },
        },
      },
    });
    if (!live) throw new AgentRevisionError("AGENT_NOT_FOUND");
    if (
      live.runtimeKind !== config.runtimeKind ||
      agent.runtimeKind !== config.runtimeKind
    )
      throw new AgentRevisionError("AGENT_RUNTIME_MISMATCH");
    // Draft defaults do not change an immutable session's provider authority.
    const provider = config.providerId
      ? await tx.modelProvider.findFirst({
          where: { id: config.providerId, workspaceId: agent.workspaceId },
          include: { modelRecords: true },
        })
      : null;
    if (config.providerId && !provider?.apiKey.trim())
      throw new AgentRevisionError("AGENT_PROVIDER_REVOKED");
    if (provider && !acpSupportsProvider(config.acpEngine, provider.format))
      throw new AgentRevisionError("AGENT_MODEL_UNAVAILABLE");
    const skillIds = new Set(
      live.skills
        .filter((entry) => entry.installedSkill.status === "published")
        .map((entry) => entry.installedSkillId),
    );
    const deploymentIds = new Set(
      live.servers.map((entry) => entry.deploymentId),
    );
    const approvedPackages = [];
    for (const pin of config.packages) {
      const marketInstall = await tx.marketInstall.findFirst({
        where: {
          id: pin.marketInstallId,
          targetWorkspaceId: agent.workspaceId,
        },
        include: { listing: true },
      });
      const release = await tx.marketRelease.findUnique({
        where: { id: pin.releaseId },
      });
      if (
        !marketInstall ||
        (marketInstall.status !== "ready" &&
          marketInstall.status !== "uninstalled") ||
        !release ||
        release.checksum !== pin.integrity ||
        release.listingId !== marketInstall.listingId
      )
        throw new AgentRevisionError("PI_PACKAGE_UNAVAILABLE");
      approvedPackages.push({
        marketInstallId: pin.marketInstallId,
        marketInstall,
        releaseId: pin.releaseId,
        release,
      });
    }
    const grants = config.mcpGrants
      .filter((grant) => deploymentIds.has(grant.deploymentId))
      .map((grant) => ({
        ...grant,
        allowedToolNames: grant.allowedToolNames.filter((name) =>
          live.servers.some(
            (entry) =>
              entry.deploymentId === grant.deploymentId &&
              entry.allowedToolNames.includes(name),
          ),
        ),
      }));
    const capabilitySubagents = await resolveCapabilitySubagents(
      tx,
      agent.workspaceId,
      agent.id,
      config,
    );
    return {
      ...agent,
      runtimeKind: config.runtimeKind,
      agentRevisionId: id,
      revisionConfig: config,
      // Never inherit a draft mode into a pinned historical session.
      subagentMode: config.subagentMode,
      nativeSubagentMaxConcurrency: Math.min(
        config.nativeSubagentPolicy?.maxConcurrency ?? 1,
        live.nativeSubagentMaxConcurrency,
      ),
      nativeSubagentMaxDepth: Math.min(
        config.nativeSubagentPolicy?.maxDepth ?? 1,
        live.nativeSubagentMaxDepth,
      ),
      systemPrompt: config.systemPrompt,
      contextFiles: config.contextFiles ?? false,
      providerId: config.providerId,
      provider,
      model: config.model,
      maxSteps: config.maxSteps,
      reasoningEffort: config.reasoningEffort ?? null,
      toolApproval: config.toolApproval ?? { mode: "off" },
      secretObfuscation: config.secretObfuscation ?? false,
      toolDiscoveryMode: config.toolDiscoveryMode ?? "eager",
      advisor: config.advisor,
      disabledBuiltinTools: [
        ...new Set([
          ...config.disabledBuiltinTools,
          ...live.disabledBuiltinTools,
        ]),
      ],
      optionalBuiltinTools: (config.optionalBuiltinTools ?? []).filter((name) =>
        live.optionalBuiltinTools.includes(name),
      ),
      servers: grants.map((grant) => ({ deploymentId: grant.deploymentId })),
      mcpToolPolicy: Object.fromEntries(
        grants.map((grant) => [grant.deploymentId, grant.allowedToolNames]),
      ),
      skills: config.skills
        .filter((skill) => skillIds.has(skill.installedSkillId))
        .map((skill) => ({
          installedSkill: {
            id: skill.installedSkillId,
            skillId: null,
            skill: null,
            name: skill.name,
            slug: skill.slug,
            description: skill.description,
            content: skill.markdown,
            files: skill.files,
            userInvocable: skill.userInvocable,
            agentInvocable: skill.agentInvocable,
            effort: skill.effort,
            status: "published",
          },
        })),
      piPackages: approvedPackages,
      toolkits: [],
      subAgents: [],
      capabilitySubagents,
      knowledgeBases: live.knowledgeBases.filter((entry) =>
        config.knowledgeBaseIds.includes(entry.knowledgeBaseId),
      ),
      a2aInboundEnabled: config.a2a.inboundEnabled && live.a2aInboundEnabled,
      a2aOutboundEnabled: config.a2a.outboundEnabled && live.a2aOutboundEnabled,
    };
  });
}
