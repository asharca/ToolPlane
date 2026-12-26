import { resolveWorkspaceScope } from "@/lib/workspace/scope";
import { notFound, redirect } from "next/navigation";
import { cookies } from "next/headers";
import { getTranslations } from "next-intl/server";
import { getCurrentUser } from "@/lib/auth/current-user";

import {
  getConversation,
  listAgents,
  listConversations,
  listProviders,
} from "@/lib/agents/queries";
import { parseMessagingSessionTitle } from "@/lib/agents/messaging";
import {
  getWorkSession,
  listWorkSessions,
  workSessionWorkingDirectory,
} from "@/lib/work/sessions";
import { DashboardHeader } from "@/components/dashboard/DashboardHeader";
import { WorkspaceWork } from "@/components/dashboard/work/WorkspaceWork";
import { WorkspaceWelcome } from "@/components/dashboard/WorkspaceWelcome";
import { effectiveStatus } from "@/lib/process/supervisor";
import { reasoningModelIds, resolveModelContext } from "@/lib/agents/model";
import { isExecutableAgentRuntimeKind } from "@/lib/agents/runtime-kind";
import {
  normalizeReasoningEffort,
  normalizeReasoningLevel,
} from "@/lib/agents/constants";
import { isWorkSessionTitlePending } from "@/lib/work/coordinator";
import {
  parseBooleanRecordCookie,
  workAgentGroupsCookieName,
  workAgentGroupPreferencesCookieName,
  workSidebarCookieName,
} from "@/lib/sidebar-preferences";
import { parseSidebarGroupPreferencesCookie } from "@/lib/sidebar-groups";
import { getConversationWorkspaceSandbox } from "@/lib/agents/conversation-workspace";
import { getWorkspaceAgentsMcpToolsUpdated } from "@/lib/agents/conversation-revisions";

export const dynamic = "force-dynamic";

type WorkSummary = Awaited<ReturnType<typeof listWorkSessions>>[number];
type WorkDetail = NonNullable<Awaited<ReturnType<typeof getWorkSession>>>;

function serializeMessages(
  messages: NonNullable<
    Awaited<ReturnType<typeof getConversation>>
  >["messages"],
) {
  return messages.map((message) => ({
    id: message.id,
    role: message.role,
    piEntryId: message.piEntryId,
    createdAt: message.createdAt.toISOString(),
    parts: message.parts as Array<{
      type: string;
      text?: string;
      filename?: string;
      mediaType?: string;
      url?: string;
      toolCallId?: string;
      toolName?: string;
      input?: unknown;
      output?: unknown;
      isError?: boolean;
      data?: unknown;
    }>,
  }));
}

function serializeWorkSession(
  session: WorkSummary | WorkDetail,
  sandboxReadOnly = false,
) {
  const detail = "conversation" in session ? session : null;
  return {
    id: session.id,
    agentId: session.agentId,
    a2aActor: detail?.a2aActor,
    title: session.title,
    task: session.task,
    acceptanceCriteria: session.acceptanceCriteria,
    runtimeKind: session.runtimeKind,
    readOnly: session.readOnly,
    agentRevisionId: session.agentRevisionId,
    agentRevisionVersion: session.agentRevisionVersion,
    legacyRevisionUnresolved: session.legacyRevisionUnresolved,
    modelName: session.modelName,
    contextWindow: session.contextWindow,
    contextWindowEstimated: session.contextWindowEstimated,
    status: session.status,
    startedAt: session.startedAt?.toISOString() ?? null,
    completedAt: session.completedAt?.toISOString() ?? null,
    waitingQuestion: session.waitingQuestion,
    result: session.result,
    error: session.error,
    artifacts: Array.isArray(session.artifacts)
      ? session.artifacts.filter(
          (item): item is string => typeof item === "string",
        )
      : [],
    conversationId: session.conversationId,
    reasoningEffort:
      normalizeReasoningEffort(detail?.conversation.reasoningEffort) ?? null,
    workingDirectory: workSessionWorkingDirectory(session.runtimeSnapshot),
    sandbox: session.sandbox
      ? {
          id: session.sandbox.id,
          name: session.sandbox.name,
          kind: session.sandbox.kind,
          status: session.sandbox.deployment.status,
          deploymentId: session.sandbox.deploymentId,
          running:
            effectiveStatus(
              session.sandbox.deploymentId,
              session.sandbox.deployment.status,
            ) === "running",
          readOnly: sandboxReadOnly,
        }
      : null,
    messages: serializeMessages(detail?.conversation.messages ?? []),
  };
}

export default async function WorkspaceWorkPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{
    w?: string;
    agent?: string;
    c?: string;
    a2a?: string;
    welcome?: string;
    mode?: string;
  }>;
}) {
  const [
    { workspace: slug },
    { w, c, a2a, agent: requestedAgentId, welcome, mode },
    user,
    t,
  ] = await Promise.all([
    params,
    searchParams,
    getCurrentUser(),
    getTranslations("console.work"),
  ]);
  if (!user) redirect("/app/login");
  const workspace = await resolveWorkspaceScope({ slug }, user.id);
  if (!workspace) redirect("/app");
  if (mode === "a2a") return notFound();
  const canObserveExternal = workspace.permissions.includes("agents");
  const titlePending = Boolean(w && !c && !a2a && isWorkSessionTitlePending(w));
  const [
    agents,
    providers,
    sessions,
    selectedSession,
    conversation,
    cookieStore,
  ] = await Promise.all([
    listAgents(workspace.id),
    listProviders(workspace.id),
    listWorkSessions(workspace.id, undefined, { includeSandbox: false }),
    w && !c && !a2a ? getWorkSession(workspace.id, w) : Promise.resolve(null),
    c && !a2a
      ? getConversation(c, workspace.id, {
          includeExternal: canObserveExternal,
        })
      : Promise.resolve(null),
    cookies(),
  ]);
  const initialSidebarOpen =
    cookieStore.get(workSidebarCookieName(workspace.id))?.value !== "false";
  const initialExpandedAgents = parseBooleanRecordCookie(
    cookieStore.get(workAgentGroupsCookieName(workspace.id))?.value,
  );
  const initialGroupPreferences = parseSidebarGroupPreferencesCookie(
    cookieStore.get(workAgentGroupPreferencesCookieName(workspace.id))?.value,
  );
  if (
    c &&
    !a2a &&
    (!conversation ||
      !agents.some((agent) => agent.id === conversation.agentId) ||
      (requestedAgentId && requestedAgentId !== conversation.agentId))
  )
    return notFound();
  if (conversation?.workSession)
    return redirect(
      `/app/${encodeURIComponent(slug)}/work?w=${encodeURIComponent(conversation.workSession.id)}`,
    );
  const [conversationSandbox, workSandbox, conversations, mcpToolsUpdated] =
    await Promise.all([
      Promise.resolve(conversation?.boundSandbox ?? null),
      selectedSession && !selectedSession.readOnly
        ? getConversationWorkspaceSandbox({
            workspaceId: workspace.id,
            agentId: selectedSession.agentId,
            conversationId: selectedSession.conversationId,
          })
        : Promise.resolve(selectedSession?.sandbox ?? null),
      listConversations(
        workspace.id,
        agents.map((agent) => agent.id),
        { includeExternal: canObserveExternal },
      ),
      getWorkspaceAgentsMcpToolsUpdated(workspace.id, agents),
    ]);
  const source = parseMessagingSessionTitle(conversation?.title);
  const providersById = new Map(
    providers.map((provider) => [provider.id, provider]),
  );

  return (
    <>
      <DashboardHeader title={t("title")} />
      {welcome === "1" ||
      (!providers.length && workspace.ownerId === user.id) ? (
        <WorkspaceWelcome
          slug={slug}
          name={workspace.name}
          isOwner={workspace.ownerId === user.id}
          hasProviders={providers.length > 0}
          hasAgents={agents.length > 0}
          hasConversations={sessions.length > 0 || conversations.length > 0}
        />
      ) : null}
      <WorkspaceWork
        slug={slug}
        workspaceId={workspace.id}
        canUseLocalAcp={
          workspace.role !== "member" &&
          workspace.permissions.includes("resources")
        }
        initialExpandedAgents={initialExpandedAgents}
        initialGroupPreferences={initialGroupPreferences}
        initialSidebarOpen={initialSidebarOpen}
        selectedWorkSessionId={c || a2a ? null : (w ?? null)}
        selectedSession={
          selectedSession
            ? {
                ...serializeWorkSession(
                  { ...selectedSession, sandbox: workSandbox },
                  // Archived files or a frozen session expose the sandbox for reading only.
                  Boolean(
                    workSandbox &&
                      (selectedSession.readOnly ||
                        ("readOnly" in workSandbox &&
                          workSandbox.readOnly === true)),
                  ),
                ),
                titlePending,
              }
            : null
        }
        selectedConversation={
          conversation
            ? {
                id: conversation.id,
                agentId: conversation.agentId,
                title: conversation.title,
                triggerId: conversation.triggerId,
                externalApp: conversation.externalApp,
                source,
                agentRevisionId: conversation.agentRevisionId,
                agentRevisionVersion: conversation.agentRevisionVersion,
                legacyRevisionUnresolved: conversation.legacyRevisionUnresolved,
                runtimeKind: conversation.runtimeKind ?? undefined,
                modelName: conversation.modelName,
                modelOverride: conversation.modelOverride,
                contextWindow: conversation.contextWindow,
                contextWindowEstimated:
                  conversation.contextWindowEstimated ?? undefined,
                sandbox:
                  !conversation.externalApp && conversationSandbox
                    ? {
                        ...conversationSandbox,
                        status: conversationSandbox.deployment.status,
                        running:
                          effectiveStatus(
                            conversationSandbox.deploymentId,
                            conversationSandbox.deployment.status,
                          ) === "running",
                      }
                    : null,
                readOnly: conversation.readOnly,
                reasoningEffort: normalizeReasoningEffort(
                  conversation.reasoningEffort,
                ),
                messages: serializeMessages(conversation.messages),
              }
            : null
        }
        requestedAgentId={requestedAgentId}
        requestedA2ATaskId={a2a}
        providers={providers.map((provider) => ({
          id: provider.id,
          name: provider.name,
          models: provider.models,
          reasoningModels: reasoningModelIds(provider),
          modelRecords: provider.modelRecords.map((model) => ({
            modelId: model.modelId,
            primaryType: model.primaryType,
            capabilities: model.capabilities,
            inputModalities: model.inputModalities,
          })),
        }))}
        hasChannels={agents.some((agent) => Boolean(agent._count?.channels))}
        hasTriggers={agents.some((agent) => agent._count.triggers > 0)}
        conversations={conversations.map((conversation) => ({
          id: conversation.id,
          agentId: conversation.agentId,
          title: conversation.title,
          triggerId: conversation.triggerId,
          externalApp: conversation.externalApp,
          readOnly: conversation.readOnly,
          exportable:
            !conversation.publicApiConversation && !conversation.externalApp,
          source: parseMessagingSessionTitle(conversation.title),
        }))}
        agents={agents.map((agent) => {
          const supportsWork =
            isExecutableAgentRuntimeKind(agent.runtimeKind) && !agent.retiredAt;
          const modelProvider = agent.providerId
            ? providersById.get(agent.providerId)
            : null;
          const modelContext =
            modelProvider && agent.model
              ? resolveModelContext(modelProvider, agent.model)
              : null;
          return {
            id: agent.id,
            name: agent.name,
            description: agent.description ?? null,
            pinned: agent.pinned,
            supportsWork,
            ready:
              supportsWork &&
              agent.runtimeKind === "pi-sdk" &&
              agent.currentRevisionVersion > 0,
            a2aEnabled: Boolean(
              agent.a2aInboundEnabled || agent.a2aOutboundEnabled,
            ),
            runtimeKind: agent.runtimeKind,
            acpEngine: agent.acpEngine,
            currentRevisionVersion: agent.currentRevisionVersion,
            mcpToolsUpdated: mcpToolsUpdated.get(agent.id) ?? null,
            providerId: agent.providerId,
            providerLabel: agent.provider?.name ?? "",
            model: agent.model,
            reasoningEffort:
              normalizeReasoningLevel(agent.reasoningEffort) ?? null,
            contextWindow: modelContext?.maxTokens ?? null,
            contextWindowEstimated: modelContext?.estimated ?? true,
            sandboxes: agent.sandboxes
              .filter(
                (link) =>
                  link.sandbox.kind === "docker" &&
                  link.sandbox.network !== "none",
              )
              .map((link) => {
                const status = effectiveStatus(
                  link.sandbox.deploymentId,
                  link.sandbox.deployment.status,
                );
                return {
                  id: link.sandboxId,
                  name: link.sandbox.name,
                  kind: link.sandbox.kind,
                  deploymentId: link.sandbox.deploymentId,
                  status,
                  running: status === "running",
                  isDefault: link.isDefault,
                };
              }),
          };
        })}
        sessions={sessions.map((session) =>
          serializeWorkSession({
            ...session,
            sandbox: null,
          }),
        )}
      />
    </>
  );
}
