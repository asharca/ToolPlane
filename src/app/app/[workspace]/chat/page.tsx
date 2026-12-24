import { resolveWorkspaceScope } from "@/lib/workspace/scope";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { cookies } from "next/headers";
import { getLocale, getTranslations } from "next-intl/server";
import { getCurrentUser } from "@/lib/auth/current-user";

import { listProviders } from "@/lib/agents/queries";
import { listChatDeploymentChoices } from "@/lib/chat/resources";
import {
  chatMessageMetadata,
  type AssistantUIMessage,
} from "@/lib/chat/message-outcome";
import { getChatThreadForWorkspace } from "@/lib/chat/threads";
import { listChatAssistantsForWorkspace } from "@/lib/chat/assistants";
import { listRunningChatThreadIds } from "@/lib/chat/admission";
import { toExternalAppSource } from "@/lib/external-apps/source";
import { parseChatAssistantModelParameters } from "@/lib/chat/schemas";
import { ChatAssistantRevisionConfigSchema } from "@/lib/chat/revision-types";
import { diffRevisionMcpGrants } from "@/lib/revisions/upgrade-diff";
import { formatInTimeZone, resolveUserTimeZone } from "@/lib/timezone";
import { DashboardHeader } from "@/components/dashboard/DashboardHeader";
import { WorkspaceAssistantChat } from "@/components/dashboard/chat/WorkspaceAssistantChat";
import { reasoningModelIds, resolveModelContext } from "@/lib/agents/model";
import { normalizeReasoningLevel } from "@/lib/agents/constants";
import {
  assistantChatExpandedCookieName,
  assistantChatGroupPreferencesCookieName,
  assistantChatSidebarCookieName,
  parseBooleanRecordCookie,
} from "@/lib/sidebar-preferences";
import { parseSidebarGroupPreferencesCookie } from "@/lib/sidebar-groups";

export const dynamic = "force-dynamic";

function formatDate(value: Date, timeZone: string, locale: string) {
  return formatInTimeZone(
    value,
    timeZone,
    { month: "short", day: "numeric" },
    locale,
  );
}

export default async function WorkspaceChatPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{
    assistant?: string;
    thread?: string;
    new?: string;
    agent?: string;
    c?: string;
    newAssistant?: string;
    settings?: string;
  }>;
}) {
  const [{ workspace: slug }, query, user, locale, t] = await Promise.all([
    params,
    searchParams,
    getCurrentUser(),
    getLocale(),
    getTranslations("console.agents"),
  ]);
  if (!user) redirect("/app/login");
  const workspace = await resolveWorkspaceScope({ slug }, user.id);
  if (!workspace) redirect("/app");
  const cookieStore = await cookies();
  const initialSidebarOpen =
    cookieStore.get(assistantChatSidebarCookieName(workspace.id))?.value !==
    "false";
  const initialExpandedAssistants = parseBooleanRecordCookie(
    cookieStore.get(assistantChatExpandedCookieName(workspace.id))?.value,
  );
  const initialGroupPreferences = parseSidebarGroupPreferencesCookie(
    cookieStore.get(assistantChatGroupPreferencesCookieName(workspace.id))
      ?.value,
  );

  if (query.agent || query.c) {
    const destination = new URLSearchParams();
    if (query.agent) destination.set("agent", query.agent);
    if (query.c) destination.set("c", query.c);
    return redirect(`/app/${encodeURIComponent(slug)}/work?${destination}`);
  }

  const canObserveExternal = workspace.permissions.includes("agents");
  const [assistants, providers, deployments, runningThreadIds] =
    await Promise.all([
      listChatAssistantsForWorkspace(workspace, {
        includeExternal: canObserveExternal,
      }),
      listProviders(workspace.id),
      listChatDeploymentChoices(workspace),
      listRunningChatThreadIds(workspace, {
        includeExternal: canObserveExternal,
      }),
    ]);
  // The MCP change notice shows until the first thread runs on that revision.
  const usedRevisions = new Set(
    (
      await db.chatThread.findMany({
        where: {
          workspaceId: workspace.id,
          OR: assistants.flatMap((item) =>
            item.revisions[0]
              ? [
                  {
                    assistantId: item.id,
                    assistantRevision: { version: item.revisions[0].version },
                  },
                ]
              : [],
          ),
        },
        distinct: ["assistantId"],
        select: { assistantId: true },
      })
    ).map((thread) => thread.assistantId),
  );
  const providersById = new Map(
    providers.map((provider) => [provider.id, provider]),
  );
  const activeAssistant =
    assistants.find((item) => item.id === query.assistant) ??
    assistants[0] ??
    null;
  const startNewThread = query.new === "1" && !query.thread;
  const defaultThread =
    activeAssistant?.threads.find((thread) => !thread.externalConversation) ??
    activeAssistant?.threads[0] ??
    null;
  const requestedThreadId = startNewThread
    ? null
    : (query.thread ?? defaultThread?.id ?? null);
  let activeThread =
    activeAssistant && requestedThreadId
      ? await getChatThreadForWorkspace(
          workspace,
          activeAssistant.id,
          requestedThreadId,
          { includeExternal: canObserveExternal },
        )
      : null;
  if (!activeThread && query.thread && activeAssistant && defaultThread) {
    activeThread = await getChatThreadForWorkspace(
      workspace,
      activeAssistant.id,
      defaultThread.id,
      { includeExternal: canObserveExternal },
    );
  }
  const pinnedConfig = ChatAssistantRevisionConfigSchema.safeParse(
    activeThread?.assistantRevision?.config,
  );
  const defaultModelSelection =
    pinnedConfig.success &&
    pinnedConfig.data.modelProviderId &&
    pinnedConfig.data.model
      ? {
          providerId: pinnedConfig.data.modelProviderId,
          model: pinnedConfig.data.model,
        }
      : null;
  const usableProviders = providers.filter((provider) =>
    provider.apiKey.trim(),
  );
  const workspaceDefaultProviderId = workspace.defaultModelProviderId;
  const workspaceDefaultModelId = workspace.defaultModel;
  const workspaceDefaultModel =
    workspaceDefaultProviderId &&
    workspaceDefaultModelId &&
    usableProviders.some(
      (provider) =>
        provider.id === workspaceDefaultProviderId &&
        provider.models.includes(workspaceDefaultModelId),
    )
      ? {
          providerId: workspaceDefaultProviderId,
          model: workspaceDefaultModelId,
        }
      : null;
  const timeZone = resolveUserTimeZone(user);
  const turnErrors = new Map(
    activeThread?.turns.map((turn) => [turn.id, turn.error]),
  );
  const initialMessages: AssistantUIMessage[] = (
    activeThread?.messages ?? []
  ).map((message) => ({
    id: message.id,
    role: message.role as AssistantUIMessage["role"],
    parts: message.parts as AssistantUIMessage["parts"],
    metadata: chatMessageMetadata(
      message,
      message.turnId ? turnErrors.get(message.turnId) : null,
    ),
  }));

  return (
    <>
      <DashboardHeader title={t("chat")} />
      <WorkspaceAssistantChat
        slug={slug}
        workspaceId={workspace.id}
        initialRunningThreadIds={runningThreadIds}
        initialExpandedAssistants={initialExpandedAssistants}
        initialGroupPreferences={initialGroupPreferences}
        initialSidebarOpen={initialSidebarOpen}
        startCreating={query.newAssistant === "1"}
        startEditing={query.settings === "1"}
        startNewThread={startNewThread}
        selectedAssistantId={activeAssistant?.id ?? null}
        selectedThreadId={activeThread?.id ?? null}
        defaultReasoningEffort={
          pinnedConfig.success
            ? (pinnedConfig.data.reasoningEffort ?? null)
            : null
        }
        defaultWebSearchEnabled={
          pinnedConfig.success
            ? Boolean(pinnedConfig.data.webSearchEnabled)
            : false
        }
        defaultModelSelection={defaultModelSelection}
        workspaceDefaultModel={workspaceDefaultModel}
        branch={activeThread?.branch ?? null}
        initialMessages={initialMessages}
        hasProviders={providers.length > 0}
        providers={usableProviders.map((provider) => ({
          id: provider.id,
          name: provider.name,
          format: provider.format,
          models: provider.models,
          reasoningModels: reasoningModelIds(provider),
          modelRecords: (provider.modelRecords ?? []).map((model) => ({
            modelId: model.modelId,
            name: model.name,
            group: model.group,
            primaryType: model.primaryType,
            capabilities: model.capabilities,
            inputModalities: model.inputModalities,
            cost: model.cost,
          })),
        }))}
        deployments={deployments}
        assistants={assistants.map((assistant) => {
          const modelProvider = assistant.modelProviderId
            ? providersById.get(assistant.modelProviderId)
            : null;
          const modelContext =
            modelProvider && assistant.model
              ? resolveModelContext(modelProvider, assistant.model)
              : null;
          const threads = assistant.threads.map((thread) => ({
            id: thread.id,
            revisionId: thread.assistantRevisionId,
            revision: thread.assistantRevision?.version ?? null,
            legacyRevisionUnresolved: thread.legacyRevisionUnresolved,
            title: thread.title,
            externalApp: toExternalAppSource(thread.externalConversation),
            createdAt: formatDate(thread.createdAt, timeZone, locale),
            lastMessageAt: thread.messages[0]?.createdAt
              ? formatDate(thread.messages[0].createdAt, timeZone, locale)
              : null,
          }));
          if (
            assistant.id === activeAssistant?.id &&
            activeThread &&
            !threads.some((thread) => thread.id === activeThread.id)
          ) {
            const lastMessage = activeThread.messages.at(-1);
            threads.unshift({
              id: activeThread.id,
              revisionId: activeThread.assistantRevisionId,
              revision: activeThread.assistantRevision?.version ?? null,
              legacyRevisionUnresolved: activeThread.legacyRevisionUnresolved,
              title: activeThread.title,
              externalApp: toExternalAppSource(
                activeThread.externalConversation,
              ),
              createdAt: formatDate(activeThread.createdAt, timeZone, locale),
              lastMessageAt: lastMessage?.createdAt
                ? formatDate(lastMessage.createdAt, timeZone, locale)
                : null,
            });
          }
          return {
            id: assistant.id,
            name: assistant.name,
            description: assistant.description,
            pinned: assistant.pinned,
            revision: assistant.currentRevisionVersion,
            mcpGrants: assistant.mcpGrants.map((grant) => ({
              deploymentId: grant.deploymentId,
              allowedToolNames: grant.allowedToolNames,
            })),
            mcpToolChanges: (() => {
              const [current, previous] = assistant.revisions;
              if (!current || !previous || usedRevisions.has(assistant.id))
                return undefined;
              const diff = diffRevisionMcpGrants(
                ChatAssistantRevisionConfigSchema.parse(previous.config)
                  .mcpGrants,
                ChatAssistantRevisionConfigSchema.parse(current.config)
                  .mcpGrants,
                (id) =>
                  deployments.find((deployment) => deployment.id === id)
                    ?.name ?? null,
              );
              return {
                added: [...diff.mcpGrantsAdded, ...diff.mcpToolsAdded],
                removed: [...diff.mcpGrantsRemoved, ...diff.mcpToolsRemoved],
              };
            })(),
            systemPrompt: assistant.systemPrompt,
            modelProviderId: assistant.modelProviderId,
            model: assistant.model,
            modelParameters:
              parseChatAssistantModelParameters(assistant.modelParameters) ??
              null,
            maxSteps: assistant.maxSteps,
            reasoningEffort:
              normalizeReasoningLevel(assistant.reasoningEffort) ?? null,
            providerName: assistant.modelProvider?.name ?? null,
            contextWindow: modelContext?.maxTokens ?? null,
            contextWindowEstimated: modelContext?.estimated ?? true,
            deploymentIds: assistant.mcpGrants.map(
              (grant) => grant.deploymentId,
            ),
            webSearchEnabled: assistant.webSearchEnabled,
            webSearchAvailable: true,
            threads,
          };
        })}
      />
    </>
  );
}
