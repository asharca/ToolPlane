import "server-only";
import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import {
  AgentRevisionConfigSchema,
  type AgentRevisionConfig,
} from "./revision-types";
import { readUpgradeSourceRevision, requireAgentRevision } from "./revisions";
import { resolveModelContext } from "./model";
import { resolvePiSessionPackages } from "./pi-session-packages";
import {
  acquireConversationOperation,
  conversationOperationKey,
} from "./conversation-operations";
import {
  AgentExecutionBusyError,
  withAgentExecutionLease,
} from "./agent-execution-gate";
import {
  buildRevisionChangelogPage,
  diffRevisionMcpGrants,
  REVISION_CHANGELOG_PAGE_SIZE,
  revisionGrantsNewPermissions,
  type RevisionChangedField,
  type RevisionChangelogPage,
  type RevisionUpgradeDiff,
} from "@/lib/revisions/upgrade-diff";
import { stopSessionMcp } from "@/lib/process/session-mcp";
import { killProcess } from "@/lib/process/supervisor";
import { assertRuntimeOwner } from "@/lib/runtime/ownership-state";
import { enqueueSandboxOperation } from "@/lib/sandboxes/lifecycle";
import { removeDockerSandboxContainer } from "@/lib/sandboxes/runtime";
import { narrowExternalSandboxAccess } from "@/lib/sandboxes/external";
import { agentPermissionAdditions } from "./permission-additions";
import { TERMINAL } from "@/lib/a2a/model";
import { localTarget } from "@/lib/a2a/local-policy";
import {
  conversationEntryFilter,
  matchesConversationEntry,
} from "./entry-kinds";

/** Only ingress contexts belonging to this exact session follow its explicit upgrade. */
async function conversationEntryContexts(
  tx: Prisma.TransactionClient,
  input: Scope,
  conversation: {
    id: string;
    sandboxId: string | null;
    workSession: { id: string } | null;
  },
  target: { id: string; version: number },
) {
  const identity = {
    conversation: conversation.id,
    workSession: conversation.workSession?.id,
  };
  const contexts = await tx.a2AContext.findMany({
    where: {
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      targetKind: "local",
      entryBindings: {
        some: conversationEntryFilter(identity),
      },
    },
    select: {
      id: true,
      agentRevisionId: true,
      legacyRevisionUnresolved: true,
      sandboxId: true,
      entryBindings: { select: { kind: true, sourceId: true } },
    },
  });
  const revisionIds = new Set<string>();
  for (const context of contexts) {
    if (
      context.legacyRevisionUnresolved ||
      !context.agentRevisionId ||
      (context.sandboxId && context.sandboxId !== conversation.sandboxId) ||
      context.entryBindings.some(
        (entry) => !matchesConversationEntry(entry, identity),
      )
    )
      throw new AgentConversationRevisionError("readOnly");
    revisionIds.add(context.agentRevisionId);
  }
  const revisionsWithMcpGrants = new Set<string>();
  for (const revisionId of revisionIds) {
    const revision = await readUpgradeSourceRevision(
      tx,
      input.agentId,
      revisionId,
    );
    if (revision.version > target.version)
      throw new AgentConversationRevisionError("targetRevisionNotCurrent");
    if (revision.config.mcpGrants.length > 0)
      revisionsWithMcpGrants.add(revisionId);
  }
  if (contexts.length) {
    const roots = await tx.a2ATask.findMany({
      where: { contextId: { in: contexts.map(({ id }) => id) } },
      select: { id: true, rootTaskId: true },
    });
    if (
      await tx.a2ATask.count({
        where: {
          OR: [
            { contextId: { in: contexts.map(({ id }) => id) } },
            {
              rootTaskId: {
                in: [
                  ...new Set(
                    roots.map(({ id, rootTaskId }) => rootTaskId ?? id),
                  ),
                ],
              },
            },
          ],
          state: { notIn: TERMINAL },
        },
      })
    )
      throw new AgentConversationRevisionError("busy");
  }
  return contexts.map((context) => ({
    ...context,
    hasMcpGrants:
      context.agentRevisionId !== null &&
      revisionsWithMcpGrants.has(context.agentRevisionId),
  }));
}

async function advanceConversationEntryContexts(
  tx: Prisma.TransactionClient,
  input: Scope,
  contexts: readonly {
    id: string;
    agentRevisionId: string | null;
    hasMcpGrants: boolean;
  }[],
  revisionId: string,
) {
  if (!contexts.length) return;
  const target = await localTarget(
    tx,
    input.workspaceId,
    input.agentId,
    "delegation",
    revisionId,
  );
  for (const context of contexts) {
    if (
      context.agentRevisionId &&
      context.agentRevisionId !== revisionId &&
      context.hasMcpGrants
    ) {
      await stopSessionMcp({
        workspaceId: input.workspaceId,
        agentId: input.agentId,
        a2aContextId: context.id,
        agentRevisionId: context.agentRevisionId,
      });
    }
  }
  await tx.a2AContext.updateMany({
    where: {
      id: { in: contexts.map(({ id }) => id) },
      workspaceId: input.workspaceId,
      agentId: input.agentId,
    },
    data: { agentRevisionId: revisionId, targetBinding: target.binding },
  });
}

export class AgentConversationRevisionError extends Error {
  constructor(
    public readonly code: string,
    public readonly status = 409,
  ) {
    super(code);
  }
}

type Scope = {
  workspaceId: string;
  agentId: string;
  conversationId: string;
  targetVersion: number;
};
const equal = isDeepStrictEqual;

function diffSkills(
  from: AgentRevisionConfig["skills"],
  to: AgentRevisionConfig["skills"],
) {
  const before = new Map(from.map((skill) => [skill.installedSkillId, skill]));
  const after = new Map(to.map((skill) => [skill.installedSkillId, skill]));
  return {
    skillsAdded: to
      .filter((skill) => !before.has(skill.installedSkillId))
      .map((skill) => skill.name),
    skillsRemoved: from
      .filter((skill) => !after.has(skill.installedSkillId))
      .map((skill) => skill.name),
    skillsUpdated: to
      .filter((skill) => {
        const previous = before.get(skill.installedSkillId);
        return previous && !equal(previous, skill);
      })
      .map((skill) => skill.name),
  };
}

export function diffAgentRevisions(
  from: { version: number; config: AgentRevisionConfig },
  to: { version: number; config: AgentRevisionConfig },
  name: (id: string) => string | null = () => null,
): RevisionUpgradeDiff {
  const a = from.config,
    b = to.config;
  const mcpTimeouts = (config: AgentRevisionConfig) => {
    const overrides = new Map<string, number>();
    for (const { deploymentId, toolTimeoutSeconds } of config.mcpGrants) {
      if (toolTimeoutSeconds !== undefined)
        overrides.set(deploymentId, toolTimeoutSeconds);
    }
    return [config.mcpToolTimeoutSeconds, overrides];
  };
  const fields: Array<[RevisionChangedField, unknown, unknown]> = [
    ["systemPrompt", a.systemPrompt, b.systemPrompt],
    ["contextFiles", a.contextFiles ?? false, b.contextFiles ?? false],
    [
      "model",
      [
        a.providerId,
        a.model,
        a.modelProviderIds,
        a.nativeRoleModels ?? [],
        a.fallbackModels ?? [],
        a.roleModels ?? {},
        a.advisor ?? null,
      ],
      [
        b.providerId,
        b.model,
        b.modelProviderIds,
        b.nativeRoleModels ?? [],
        b.fallbackModels ?? [],
        b.roleModels ?? {},
        b.advisor ?? null,
      ],
    ],
    ["maxSteps", a.maxSteps, b.maxSteps],
    ["taskTimeout", a.taskTimeoutSeconds ?? null, b.taskTimeoutSeconds ?? null],
    ["mcpToolTimeout", mcpTimeouts(a), mcpTimeouts(b)],
    ["reasoningEffort", a.reasoningEffort ?? null, b.reasoningEffort ?? null],
    ["streamRules", a.streamRules ?? [], b.streamRules ?? []],
    [
      "toolApproval",
      a.runtimeKind === "pi-sdk" ? (a.toolApproval ?? { mode: "off" }) : null,
      b.runtimeKind === "pi-sdk" ? (b.toolApproval ?? { mode: "off" }) : null,
    ],
    [
      "secretObfuscation",
      a.secretObfuscation ?? false,
      b.secretObfuscation ?? false,
    ],
    ["packages", a.packages, b.packages],
    ["knowledge", a.knowledgeBaseIds, b.knowledgeBaseIds],
    [
      "environment",
      [
        a.sandboxTemplateId,
        a.environment,
        a.runtimeKind === "omp"
          ? a.ompConfigChecksum
          : [a.acpEngine, a.acpEngineVersion],
      ],
      [
        b.sandboxTemplateId,
        b.environment,
        b.runtimeKind === "omp"
          ? b.ompConfigChecksum
          : [b.acpEngine, b.acpEngineVersion],
      ],
    ],
    [
      "externalSandboxes",
      [a.externalSandboxes, a.computerSandboxId],
      [b.externalSandboxes, b.computerSandboxId],
    ],
    [
      "builtinTools",
      [a.disabledBuiltinTools, a.optionalBuiltinTools ?? []],
      [b.disabledBuiltinTools, b.optionalBuiltinTools ?? []],
    ],
    [
      "a2a",
      [
        a.a2a,
        a.subagentMode ?? "platform",
        a.subagentMode === "native" || a.optionalBuiltinTools?.includes("task")
          ? a.nativeSubagentPolicy
          : null,
      ],
      [
        b.a2a,
        b.subagentMode ?? "platform",
        b.subagentMode === "native" || b.optionalBuiltinTools?.includes("task")
          ? b.nativeSubagentPolicy
          : null,
      ],
    ],
  ];
  const mcp = diffRevisionMcpGrants(a.mcpGrants, b.mcpGrants, name);
  return {
    fromVersion: from.version,
    toVersion: to.version,
    changedFields: fields
      .filter(([, before, after]) => !equal(before, after))
      .map(([field]) => field),
    ...mcp,
    ...diffSkills(a.skills, b.skills),
    grantsNewPermissions:
      revisionGrantsNewPermissions(mcp) ||
      agentPermissionAdditions(a, b).some(
        (addition) =>
          addition.kind === "delegation" || addition.kind === "acpEngine",
      ) ||
      (b.optionalBuiltinTools ?? []).some(
        (name) => !(a.optionalBuiltinTools ?? []).includes(name),
      ) ||
      (b.runtimeKind === "omp" &&
        (a.runtimeKind !== "omp" ||
          a.ompConfigChecksum !== b.ompConfigChecksum)) ||
      b.externalSandboxes.some((entry) => {
        const before = a.externalSandboxes.find(
          (item) => item.sandboxId === entry.sandboxId,
        );
        return (
          !before ||
          narrowExternalSandboxAccess(before.access, entry.access) !==
            entry.access
        );
      }),
  };
}

async function deploymentNames(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  configs: readonly AgentRevisionConfig[],
) {
  const deployments = await tx.deployment.findMany({
    where: {
      workspaceId,
      id: {
        in: [
          ...new Set(
            configs.flatMap((config) =>
              config.mcpGrants.map((grant) => grant.deploymentId),
            ),
          ),
        ],
      },
    },
    select: { id: true, name: true, server: { select: { name: true } } },
  });
  const names = new Map(
    deployments.map((row) => [row.id, row.name || row.server?.name || null]),
  );
  return (id: string) => names.get(id) ?? null;
}

/** Newest first; each entry compares a revision with the one published before it. */
export async function listAgentRevisionChangelog(input: {
  workspaceId: string;
  agentId: string;
  beforeVersion?: number;
}): Promise<RevisionChangelogPage> {
  const owner = await db.agent.findFirst({
    where: { id: input.agentId, workspaceId: input.workspaceId },
    select: { currentRevisionVersion: true },
  });
  if (!owner) throw new AgentConversationRevisionError("notFound", 404);
  const rows = await db.agentRevision.findMany({
    where: {
      agentId: input.agentId,
      ...(input.beforeVersion ? { version: { lt: input.beforeVersion } } : {}),
    },
    orderBy: { version: "desc" },
    take: REVISION_CHANGELOG_PAGE_SIZE + 1,
    select: { version: true, config: true, createdAt: true },
  });
  const revisions = rows.map((row) => ({
    version: row.version,
    createdAt: row.createdAt,
    config: AgentRevisionConfigSchema.parse(row.config),
  }));
  const name = await deploymentNames(
    db,
    input.workspaceId,
    revisions.map((revision) => revision.config),
  );
  return buildRevisionChangelogPage(
    owner.currentRevisionVersion,
    revisions,
    (from, to) => diffAgentRevisions(from, to, name),
  );
}

async function load(tx: Prisma.TransactionClient, input: Scope) {
  const conversation = await tx.conversation.findFirst({
    where: {
      id: input.conversationId,
      agentId: input.agentId,
      agent: { workspaceId: input.workspaceId },
      externalConversation: { is: null },
    },
    include: {
      workSession: true,
      publicApiConversation: { select: { id: true } },
      sandbox: { include: { deployment: true } },
    },
  });
  if (!conversation || conversation.publicApiConversation)
    throw new AgentConversationRevisionError("notFound", 404);
  const owner = await tx.agent.findFirst({
    where: {
      id: input.agentId,
      workspaceId: input.workspaceId,
      workspace: { status: "active" },
    },
    select: {
      currentRevisionVersion: true,
      runtimeKind: true,
      retiredAt: true,
    },
  });
  if (!owner) throw new AgentConversationRevisionError("notFound", 404);
  const work = conversation.workSession;
  if (
    owner.runtimeKind !== "pi-sdk" ||
    owner.retiredAt ||
    conversation.legacyRevisionUnresolved ||
    !conversation.agentRevisionId ||
    (work &&
      (work.legacyRevisionUnresolved ||
        work.agentId !== input.agentId ||
        work.workspaceId !== input.workspaceId ||
        work.agentRevisionId !== conversation.agentRevisionId))
  )
    throw new AgentConversationRevisionError("readOnly");
  if (input.targetVersion !== owner.currentRevisionVersion)
    throw new AgentConversationRevisionError("targetRevisionNotCurrent");
  const from = await readUpgradeSourceRevision(
    tx,
    input.agentId,
    conversation.agentRevisionId,
  );
  const to = await requireAgentRevision(tx, input.agentId);
  if (to.version < from.version)
    throw new AgentConversationRevisionError("targetRevisionNotCurrent");
  return { conversation, from, to };
}

export async function getAgentConversationRevisionDiff(input: Scope) {
  return db.$transaction(async (tx) => {
    const { from, to } = await load(tx, input);
    const name = await deploymentNames(tx, input.workspaceId, [
      from.config,
      to.config,
    ]);
    return diffAgentRevisions(from, to, name);
  });
}

/** Advance the existing session and volume, never fork or replay its transcript. */
export async function upgradeAgentConversationRevision(
  input: Scope,
  onUpgraded?: (
    tx: Prisma.TransactionClient,
    result: { conversationId: string; version: number },
  ) => Promise<void>,
) {
  const initial = await load(db, input);
  const release = acquireConversationOperation(
    conversationOperationKey(initial.conversation),
    "revision",
  );
  if (!release) throw new AgentConversationRevisionError("busy");
  try {
    return await withAgentExecutionLease(
      { agentId: input.agentId, sessionId: input.conversationId, wait: false },
      async () => {
        const upgrade = async () => {
          const outcome = await db.$transaction(
            async (tx) => {
              await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = ${input.workspaceId} FOR UPDATE`;
              await tx.$queryRaw`SELECT id FROM "Agent" WHERE id = ${input.agentId} AND "workspaceId" = ${input.workspaceId} FOR UPDATE`;
              await tx.$queryRaw`SELECT id FROM "Conversation" WHERE id = ${input.conversationId} AND "agentId" = ${input.agentId} FOR UPDATE`;
              await tx.$queryRaw`SELECT id FROM "WorkSession" WHERE "conversationId" = ${input.conversationId} FOR UPDATE`;
              const { conversation, from, to } = await load(tx, input);
              if (conversation.sandboxId !== initial.conversation.sandboxId)
                throw new AgentConversationRevisionError("busy");
              const work = conversation.workSession;
              if (
                work &&
                ["queued", "running", "cancelling"].includes(work.status)
              )
                throw new AgentConversationRevisionError("busy");
              const contexts = await conversationEntryContexts(
                tx,
                input,
                conversation,
                to,
              );
              if (from.id === to.id) {
                // Repair earlier upgrades that advanced the Conversation but not its task context.
                await advanceConversationEntryContexts(
                  tx,
                  input,
                  contexts,
                  to.id,
                );
                await onUpgraded?.(tx, {
                  conversationId: conversation.id,
                  version: to.version,
                });
                return {
                  conversationId: conversation.id,
                  version: to.version,
                  removeSandboxId: undefined as string | undefined,
                };
              }
              const sandbox = conversation.sandbox;
              const environmentChanged =
                from.config.acpEngineVersion !== to.config.acpEngineVersion ||
                !equal(from.config.environment, to.config.environment);
              let removeSandboxId: string | undefined;
              const config =
                sandbox?.config &&
                typeof sandbox.config === "object" &&
                !Array.isArray(sandbox.config)
                  ? sandbox.config
                  : {};
              if (sandbox && config.migrationArchive !== true) {
                if (
                  config.readOnly === true ||
                  config.managedBy !== "agent-conversation" ||
                  config.agentId !== input.agentId ||
                  config.scope !== "session" ||
                  config.ownerKind !== "conversation" ||
                  config.ownerId !== conversation.id
                )
                  throw new AgentConversationRevisionError("readOnly");
                if (
                  [
                    "deleting",
                    "reclaiming",
                    "copying",
                    "provisioning",
                    "restoring",
                  ].includes(sandbox.deployment.status)
                )
                  throw new AgentConversationRevisionError("busy");
                if (environmentChanged) assertRuntimeOwner();
                if (environmentChanged) {
                  await killProcess(sandbox.deploymentId, {
                    finalStatus: "stopped",
                  });
                  removeSandboxId = sandbox.id;
                }
                await tx.sandbox.update({
                  where: { id: sandbox.id },
                  data: {
                    config: {
                      ...config,
                      sourceSandboxId:
                        to.config.sandboxTemplateId ?? "revision",
                      agentRevisionId: to.id,
                    } as Prisma.InputJsonValue,
                    image: to.config.environment.image,
                    network: to.config.environment.network,
                  },
                });
                if (environmentChanged) {
                  const cfg = sandbox.deployment.installCfg;
                  await tx.deployment.update({
                    where: { id: sandbox.deploymentId },
                    data: {
                      sourceRef: to.config.environment.image,
                      installCfg: {
                        ...(cfg &&
                        typeof cfg === "object" &&
                        !Array.isArray(cfg)
                          ? cfg
                          : {}),
                        image: to.config.environment.image,
                        network: to.config.environment.network,
                        ...("ompVersion" in to.config.environment
                          ? { ompVersion: to.config.environment.ompVersion }
                          : { piVersion: to.config.environment.piVersion }),
                      } as Prisma.InputJsonValue,
                    },
                  });
                }
              }
              // Stop using the old, still-authorized pin before changing it. Volumes stay intact.
              if (from.config.mcpGrants.length)
                await stopSessionMcp({
                  workspaceId: input.workspaceId,
                  agentId: input.agentId,
                  conversationId: input.conversationId,
                  agentRevisionId: from.id,
                });
              if (!equal(from.config.packages, to.config.packages))
                await tx.piSessionPackageSet.deleteMany({
                  where: { conversationId: conversation.id },
                });
              await tx.conversation.update({
                where: { id: conversation.id },
                data: { agentRevisionId: to.id },
              });
              if (work) {
                const session =
                  to.config.runtimeKind === "pi-sdk"
                    ? await resolvePiSessionPackages(
                        {
                          workspaceId: input.workspaceId,
                          agentId: input.agentId,
                          conversationId: conversation.id,
                        },
                        tx,
                      )
                    : null;
                const snapshot =
                  work.runtimeSnapshot &&
                  typeof work.runtimeSnapshot === "object" &&
                  !Array.isArray(work.runtimeSnapshot)
                    ? work.runtimeSnapshot
                    : {};
                const upgradedProvider =
                  to.config.providerId && to.config.model
                    ? await tx.modelProvider.findFirst({
                        where: {
                          id: to.config.providerId,
                          workspaceId: input.workspaceId,
                        },
                        include: {
                          modelRecords: { where: { modelId: to.config.model } },
                        },
                      })
                    : null;
                const upgradedModelContext =
                  upgradedProvider && to.config.model
                    ? resolveModelContext(upgradedProvider, to.config.model)
                    : null;
                await tx.workSession.update({
                  where: { id: work.id },
                  data: {
                    agentRevisionId: to.id,
                    runtimeSnapshot: {
                      ...snapshot,
                      agentRevisionId: to.id,
                      providerId: to.config.providerId,
                      model: to.config.model,
                      modelName:
                        upgradedModelContext?.modelName ?? to.config.model,
                      contextWindow: upgradedModelContext?.maxTokens ?? null,
                      contextWindowEstimated:
                        upgradedModelContext?.estimated ?? true,
                      systemPrompt: to.config.systemPrompt,
                      agentMaxSteps: to.config.maxSteps,
                      deploymentIds: to.config.mcpGrants.map(
                        (grant) => grant.deploymentId,
                      ),
                      installedSkillIds: to.config.skills.map(
                        (skill) => skill.installedSkillId,
                      ),
                      knowledgeBaseIds: to.config.knowledgeBaseIds,
                      ...(session
                        ? {
                            piPackages: session.packages.map(
                              ({
                                marketInstallId,
                                releaseId,
                                checksum,
                                mcpBindingsChecksum,
                              }) => ({
                                marketInstallId,
                                releaseId,
                                checksum,
                                ...(mcpBindingsChecksum
                                  ? { mcpBindingsChecksum }
                                  : {}),
                              }),
                            ),
                          }
                        : {}),
                    } as Prisma.InputJsonValue,
                  },
                });
              }
              await advanceConversationEntryContexts(
                tx,
                input,
                contexts,
                to.id,
              );
              await onUpgraded?.(tx, {
                conversationId: conversation.id,
                version: to.version,
              });
              return {
                conversationId: conversation.id,
                version: to.version,
                removeSandboxId,
              };
            },
            { timeout: 30_000 },
          );
          if (outcome.removeSandboxId)
            await removeDockerSandboxContainer(outcome.removeSandboxId);
          return {
            conversationId: outcome.conversationId,
            version: outcome.version,
          };
        };
        const sandboxId = initial.conversation.sandboxId;
        if (
          !sandboxId ||
          equal(initial.from.config.environment, initial.to.config.environment)
        )
          return upgrade();
        const upgraded = await enqueueSandboxOperation(
          input.workspaceId,
          sandboxId,
          upgrade,
        );
        if (!upgraded) throw new AgentConversationRevisionError("busy");
        return upgraded;
      },
    );
  } catch (error) {
    if (error instanceof AgentExecutionBusyError)
      throw new AgentConversationRevisionError("busy");
    throw error;
  } finally {
    release();
  }
}

/**
 * Empty-state notice compares only the current and immediately preceding
 * publication, and is shown until a conversation runs on the current revision.
 */
export async function getAgentMcpToolsUpdated(
  workspaceId: string,
  agentId: string,
) {
  const owner = await db.agent.findFirst({
    where: { id: agentId, workspaceId },
    select: { currentRevisionVersion: true },
  });
  if (!owner || owner.currentRevisionVersion < 2) return null;
  const revisions = await db.agentRevision.findMany({
    where: {
      agentId,
      version: {
        in: [owner.currentRevisionVersion - 1, owner.currentRevisionVersion],
      },
    },
    orderBy: { version: "asc" },
  });
  if (revisions.length !== 2) return null;
  if (
    await db.conversation.findFirst({
      where: { agentId, agentRevisionId: revisions[1].id },
      select: { id: true },
    })
  )
    return null;
  const configs = revisions.map((row) =>
    AgentRevisionConfigSchema.parse(row.config),
  );
  const name = await deploymentNames(db, workspaceId, configs);
  const diff = diffRevisionMcpGrants(
    configs[0].mcpGrants,
    configs[1].mcpGrants,
    name,
  );
  return {
    added: [...diff.mcpGrantsAdded, ...diff.mcpToolsAdded],
    removed: [...diff.mcpGrantsRemoved, ...diff.mcpToolsRemoved],
  };
}

/** Batch variant of getAgentMcpToolsUpdated for workspace-wide listings (avoids N+1 queries). */
export async function getWorkspaceAgentsMcpToolsUpdated(
  workspaceId: string,
  agents: ReadonlyArray<{ id: string; currentRevisionVersion: number }>,
) {
  const result = new Map<
    string,
    {
      added: ReturnType<typeof diffRevisionMcpGrants>["mcpGrantsAdded"];
      removed: ReturnType<typeof diffRevisionMcpGrants>["mcpGrantsRemoved"];
    }
  >();
  const candidates = agents.filter(
    (agent) => agent.currentRevisionVersion >= 2,
  );
  if (!candidates.length) return result;

  const revisions = await db.agentRevision.findMany({
    where: {
      agent: { workspaceId },
      OR: candidates.map((agent) => ({
        agentId: agent.id,
        version: {
          in: [agent.currentRevisionVersion - 1, agent.currentRevisionVersion],
        },
      })),
    },
    orderBy: [{ agentId: "asc" }, { version: "asc" }],
    select: { id: true, agentId: true, version: true, config: true },
  });
  const byAgent = new Map<
    string,
    Array<{ id: string; version: number; config: Prisma.JsonValue }>
  >();
  for (const row of revisions) {
    const list = byAgent.get(row.agentId) ?? [];
    list.push(row);
    byAgent.set(row.agentId, list);
  }
  const paired: Array<{
    agentId: string;
    previous: Prisma.JsonValue;
    currentId: string;
    current: Prisma.JsonValue;
  }> = [];
  for (const agent of candidates) {
    const rows = byAgent.get(agent.id);
    if (rows?.length !== 2) continue;
    const prev = rows.find(
      (row) => row.version === agent.currentRevisionVersion - 1,
    );
    const curr = rows.find(
      (row) => row.version === agent.currentRevisionVersion,
    );
    if (prev && curr) {
      paired.push({
        agentId: agent.id,
        previous: prev.config,
        currentId: curr.id,
        current: curr.config,
      });
    }
  }
  if (!paired.length) return result;

  const used = new Set(
    (
      await db.conversation.findMany({
        where: {
          OR: paired.map((pair) => ({
            agentId: pair.agentId,
            agentRevisionId: pair.currentId,
          })),
        },
        distinct: ["agentId"],
        select: { agentId: true },
      })
    ).map((row) => row.agentId),
  );
  const pending = paired.filter((pair) => !used.has(pair.agentId));
  if (!pending.length) return result;

  const parsedPairs = pending.map((pair) => ({
    agentId: pair.agentId,
    prev: AgentRevisionConfigSchema.parse(pair.previous),
    curr: AgentRevisionConfigSchema.parse(pair.current),
  }));
  const name = await deploymentNames(
    db,
    workspaceId,
    parsedPairs.flatMap((pair) => [pair.prev, pair.curr]),
  );
  for (const pair of parsedPairs) {
    const diff = diffRevisionMcpGrants(
      pair.prev.mcpGrants,
      pair.curr.mcpGrants,
      name,
    );
    result.set(pair.agentId, {
      added: [...diff.mcpGrantsAdded, ...diff.mcpToolsAdded],
      removed: [...diff.mcpGrantsRemoved, ...diff.mcpToolsRemoved],
    });
  }
  return result;
}
