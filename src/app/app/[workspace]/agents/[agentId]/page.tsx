import { resolveWorkspaceScope } from "@/lib/workspace/scope";
import { redirect, notFound } from "next/navigation";
import { getCurrentUser } from "@/lib/auth/current-user";

import { listSandboxes } from "@/lib/sandboxes/queries";
import { agentComputerView } from "@/lib/agents/computer";
import { getAgentDesktopState } from "@/lib/agents/desktop";
import {
  isExternalSandboxAccess,
  isExternalSandboxCandidate,
} from "@/lib/sandboxes/external";
import {
  getAgentPageData,
  listAgentDeploymentOptions,
  listAgentSkillOptions,
  listProviders,
} from "@/lib/agents/queries";
import { effectiveStatus } from "@/lib/process/supervisor";
import { AgentSettings } from "@/components/dashboard/agents/AgentSettings";
import type { AgentSettingsTarget } from "@/components/dashboard/agents/AgentSettings";
import { listAgentChannelConnections } from "@/lib/agents/channel-connections";
import { toAgentChannelConnectionClientView } from "@/lib/agents/channel-connection-client";
import { SettingsModal } from "@/components/dashboard/SettingsModal";
import { db } from "@/lib/db";
import { ToolApprovalPolicySchema } from "@/lib/agents/tool-approval-policy";
import { isAcpEngine } from "@/lib/agents/acp-engine";
import {
  AgentAdvisorSchema,
  AgentRevisionConfigSchema,
} from "@/lib/agents/revision-types";
import { listPlugins } from "@/lib/plugins/catalog";
import {
  buildAgentPluginCatalog,
  buildAgentPluginOptions,
} from "@/lib/plugins/agent-options";
import { listPluginBindingDeployments } from "@/lib/plugins/binding-deployments";
import { reasoningModelIds } from "@/lib/agents/model";
import { normalizeReasoningLevel } from "@/lib/agents/constants";
import { A2A_LIMITS } from "@/lib/a2a/model";
import { getAgentQuota } from "@/lib/workspace/quotas";
import { sandboxDisplayStatus } from "@/components/dashboard/sandboxes/vm";

export const dynamic = "force-dynamic";

export default async function AgentDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string; agentId: string }>;
  searchParams: Promise<{
    c?: string;
    settings?: string;
    tab?: string;
    task?: string;
  }>;
}) {
  const { workspace: slug, agentId } = await params;
  const { c, settings, tab, task } = await searchParams;
  const user = await getCurrentUser();
  if (!user) redirect("/app/login");
  const ws = await resolveWorkspaceScope({ slug }, user.id);
  if (!ws) redirect("/app");
  const agent = await getAgentPageData(ws.id, agentId);
  if (!agent) notFound();
  if (
    task !== undefined &&
    (typeof task !== "string" ||
      !task ||
      task.length > 200 ||
      settings !== "a2a")
  )
    notFound();
  if (c || tab === "chat") {
    const query = new URLSearchParams({ agent: agentId });
    if (c) query.set("c", c);
    redirect(`/app/${slug}/work?${query}`);
  }
  const toolTimeouts = new Map(
    agent.servers.map(({ deploymentId, toolTimeoutSeconds }) => [
      deploymentId,
      toolTimeoutSeconds,
    ]),
  );
  const selectedSkills = new Set(
    agent.skills.map((skill) => skill.installedSkillId),
  );
  const [
    connections,
    providers,
    deployments,
    skills,
    sandboxes,
    installs,
    catalog,
    pluginDeployments,
    externalLinks,
    agentQuota,
    computer,
    desktop,
  ] = await Promise.all([
    listAgentChannelConnections(ws.id, agentId),
    listProviders(ws.id),
    listAgentDeploymentOptions(ws.id, toolTimeouts),
    listAgentSkillOptions(ws.id, selectedSkills),
    listSandboxes(ws.id, { excludeSessionSandboxes: true }),
    listPlugins(ws, { installedOnly: true }),
    listPlugins(ws),
    listPluginBindingDeployments(ws.id),
    db.agentExternalSandbox.findMany({
      where: { agentId, agent: { workspaceId: ws.id } },
      select: { sandboxId: true, access: true },
    }),
    getAgentQuota(ws.id),
    agentComputerView(ws.id, agentId),
    getAgentDesktopState(ws, agentId),
  ]);
  const ownSandboxId = agent.sandboxes.find(
    (link) => link.isDefault,
  )?.sandboxId;
  const ownSandbox = sandboxes.find((sandbox) => sandbox.id === ownSandboxId);
  const revision = agent.currentRevisionVersion
    ? await db.agentRevision.findUnique({
        where: {
          agentId_version: { agentId, version: agent.currentRevisionVersion },
        },
        select: { id: true, version: true, config: true },
      })
    : null;
  const publishedRevision = revision
    ? { ...revision, config: AgentRevisionConfigSchema.parse(revision.config) }
    : null;
  const advisor =
    agent.advisor == null ? null : AgentAdvisorSchema.parse(agent.advisor);
  const settingsTargets: readonly AgentSettingsTarget[] = [
    "general",
    "instructions",
    "builtInTools",
    "toolApproval",
    "streamRules",
    "mcp",
    "skills",
    "piPackages",
    "sandboxes",
    "subAgents",
    "advanced",
    "channels",
    "a2a",
    "triggers",
    "usage",
    "changelog",
    "evolution",
    "clone",
    "memories",
  ];
  const initialSettingsTab =
    settingsTargets.find((target) => target === settings) ?? "general";
  return (
    <SettingsModal
      title={agent.name}
      fallbackHref={`/app/${slug}/work?agent=${encodeURIComponent(agent.id)}`}
      compact
    >
      <AgentSettings
        slug={slug}
        agentId={agentId}
        initialA2ATaskId={task}
        initialSettingsTab={initialSettingsTab}
        agentName={agent.name}
        ready={agent.runtimeKind === "pi-sdk" && Boolean(publishedRevision)}
        channelSettings={{
          connections: connections.map(toAgentChannelConnectionClientView),
        }}
        settings={{
          workspaceId: ws.id,
          name: agent.name,
          description: agent.description ?? "",
          runtimeKind: agent.runtimeKind,
          acpEngine: isAcpEngine(agent.acpEngine) ? agent.acpEngine : undefined,
          systemPrompt: agent.systemPrompt ?? "",
          contextFiles: agent.contextFiles,
          disabledBuiltinTools: agent.disabledBuiltinTools,
          optionalBuiltinTools: agent.optionalBuiltinTools,
          providerId: agent.providerId,
          model: agent.model,
          advisor,
          maxSteps: agent.maxSteps,
          taskTimeoutSeconds: agent.taskTimeoutSeconds,
          defaultTaskTimeoutSeconds: A2A_LIMITS.deadlineSeconds,
          mcpToolTimeoutSeconds: agent.mcpToolTimeoutSeconds,
          reasoningEffort:
            normalizeReasoningLevel(agent.reasoningEffort) ?? null,
          toolApproval: ToolApprovalPolicySchema.parse(
            agent.toolApproval ?? { mode: "off" },
          ),
          toolDiscoveryMode:
            agent.toolDiscoveryMode === "deferred" ? "deferred" : "eager",
          secretObfuscation: agent.secretObfuscation,
          providers: providers.map((provider) => ({
            id: provider.id,
            name: provider.name,
            format: provider.format,
            models: provider.models,
            reasoningModels: reasoningModelIds(provider),
            modelRecords: (provider.modelRecords ?? []).map((model) => ({
              modelId: model.modelId,
              primaryType: model.primaryType,
              capabilities: model.capabilities,
              inputModalities: model.inputModalities,
              cost: model.cost,
            })),
          })),
          deployments,
          skills,
          publishedRevision,
          canManageCredentials: ws.ownerId === user.id,
          canManageAgents: ws.permissions.includes("agents"),
          canApprovePluginSync: ws.permissions.includes("plugins"),
          piPackages: buildAgentPluginOptions(installs.items, agent),
          pluginCatalog: buildAgentPluginCatalog(
            catalog.items,
            agent,
            pluginDeployments,
          ),
          pluginDeployments,
          ownSandbox: ownSandbox
            ? {
                id: ownSandbox.id,
                name: ownSandbox.name,
                kind: ownSandbox.kind,
                image: ownSandbox.image,
                network: ownSandbox.network,
                status: effectiveStatus(
                  ownSandbox.deploymentId,
                  ownSandbox.deployment.status,
                ),
              }
            : null,
          computer,
          desktop: { available: desktop.available, enabled: desktop.enabled },
          agentQuota,
          // Attached rows stay listed in any state so saving never detaches them silently.
          externalSandboxes: sandboxes
            .filter(
              (sandbox) =>
                sandbox.id !== agent.computerSandboxId &&
                isExternalSandboxCandidate({
                  kind: sandbox.kind,
                  config: sandbox.config,
                  isAgentTemplate: sandbox._count.agentLinks > 0,
                }) &&
                (externalLinks.some((link) => link.sandboxId === sandbox.id) ||
                  ![
                    "copying",
                    "copy_failed",
                    "restoring",
                    "restore_failed",
                    "restore_cleanup_required",
                    "upgrading",
                    "deleting",
                  ].includes(
                    effectiveStatus(
                      sandbox.deploymentId,
                      sandbox.deployment.status,
                    ),
                  )),
            )
            .map((sandbox) => {
              const access = externalLinks.find(
                (link) => link.sandboxId === sandbox.id,
              )?.access;
              return {
                id: sandbox.id,
                name: sandbox.name,
                kind: sandbox.kind,
                access: isExternalSandboxAccess(access) ? access : null,
                status: sandboxDisplayStatus(
                  sandbox.kind,
                  sandbox.deployment.status,
                  (dbStatus) => effectiveStatus(sandbox.deploymentId, dbStatus),
                ),
              };
            }),
        }}
      />
    </SettingsModal>
  );
}
