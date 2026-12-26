"use client";
import { useAgentUiLabels } from "../agent-ui-labels";
import {
  lostConversationAccess,
  useSnapshotOrder,
} from "@/lib/hooks/use-snapshot-order";
import { ModelProviderNotice } from "@/components/dashboard/ModelProviderNotice";
import {
  Alert,
  AlertAction,
  AlertContent,
  AlertDescription,
  AlertIcon,
} from "@/components/motion/alert";
import { Button } from "@/components/motion/button";
import { useRouter, useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { useTranslations } from "next-intl";
import {
  Bot,
  Check,
  ChevronDown,
  FileOutput,
  Flag,
  PanelLeft,
  Plus,
  RotateCcw,
  Settings2,
} from "lucide-react";
import {
  MorphPopover,
  MorphPopoverContent,
  MorphPopoverTrigger,
} from "@/components/motion/popover-morph";
import {
  ScrollToBottomButton,
  hasOpenDialog,
} from "@/components/dashboard/ConversationUxPrimitives";
import { cn } from "@/lib/utils";
import { useRuntimeErrorText } from "@/components/dashboard/useRuntimeErrorText";
import {
  ManageFilesButton,
  STORAGE_QUOTA_EXCEEDED,
} from "@/components/dashboard/ManageFilesButton";
import {
  ChatApp,
  ChatAppSidebarTrigger,
} from "@/components/dashboard/chat/ChatApp";
import { AnimatedSidebarInset } from "@/components/motion/animated-sidebar";
import { AgentConversation } from "@/components/dashboard/agents/AgentConversation";
import {
  RevisionUpgradeNotice,
  McpToolsUpdatedNote,
} from "@/components/dashboard/RevisionUpgradeNotice";
import type { AgentUIMessage } from "@/lib/agents/message-segments";
import {
  ConversationContextUsage,
  conversationComposerDockClassName,
} from "@/components/dashboard/ConversationComposer";
import { WorkComposer } from "./WorkComposer";
import { ConversationExecution } from "./ConversationExecution";
import {
  useLiveTaskOutputSource,
  type LiveTaskOutputSource,
  type LiveTaskOutputView,
} from "./useLiveTaskOutput";
import { createLiveStore, useLiveStore } from "./live-store";
import { LiveOutputStatus } from "./LiveOutputView";
import {
  AgentMessageQueueView,
  useAgentMessageQueue,
} from "@/components/dashboard/AgentMessageQueue";
import {
  A2AContextView,
  useA2AContexts,
  WorkCollaboration,
} from "./A2AContextView";
import type { DeletedWorkSessions } from "./DeleteConversationDialog";
import type { CleanedSessions, CleanupAction } from "./CleanupSessionsDialog";
import {
  ArtifactInspectorContext,
  type SessionArtifactItem,
} from "./ArtifactInspectorContext";
import { getMessagingPlatform } from "@/lib/agents/platforms";
import { projectContent } from "@/lib/conversation/content-projection";
import { useWorkCompletionNotification } from "./useWorkCompletionNotification";
import {
  ComposerModelSelect,
  type ModelProviderOption,
} from "@/components/dashboard/ComposerModelSelect";
import { HookActivitySchema } from "../agents/HookActivity";
import { MessageScroller } from "@/components/agents/message-scroller";
import { resolveContextUsage } from "@/lib/context-usage";
import { workFailures, type WorkFailureCode } from "@/lib/work/failures";

function resolveWorkFailureCode(
  message: string | null | undefined,
): WorkFailureCode | null {
  if (!message) return null;
  if (workFailures.is(message)) return message;
  return (
    workFailures.codes.find((code) => workFailures.text(code) === message) ??
    null
  );
}
import { SubagentConversationScope } from "../agents/SubagentActivity";
import {
  activeConversationMessages,
  messageCompaction,
} from "@/lib/agents/conversation-context";
import {
  parseRuntimeCommand,
  sessionRuntimeCommands,
} from "@/lib/agents/runtime-commands";
import { isExecutableAgentRuntimeKind } from "@/lib/agents/runtime-kind";
import { usePersistentBoolean } from "@/lib/use-persistent-boolean";
import { workSidebarCookieName } from "@/lib/sidebar-preferences";
import {
  EMPTY_SIDEBAR_GROUP_PREFERENCES,
  sortSidebarItems,
  type SidebarGroupPreferences,
} from "@/lib/sidebar-groups";
import { apiRequest } from "@/lib/client/api";
import { deleteAgentAction } from "@/lib/agents/config-actions";
import { notify } from "@/components/dashboard/Toaster";
import {
  ConversationErrorCard,
  conversationErrorActionClassName,
  conversationErrorSubtleActionClassName,
} from "@/components/dashboard/ConversationErrorCard";
import { useFeedbackCapture } from "@/components/dashboard/FeedbackScreenshotCapture";
import { WorkTranscript } from "./WorkTranscript";
import { LocalAcpControl } from "./LocalAcpControl";
import { WorkSidebar, useWorkSidebarPreferences } from "./WorkSidebar";
import { WorkInboxButton } from "./WorkInboxButton";
import { desktopActivity } from "./DesktopSwitch";
import {
  WorkspacePanels,
  WorkspacePanelToggles,
  useWorkspacePanels,
} from "./WorkspacePanels";
import { useWorkComposer } from "./useWorkComposer";
import { usePrewarmedSandbox } from "./usePrewarmedSandbox";
import {
  useWorkSessionStream,
  useWorkStreamTurn,
  type WorkSessionStream,
} from "./useWorkSessionStream";
import type { StreamRuleTrigger } from "@/lib/agents/stream-rules";
import {
  ACTIVE_STATUSES,
  MESSAGEABLE_STATUSES,
  agentSettingsHref,
  workHref,
  type ConversationDetail,
  type ConversationSummary,
  type WorkAgent,
  type WorkItem,
} from "./work-types";

const EMPTY_EXPANDED_AGENTS: Record<string, boolean> = {};
const NO_DELETED_AGENTS: ReadonlySet<string> = new Set();

/** The new-Work draft of an Agent; reloading it keeps that Agent selected. */
function agentDraftHref(slug: string, agentId: string) {
  const base = `/app/${encodeURIComponent(slug)}/work`;
  return agentId ? `${base}?agent=${encodeURIComponent(agentId)}` : base;
}
const EMPTY_STREAM_RULE_TRIGGERS: StreamRuleTrigger[] = [];
const NO_LIVE_OUTPUT = createLiveStore<LiveTaskOutputView>({
  scope: null,
  output: null,
  dataParts: null,
  connection: "paused",
});

type LiveTurnProp =
  | "streamText"
  | "streamActivities"
  | "streamTodos"
  | "streamBudgetWarning"
  | "streamRuleTriggers"
  | "streamStartedAt"
  | "streamRuntimeKind"
  | "streamModelName"
  | "executionStage"
  | "streaming"
  | "includeStreamTurn";

/**
 * The transcript and its live turn. The turn is read from the stores here, so
 * an increment re-renders this subtree rather than the Work page around it.
 */
function WorkLiveTranscript({
  stream,
  workSessionId,
  sessionStatus,
  sessionActive,
  channel,
  pendingStartedAt,
  fallbackRuntimeKind,
  ...props
}: Omit<ComponentProps<typeof WorkTranscript>, LiveTurnProp> & {
  stream: WorkSessionStream;
  workSessionId: string | null;
  sessionStatus: string | undefined;
  sessionActive: boolean;
  /** An observed conversation's unpersisted output, shown instead of the Work stream. */
  channel: LiveTaskOutputSource | null;
  /** Start of a submitted turn that is not in the session yet. */
  pendingStartedAt?: number;
  fallbackRuntimeKind?: string;
}) {
  const turn = useWorkStreamTurn(stream, workSessionId, sessionStatus);
  const channelOutput = useLiveStore(
    channel ?? NO_LIVE_OUTPUT,
    (view) => view.output,
  );
  const pending = pendingStartedAt !== undefined;
  return (
    <WorkTranscript
      {...props}
      streamText={channelOutput ? channelOutput.text : turn.streamText}
      streamActivities={
        channelOutput ? channelOutput.activities : turn.streamActivities
      }
      streamTodos={channelOutput ? channelOutput.todos : turn.streamTodos}
      streamBudgetWarning={
        channelOutput ? channelOutput.budgetWarning : turn.streamBudgetWarning
      }
      streamRuleTriggers={
        channelOutput
          ? (channelOutput.streamRuleTriggers ?? EMPTY_STREAM_RULE_TRIGGERS)
          : turn.streamRuleTriggers
      }
      streamStartedAt={
        pending
          ? pendingStartedAt
          : channelOutput
            ? channelOutput.startedAt
            : turn.streamStartedAt
      }
      streamRuntimeKind={
        channelOutput
          ? channelOutput.runtimeKind
          : (turn.streamRuntimeKind ?? fallbackRuntimeKind)
      }
      streamModelName={
        channelOutput ? channelOutput.modelName : turn.streamModelName
      }
      executionStage={
        pending
          ? "preparing"
          : channelOutput
            ? (channelOutput.executionStage ?? "generating")
            : turn.executionStage
      }
      streaming={pending || sessionActive || Boolean(channelOutput?.active)}
      includeStreamTurn={pending || sessionActive || Boolean(channelOutput)}
    />
  );
}

/** Context use including the streamed reply, recounted every 256 characters. */
function WorkContextUsage({
  stream,
  workSessionId,
  messages,
  maxTokens,
  modelName,
  estimated,
  busy,
  onCompact,
  compacting,
}: {
  stream: WorkSessionStream;
  workSessionId: string | null;
  messages: Parameters<typeof resolveContextUsage>[0];
  maxTokens?: number | null;
  modelName?: string | null;
  estimated?: boolean;
  busy: boolean;
  onCompact?: () => void;
  compacting?: boolean;
}) {
  const bucket = useLiveStore(stream, (output) => {
    const length =
      output.workSessionId === workSessionId ? output.text.length : 0;
    return length === 0 ? 0 : Math.floor(length / 256) + 1;
  });
  const usage = useMemo(() => {
    const output = stream.get();
    return resolveContextUsage(messages, {
      maxTokens,
      modelName,
      context:
        bucket > 0 && output.workSessionId === workSessionId ? output.text : "",
      estimated,
    });
  }, [
    bucket,
    estimated,
    maxTokens,
    messages,
    modelName,
    stream,
    workSessionId,
  ]);
  return (
    <ConversationContextUsage
      busy={busy}
      usage={usage}
      onCompact={onCompact}
      compacting={compacting}
    />
  );
}

export function WorkspaceWork({
  slug,
  workspaceId,
  agents: serverAgents,
  canUseLocalAcp = false,
  providers,
  sessions,
  selectedWorkSessionId,
  selectedSession,
  requestedAgentId,
  requestedA2ATaskId,
  conversations = [],
  selectedConversation = null,
  hasChannels = false,
  hasTriggers = false,
  initialExpandedAgents = EMPTY_EXPANDED_AGENTS,
  initialGroupPreferences = EMPTY_SIDEBAR_GROUP_PREFERENCES,
  initialSidebarOpen = true,
}: {
  slug: string;
  workspaceId: string;
  agents: WorkAgent[];
  canUseLocalAcp?: boolean;
  providers: ModelProviderOption[];
  sessions: WorkItem[];
  selectedWorkSessionId: string | null;
  selectedSession?: WorkItem | null;
  requestedAgentId?: string;
  requestedA2ATaskId?: string;
  conversations?: ConversationSummary[];
  selectedConversation?: ConversationDetail | null;
  hasChannels?: boolean;
  hasTriggers?: boolean;
  initialExpandedAgents?: Record<string, boolean>;
  initialGroupPreferences?: SidebarGroupPreferences;
  initialSidebarOpen?: boolean;
}) {
  const t = useTranslations("console.work");
  const agentUi = useAgentUiLabels();
  const tAgents = useTranslations("console.agents");
  const composerT = useTranslations("console.workComposer");
  const tChannels = useTranslations("console.agentMessaging");
  const router = useRouter();
  const urlAgentId = useSearchParams().get("agent");
  // Agents being deleted leave the page at once; a failed delete restores them.
  const [deletedAgentIds, setDeletedAgentIds] =
    useState<ReadonlySet<string>>(NO_DELETED_AGENTS);
  const agents = useMemo(
    () =>
      deletedAgentIds.size
        ? serverAgents.filter((item) => !deletedAgentIds.has(item.id))
        : serverAgents,
    [serverAgents, deletedAgentIds],
  );
  const {
    control: completionNotificationControl,
    notifyCompletion,
    notifyInbox,
    enabled: alertsEnabled,
  } = useWorkCompletionNotification(workspaceId, slug);
  const sidebarPreferences = useWorkSidebarPreferences(
    workspaceId,
    initialExpandedAgents,
    initialGroupPreferences,
  );
  const initialSelected =
    selectedSession ??
    sessions.find((item) => item.id === selectedWorkSessionId) ??
    null;
  const workAgents = agents.filter((item) => item.supportsWork);
  const [items, setItems] = useState(sessions);
  const deletedWorkSessionIds = useRef(new Set<string>());
  // Server lists are authoritative after navigation/refresh; optimistic
  // entries survive until the server returns them.
  const [syncedSessions, setSyncedSessions] = useState(sessions);
  if (syncedSessions !== sessions) {
    setSyncedSessions(sessions);
    setItems((current) => {
      const known = new Set(sessions.map((item) => item.id));
      return [
        ...current.filter(
          (item) =>
            item.optimistic &&
            !known.has(item.id) &&
            !deletedWorkSessionIds.current.has(item.id),
        ),
        ...sessions.filter(
          (item) => !deletedWorkSessionIds.current.has(item.id),
        ),
      ];
    });
  }
  const [liveSelected, setLiveSelected] = useState<WorkItem | null>(null);
  const [optimisticWorkSessionId, setOptimisticWorkSessionId] = useState<
    string | null
  >(null);
  const serverSelectionKey = requestedA2ATaskId
    ? `a2a:${requestedAgentId ?? ""}:${requestedA2ATaskId}`
    : (selectedConversation?.id ?? selectedWorkSessionId);
  const [prevServerSelectionKey, setPrevServerSelectionKey] =
    useState(serverSelectionKey);
  if (prevServerSelectionKey !== serverSelectionKey) {
    setPrevServerSelectionKey(serverSelectionKey);
    if (
      selectedWorkSessionId === optimisticWorkSessionId ||
      selectedConversation !== null ||
      requestedA2ATaskId
    ) {
      setOptimisticWorkSessionId(null);
    }
  }
  const effectiveWorkSessionId =
    optimisticWorkSessionId ?? selectedWorkSessionId;
  const selectionKey = optimisticWorkSessionId ?? serverSelectionKey;
  const [draftSelectionKey, setDraftSelectionKey] = useState<string | null>(
    null,
  );
  if (draftSelectionKey && draftSelectionKey !== selectionKey)
    setDraftSelectionKey(null);
  const creatingMode =
    !optimisticWorkSessionId &&
    (!selectionKey || draftSelectionKey === selectionKey);
  const viewingA2A = Boolean(
    !creatingMode && !optimisticWorkSessionId && requestedA2ATaskId,
  );
  const conversation =
    creatingMode || viewingA2A || optimisticWorkSessionId
      ? null
      : selectedConversation;
  const [conversationBusy, setConversationBusy] = useState(false);
  const [mobilePane, setMobilePane] = useState<"sessions" | "work">("work");
  const [sidebarOpen, setSidebarOpen] = usePersistentBoolean(
    `toolplane:work-sidebar:${workspaceId}`,
    initialSidebarOpen,
    workSidebarCookieName(workspaceId),
  );
  const selected =
    creatingMode ||
    conversation ||
    viewingA2A ||
    (effectiveWorkSessionId &&
      deletedWorkSessionIds.current.has(effectiveWorkSessionId))
      ? null
      : liveSelected?.id === effectiveWorkSessionId
        ? liveSelected
        : ((effectiveWorkSessionId === selectedWorkSessionId
            ? initialSelected
            : null) ??
          items.find((item) => item.id === effectiveWorkSessionId) ??
          null);
  if (liveSelected && liveSelected.id !== selected?.id) setLiveSelected(null);
  const initialAgentId =
    selectedConversation?.agentId ??
    initialSelected?.agentId ??
    workAgents.find((item) => item.id === requestedAgentId)?.id ??
    workAgents[0]?.id ??
    "";
  const [agentId, setAgentId] = useState(initialAgentId);
  const [sandboxId, setSandboxId] = useState("");
  // The page stays mounted across Work navigations, so a later `?agent=`
  // (e.g. after creating an Agent) must select that Agent here too.
  const [syncedUrlAgentId, setSyncedUrlAgentId] = useState(urlAgentId);
  if (syncedUrlAgentId !== urlAgentId) {
    setSyncedUrlAgentId(urlAgentId);
    if (
      urlAgentId &&
      urlAgentId !== agentId &&
      workAgents.some((item) => item.id === urlAgentId)
    ) {
      setAgentId(urlAgentId);
      setSandboxId("");
    }
  }
  const [workingDirectory, setWorkingDirectory] = useState(
    initialSelected?.workingDirectory ?? ".",
  );
  const [belowEditorElement, setBelowEditorElement] =
    useState<HTMLDivElement | null>(null);
  const [followingOutput, setFollowingOutput] = useState(true);
  const [a2aArtifacts, setA2aArtifacts] = useState<SessionArtifactItem[]>([]);
  const agent = useMemo(
    () => agents.find((item) => item.id === agentId) ?? null,
    [agents, agentId],
  );
  const selectedAgent = viewingA2A
    ? (agents.find((item) => item.id === (requestedAgentId ?? agentId)) ?? null)
    : selected || conversation
      ? (agents.find(
          (item) => item.id === (conversation?.agentId ?? selected?.agentId),
        ) ?? null)
      : null;
  const sandboxOptions = agent?.sandboxes ?? [];
  const activeSandboxId =
    sandboxId ||
    sandboxOptions.find((item) => item.isDefault)?.id ||
    sandboxOptions[0]?.id ||
    "";
  const activeSandbox =
    sandboxOptions.find((item) => item.id === activeSandboxId) ?? null;
  const controlAgent = selectedAgent ?? agent;
  const controlSandbox = conversation
    ? (conversation.sandbox ?? null)
    : selected
      ? selected.sandbox
      : null;
  const conversationWorkspace = Boolean(conversation || selected);
  const workspacePending =
    controlSandbox &&
    ["copying", "provisioning"].includes(controlSandbox.status ?? "");
  const workspaceUnavailableLabel =
    conversationWorkspace && !controlSandbox
      ? t("conversationWorkspaceNotCreated")
      : workspacePending
        ? t("conversationWorkspaceProvisioning")
        : t("noSandbox");
  // Turn choices follow the conversation; its sandbox identity arrives after creation.
  const conversationScope = `${controlAgent?.id}:${selected?.id ?? conversation?.id ?? "new"}`;
  const composerScope = `${controlAgent?.id}:${controlSandbox?.id}:${selected?.id ?? conversation?.id ?? "new"}`;
  const commandRuntimeKind = conversation
    ? (conversation.runtimeKind ?? "")
    : selected
      ? selected.runtimeKind
      : (controlAgent?.runtimeKind ?? "");
  const sessionReadOnly = viewingA2A
    ? true
    : conversation
      ? conversation.readOnly ||
        !isExecutableAgentRuntimeKind(conversation.runtimeKind)
      : selected
        ? selected.readOnly !== false ||
          !isExecutableAgentRuntimeKind(selected.runtimeKind)
        : !isExecutableAgentRuntimeKind(controlAgent?.runtimeKind);
  // Channel and External App executions remain read-only here; native dialogs use their own authorization.
  const channelConversation = Boolean(conversation?.source);
  const externalConversation = Boolean(conversation?.externalApp);
  const observingConversation = Boolean(
    conversation &&
      isExecutableAgentRuntimeKind(conversation.runtimeKind) &&
      (channelConversation || sessionReadOnly),
  );
  const approvalConversationBase = conversation
    ? `/api/v1/agents/${encodeURIComponent(conversation.agentId)}/conversations/${encodeURIComponent(conversation.id)}`
    : selected?.conversationId
      ? `/api/v1/agents/${encodeURIComponent(selected.agentId)}/conversations/${encodeURIComponent(selected.conversationId)}`
      : null;
  // Frames land in a store; this component selects only the fields it lays out,
  // and the transcript subscribes to the rest.
  const conversationLive = useLiveTaskOutputSource({
    // Conversation events currently exclude WorkSession-backed conversations.
    // Work approvals recover from the authenticated Work native UI projection.
    url:
      conversation && approvalConversationBase
        ? `${approvalConversationBase}/events`
        : null,
    onSettled: () => router.refresh(),
    onTranscriptChange: () => router.refresh(),
    onRevoked: () => router.refresh(),
  });
  const conversationConnection = useLiveStore(
    conversationLive,
    (view) => view.connection,
  );
  const conversationDataParts = useLiveStore(
    conversationLive,
    (view) => view.dataParts,
  );
  const liveTaskId = useLiveStore(
    conversationLive,
    (view) => view.output?.taskId,
  );
  const liveStartedAt = useLiveStore(
    conversationLive,
    (view) => view.output?.startedAt,
  );
  const liveActive = useLiveStore(
    conversationLive,
    (view) => view.output?.active === true,
  );
  const liveDesktopTools = useLiveStore(
    conversationLive,
    (view) => desktopActivity(view.output?.activities ?? [], true).aiActive,
  );
  const liveDesktopActing = useLiveStore(
    conversationLive,
    (view) => desktopActivity(view.output?.activities ?? [], true).aiActing,
  );
  const approvalParts =
    conversation && conversationConnection === "revoked"
      ? []
      : conversation && conversationConnection === "live"
        ? conversationDataParts
        : null;
  const approvalEndpoint =
    approvalConversationBase &&
    (!conversation || conversationConnection !== "revoked")
      ? `${approvalConversationBase}/tool-approvals`
      : undefined;
  const observedTaskId = observingConversation ? liveTaskId : undefined;
  const observedStartedAt = observingConversation ? liveStartedAt : undefined;
  const conversationOutputActive = observingConversation && liveActive;
  const conversationOutputPersisted = Boolean(
    observedTaskId !== undefined &&
      !conversationOutputActive &&
      conversation?.messages.some((message) =>
        message.parts.some(
          (part) =>
            part.type === "data-agent-task" &&
            part.data &&
            typeof part.data === "object" &&
            "taskId" in part.data &&
            part.data.taskId === observedTaskId &&
            (observedStartedAt === undefined ||
              ("startedAt" in part.data &&
                part.data.startedAt === observedStartedAt)),
        ),
      ),
  );
  const conversationAccessRevoked =
    observingConversation && conversationConnection === "revoked";
  useEffect(() => {
    // Pick up the incoming channel message once per turn, not once per token.
    if (observedTaskId && observedStartedAt !== undefined) router.refresh();
  }, [observedTaskId, observedStartedAt, router]);
  const unappliedDraft = Boolean(
    !viewingA2A &&
      !selected &&
      !conversation &&
      isExecutableAgentRuntimeKind(agent?.runtimeKind) &&
      agent?.currentRevisionVersion === 0,
  );
  const commands = sessionReadOnly
    ? []
    : sessionRuntimeCommands(commandRuntimeKind, selected?.messages ?? []);
  const conversationWorkspaceApiBase = conversation
    ? `/api/v1/agents/${conversation.agentId}/conversations/${conversation.id}/sandbox`
    : undefined;
  const workspaceRpcApiBase = selected
    ? `/api/v1/work-sessions/${selected.id}/sandbox/rpc`
    : conversationWorkspaceApiBase
      ? `${conversationWorkspaceApiBase}/rpc`
      : undefined;
  const workspaceTerminalApiBase = selected
    ? `/api/v1/work-sessions/${selected.id}/sandbox/terminal`
    : conversationWorkspaceApiBase
      ? `${conversationWorkspaceApiBase}/terminal`
      : undefined;
  const activeWorkingDirectory = conversation
    ? "."
    : (selected?.workingDirectory ?? workingDirectory);
  const workReturnTo = viewingA2A
    ? `/app/${encodeURIComponent(slug)}/work?agent=${encodeURIComponent(requestedAgentId ?? agentId)}&a2a=${encodeURIComponent(requestedA2ATaskId ?? "")}`
    : conversation
      ? `/app/${encodeURIComponent(slug)}/work?agent=${encodeURIComponent(conversation.agentId)}&c=${encodeURIComponent(conversation.id)}`
      : selected
        ? workHref(slug, selected.id)
        : `/app/${encodeURIComponent(slug)}/work`;
  const needsFirstAgent = providers.length > 0 && !agents.length;
  const newAgentHref = `/app/${encodeURIComponent(slug)}/agents?create=1&returnTo=${encodeURIComponent(workReturnTo)}`;
  const selectedStatus = selected?.status;
  const selectedActive = Boolean(
    selectedStatus && ACTIVE_STATUSES.has(selectedStatus),
  );
  const activeAgentId = viewingA2A
    ? (requestedAgentId ?? agentId)
    : (conversation?.agentId ?? selected?.agentId ?? agentId);
  const a2a = useA2AContexts(
    slug,
    agents
      .filter(
        (item) =>
          (item.a2aEnabled || (viewingA2A && item.id === activeAgentId)) &&
          (item.id === activeAgentId ||
            (sidebarPreferences.expandedAgents[item.id] ??
              conversations.some((entry) => entry.agentId === item.id))),
      )
      .map((item) => item.id),
    viewingA2A ? activeAgentId : undefined,
    viewingA2A ? requestedA2ATaskId : undefined,
  );
  const activeResourceId =
    viewingA2A && a2a.context
      ? `a2a:${a2a.context.contextId}`
      : conversation
        ? `conversation:${conversation.id}`
        : selected
          ? `session:${selected.id}`
          : null;
  const activeResourceIdRef = useRef(activeResourceId);
  activeResourceIdRef.current = activeResourceId;

  const order = useSnapshotOrder(selected?.id ?? null);
  const refreshSelected = useCallback(async () => {
    const id = order.scope;
    if (!id || !order.active || deletedWorkSessionIds.current.has(id))
      return false;
    const request = order.begin();
    const result = await apiRequest<WorkItem>(`/api/v1/work-sessions/${id}`, {
      cache: "no-store",
    });
    if (!order.active || deletedWorkSessionIds.current.has(id)) return false;
    if (lostConversationAccess(result.status)) {
      order.invalidate();
      deletedWorkSessionIds.current.add(id);
      setLiveSelected(null);
      setItems((current) => current.filter((item) => item.id !== id));
      router.refresh();
      return false;
    }
    if (!result.ok || result.data?.id !== id || !order.accept(request))
      return false;
    const next: WorkItem = {
      ...result.data,
      artifacts: Array.isArray(result.data.artifacts)
        ? result.data.artifacts.filter(
            (item): item is string => typeof item === "string",
          )
        : [],
    };
    setLiveSelected(next);
    setItems((current) =>
      current.map((item) => (item.id === next.id ? next : item)),
    );
    return true;
  }, [order, router]);

  const messageQueue = useAgentMessageQueue({
    agentId: selected?.agentId,
    conversationId: selected?.conversationId,
    active: selectedActive,
    readyToDispatch: selectedStatus === "running",
    onRefresh: () => {
      void refreshSelected();
    },
  });
  const stream = useWorkSessionStream({
    selectedWorkSessionId: order.scope,
    invalidateHistory: order.invalidate,
    creatingMode,
    selectedActive,
    refreshSelected,
    notifyCompletion,
    observeMessageQueue: messageQueue.observe,
  });
  // Only the desktop switch state, not each increment, reaches this component.
  const streamDesktopTools = useLiveStore(
    stream.store,
    (output) =>
      output.workSessionId === effectiveWorkSessionId &&
      desktopActivity(output.activities, true).aiActive,
  );
  const streamDesktopActing = useLiveStore(
    stream.store,
    (output) =>
      output.workSessionId === effectiveWorkSessionId &&
      desktopActivity(output.activities, true).aiActing,
  );
  const running = Boolean(selected && ACTIVE_STATUSES.has(selected.status));
  const canSend =
    !sessionReadOnly &&
    !unappliedDraft &&
    (selected
      ? MESSAGEABLE_STATUSES.has(selected.status)
      : Boolean(
          agent?.ready && isExecutableAgentRuntimeKind(agent.runtimeKind),
        ));
  const describeRuntimeError = useRuntimeErrorText();
  const { openFeedbackDrawer, capturing: capturingFeedback } =
    useFeedbackCapture();
  const composer = useWorkComposer({
    slug,
    workspaceId,
    providers,
    agent,
    agentId,
    controlAgent,
    activeSandboxId,
    workingDirectory,
    selected,
    conversation,
    sessionReadOnly,
    selectedActive,
    running,
    canSend,
    commandRuntimeKind,
    commands,
    conversationScope,
    composerScope,
    messageQueue,
    activeResourceIdRef,
    describeRuntimeError,
    refreshSelected,
    setItems,
    setLiveSelected,
    setFollowingOutput,
    setDraftSelectionKey,
    setOptimisticWorkSessionId,
    resetStream: stream.resetStream,
    isCurrentSession: () =>
      order.active &&
      Boolean(order.scope) &&
      !deletedWorkSessionIds.current.has(order.scope ?? ""),
  });
  const sessionArtifacts = useMemo<SessionArtifactItem[]>(() => {
    if (viewingA2A) return a2aArtifacts;
    const activeMessages = activeConversationMessages(
      conversation?.messages ?? selected?.messages ?? [],
    );
    const defaultAttachmentLabel = tAgents("attachment");
    return activeMessages.flatMap((message) => {
      if (message.role !== "assistant" || !Array.isArray(message.parts))
        return [];
      const projected = projectContent(message.id, message.parts, {
        streaming: false,
      });
      return projected.flatMap((block) =>
        block.kind === "file"
          ? [
              {
                id: block.id,
                name: block.filename ?? defaultAttachmentLabel,
                ...(block.url ? { url: block.url } : {}),
                ...(block.textContent !== undefined
                  ? { textContent: block.textContent }
                  : {}),
                mimeType: block.mediaType,
                size: block.size,
                producer: block.producer,
              },
            ]
          : [],
      );
    });
  }, [
    viewingA2A,
    a2aArtifacts,
    conversation?.messages,
    selected?.messages,
    tAgents,
  ]);
  // Before the first message, the browser panel shows the prewarmed draft's sandbox.
  const draftConversationId =
    !viewingA2A && !selected && !conversation
      ? composer.prewarmedConversationId
      : null;
  const prewarmedSandbox = usePrewarmedSandbox(
    draftConversationId ? agentId : null,
    draftConversationId,
  );
  const screenSandbox = controlSandbox ?? prewarmedSandbox.sandbox;
  const panelSessionScope = viewingA2A
    ? `a2a:${activeAgentId}:${a2a.context?.contextId ?? requestedA2ATaskId ?? ""}`
    : creatingMode
      ? `draft:${controlAgent?.id ?? agentId}`
      : `session:${controlAgent?.id ?? agentId}:${conversation?.id ?? selected?.id ?? "new"}`;
  const panels = useWorkspacePanels({
    slug,
    agentId: viewingA2A ? null : activeAgentId || null,
    desktopAgentId:
      !viewingA2A &&
      !sessionReadOnly &&
      controlAgent &&
      isExecutableAgentRuntimeKind(controlAgent.runtimeKind)
        ? controlAgent.id
        : null,
    conversationId: conversation?.id ?? (selected?.conversationId || null),
    draftConversationId,
    desktopRevision: `${controlAgent?.currentRevisionVersion ?? ""}:${
      conversation?.agentRevisionVersion ?? selected?.agentRevisionVersion ?? ""
    }`,
    refreshSession: () => {
      void refreshSelected();
      router.refresh();
    },
    // Work sessions reload their own record; a server-selected conversation needs the page data.
    refreshSandbox: () => {
      if (conversation) router.refresh();
      else if (draftConversationId) prewarmedSandbox.refresh();
      else void refreshSelected();
    },
    // Server-selected conversations stream through the conversation events; Work sessions through their own stream.
    desktopActivity: conversation
      ? {
          aiActive: liveActive && liveDesktopTools,
          aiActing: liveDesktopActing,
        }
      : {
          aiActive: running && streamDesktopTools,
          aiActing: streamDesktopActing,
        },
    controlSandbox: screenSandbox,
    sandboxApiBase: sessionReadOnly
      ? undefined
      : selected
        ? `/api/v1/work-sessions/${selected.id}/sandbox`
        : conversationWorkspaceApiBase,
    composerScope: viewingA2A
      ? `a2a:${activeAgentId}:${a2a.context?.contextId ?? requestedA2ATaskId ?? ""}`
      : composerScope,
    sessionScope: panelSessionScope,
    artifacts: sessionArtifacts,
  });
  const { busy, composerPending } = composer;
  const localCommand = Boolean(
    parseRuntimeCommand(composer.draft, commandRuntimeKind),
  );
  const errorMessage = composer.error ?? selected?.error;
  const runtimeError = describeRuntimeError(errorMessage);
  const storageQuotaExceeded = errorMessage === STORAGE_QUOTA_EXCEEDED;
  const workFailureCode = resolveWorkFailureCode(errorMessage);
  const visibleError =
    errorMessage === "WORK_AGENT_REFERENCE_FORBIDDEN"
      ? composerT("agentReferenceForbidden")
      : errorMessage === "Invalid references"
        ? composerT("referenceFailed")
        : storageQuotaExceeded
          ? tAgents("attachmentStorageQuotaExceeded")
          : workFailureCode
            ? t(`failures.${workFailureCode}`)
            : errorMessage;
  const configurationError = /no configured model/i.test(visibleError ?? "");
  const lastUserMessage = (
    conversation?.messages ??
    selected?.messages ??
    []
  ).findLast((message) => message.role === "user");
  const retryableMessageId =
    selected &&
    selected.status === "failed" &&
    !sessionReadOnly &&
    selected.runtimeKind === "pi-sdk" &&
    !controlAgent?.acpEngine &&
    !selectedActive &&
    !composerPending &&
    !conversationAccessRevoked &&
    lastUserMessage
      ? lastUserMessage.id
      : null;
  const showConfigurationNotice =
    !viewingA2A &&
    (configurationError ||
      (!selected && !conversation && agent && !agent.ready && !unappliedDraft));
  const displayedErrorText =
    errorMessage === "PI_MCP_TOOLS_UNAVAILABLE" && visibleError
      ? visibleError
      : runtimeError
        ? runtimeError.text
        : visibleError;
  const isMcpToolsUnavailable =
    runtimeError?.code === "PI_MCP_TOOLS_UNAVAILABLE" ||
    workFailureCode === "PI_MCP_TOOLS_UNAVAILABLE";
  const hasTranscriptView = Boolean(
    selected || conversation || composer.pendingTurn,
  );
  const errorCard =
    visibleError && !configurationError ? (
      <ConversationErrorCard
        actions={
          <>
            {isMcpToolsUnavailable && controlAgent ? (
              <button
                type="button"
                className={conversationErrorActionClassName}
                onClick={() =>
                  router.push(
                    agentSettingsHref(
                      slug,
                      controlAgent.id,
                      workReturnTo,
                      "mcp",
                    ),
                  )
                }
              >
                <Settings2 aria-hidden="true" className="size-3.5" />
                <span>{tAgents("configureAgent")}</span>
              </button>
            ) : null}
            {storageQuotaExceeded ? <ManageFilesButton /> : null}
            {retryableMessageId ? (
              <button
                type="button"
                disabled={Boolean(busy)}
                className={conversationErrorActionClassName}
                onClick={() =>
                  void composer.mutateConversationTree({
                    kind: "retry",
                    messageId: retryableMessageId,
                  })
                }
              >
                <RotateCcw aria-hidden="true" className="size-3.5" />
                <span>{t("tree.retry")}</span>
              </button>
            ) : null}
            <button
              type="button"
              className={conversationErrorSubtleActionClassName}
              disabled={capturingFeedback}
              onClick={() => {
                openFeedbackDrawer({
                  workspaceSlug: slug,
                  category: "failure",
                  errorText: displayedErrorText ?? "",
                  failureCode:
                    runtimeError?.code ?? workFailureCode ?? undefined,
                  workSessionId: selected?.id,
                  conversationId: conversation?.id ?? selected?.conversationId,
                  agentId: controlAgent?.id ?? agent?.id,
                  agentName: controlAgent?.name ?? agent?.name,
                  sessionTitle:
                    conversation?.title ||
                    selected?.title ||
                    selected?.task ||
                    undefined,
                });
              }}
            >
              <Flag aria-hidden="true" className="size-3" />
              <span>{t("reportThisIssue")}</span>
            </button>
          </>
        }
      >
        {displayedErrorText}
      </ConversationErrorCard>
    ) : null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: Selection changes reset the existing provisioning poll.
  useEffect(() => {
    if (
      selected ||
      observingConversation ||
      (!conversationBusy &&
        !["copying", "provisioning"].includes(controlSandbox?.status ?? ""))
    )
      return;
    const interval = window.setInterval(() => router.refresh(), 1_500);
    return () => window.clearInterval(interval);
  }, [
    controlSandbox?.status,
    conversationBusy,
    router,
    observingConversation,
    selected,
    conversation,
  ]);

  useEffect(() => {
    if ((!hasChannels && !hasTriggers) || conversation || conversationBusy)
      return;
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, 15_000);
    return () => window.clearInterval(interval);
  }, [hasChannels, hasTriggers, conversation, conversationBusy, router]);

  const sessionContextWindow =
    conversation?.contextWindow ?? selected?.contextWindow;
  const sessionModelName =
    conversation?.modelOverride?.model ??
    conversation?.modelName ??
    selected?.modelName;
  const sessionContextEstimated =
    conversation?.contextWindowEstimated ?? selected?.contextWindowEstimated;
  const renderedHookIds = useMemo(
    () =>
      (conversation?.messages ?? selected?.messages ?? []).flatMap((message) =>
        message.parts.flatMap((part) => {
          if (
            part.type !== "hook-activity" &&
            part.type !== "data-hook-activity"
          )
            return [];
          const parsed = HookActivitySchema.safeParse(part.data);
          return parsed.success ? [`native-hook:${parsed.data.id}`] : [];
        }),
      ),
    [conversation?.messages, selected?.messages],
  );
  const activeUsageMessages = useMemo(
    () =>
      activeConversationMessages(
        conversation?.messages ?? selected?.messages ?? [],
      ).map((message) => ({
        parts: Array.isArray(message.parts) ? message.parts : [],
      })),
    [conversation?.messages, selected?.messages],
  );

  useEffect(() => {
    if (!order.scope) return;
    // Idle sessions have no SSE. Revalidate on return and pick up turns or
    // deletions from other tabs while both are visible.
    const refresh = () => {
      if (!document.hidden) void refreshSelected();
    };
    const interval =
      selected?.titlePending || !selectedActive
        ? window.setInterval(refresh, selected?.titlePending ? 2_000 : 5_000)
        : undefined;
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [order, selectedActive, refreshSelected, selected?.titlePending]);

  function startNewWork(nextAgentId = agentId) {
    sidebarPreferences.revealAgent(nextAgentId);
    setAgentId(nextAgentId);
    setSandboxId("");
    setOptimisticWorkSessionId(null);
    setDraftSelectionKey(serverSelectionKey);
    setMobilePane("work");
    composer.clearDraft();
    setWorkingDirectory(".");
    // `null` state lets Next adopt the URL, so `useSearchParams` sees it too.
    window.history.replaceState(null, "", agentDraftHref(slug, nextAgentId));
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLTextAreaElement>(
          '[data-ui="chat.composer"] textarea',
        )
        ?.focus(),
    );
  }

  const [agentSwitcherOpen, setAgentSwitcherOpen] = useState(false);
  const sortedWorkAgents = useMemo(
    () =>
      sortSidebarItems(
        workAgents,
        sidebarPreferences.groupPreferences.entityOrder,
      ),
    [workAgents, sidebarPreferences.groupPreferences.entityOrder],
  );
  const switcherAgent = controlAgent ?? agent;
  const hasWorkspacePanel = Boolean(
    !viewingA2A && (controlSandbox || conversationWorkspace),
  );
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || hasOpenDialog()) return;
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === "o"
      ) {
        if (!switcherAgent && !workAgents.length) return;
        event.preventDefault();
        const nextAgentId = switcherAgent?.id ?? workAgents[0]?.id ?? "";
        sidebarPreferences.revealAgent(nextAgentId);
        setAgentId(nextAgentId);
        setSandboxId("");
        setOptimisticWorkSessionId(null);
        setDraftSelectionKey(serverSelectionKey);
        setMobilePane("work");
        composer.clearDraft();
        setWorkingDirectory(".");
        window.history.replaceState(
          null,
          "",
          agentDraftHref(slug, nextAgentId),
        );
        requestAnimationFrame(() =>
          document
            .querySelector<HTMLTextAreaElement>(
              '[data-ui="chat.composer"] textarea',
            )
            ?.focus(),
        );
        return;
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "b"
      ) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        setSidebarOpen((current) => !current);
        return;
      }
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "j" &&
        (hasWorkspacePanel || panels.artifacts.length > 0)
      ) {
        event.preventDefault();
        panels.togglePanel(
          panels.desktopPanel ?? (hasWorkspacePanel ? "files" : "artifacts"),
        );
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    composer,
    hasWorkspacePanel,
    panels,
    serverSelectionKey,
    setSidebarOpen,
    sidebarPreferences,
    slug,
    switcherAgent,
    workAgents,
  ]);

  /** After deleting Work sessions, show the Agent's next conversation if the open one went away. */
  function removeWorkSessions({
    agentId,
    workSessionIds,
  }: DeletedWorkSessions) {
    const removed = new Set(workSessionIds);
    for (const id of removed) deletedWorkSessionIds.current.add(id);
    setItems((current) => current.filter((item) => !removed.has(item.id)));
    const active = activeResourceIdRef.current;
    if (
      !active?.startsWith("session:") ||
      !removed.has(active.slice("session:".length))
    )
      return;
    const order =
      sidebarPreferences.groupPreferences.conversationOrder?.[agentId];
    const nextSession = sortSidebarItems(
      items.filter(
        (item) =>
          item.agentId === agentId &&
          !deletedWorkSessionIds.current.has(item.id),
      ),
      order,
    )[0];
    const nextConversation = sortSidebarItems(
      conversations.filter((item) => item.agentId === agentId),
      order,
    )[0];
    const href = nextSession
      ? workHref(slug, nextSession.id)
      : nextConversation
        ? `/app/${encodeURIComponent(slug)}/work?agent=${encodeURIComponent(agentId)}&c=${encodeURIComponent(nextConversation.id)}`
        : `/app/${encodeURIComponent(slug)}/work?agent=${encodeURIComponent(agentId)}`;
    router.replace(href, { scroll: false });
  }

  /**
   * After a cleanup run, drops deleted resources and leaves the open one if it
   * went away, like the single deletes do.
   */
  function finishCleanup(action: CleanupAction, cleaned: CleanedSessions) {
    const { agentId: cleanedAgentId } = cleaned;
    if (action === "delete") {
      if (cleaned.workSessionIds.length)
        removeWorkSessions({
          agentId: cleanedAgentId,
          workSessionIds: cleaned.workSessionIds,
        });
      if (cleaned.a2aContextIds.length)
        a2a.removeContexts(cleanedAgentId, cleaned.a2aContextIds);
      const active = activeResourceIdRef.current;
      if (
        (active?.startsWith("conversation:") &&
          cleaned.conversationIds.includes(
            active.slice("conversation:".length),
          )) ||
        (active?.startsWith("a2a:") &&
          cleaned.a2aContextIds.includes(active.slice("a2a:".length)))
      )
        router.replace(
          `/app/${encodeURIComponent(slug)}/work?agent=${encodeURIComponent(cleanedAgentId)}`,
          { scroll: false },
        );
    }
    router.refresh();
  }

  /** Removes the Agent from the page first, then deletes it on the server. */
  async function deleteAgent(target: WorkAgent) {
    setDeletedAgentIds((current) => new Set(current).add(target.id));
    const nextAgentId =
      sortedWorkAgents.find((item) => item.id !== target.id)?.id ?? "";
    if (activeAgentId === target.id) startNewWork(nextAgentId);
    else if (agentId === target.id) setAgentId(nextAgentId);
    const formData = new FormData();
    formData.set("workspace", slug);
    formData.set("agentId", target.id);
    const result = await deleteAgentAction(formData).catch(
      () => ({ error: "delete_failed" }) as const,
    );
    if ("ok" in result) {
      notify(tAgents("agentDeleted"));
      return;
    }
    setDeletedAgentIds((current) => {
      const next = new Set(current);
      next.delete(target.id);
      return next;
    });
    notify(tAgents(`deleteAgentErrors.${result.error}`), { severity: "error" });
  }

  const activeFolderKey = channelConversation
    ? `channel:${activeAgentId}`
    : conversation?.triggerId
      ? `trigger:${activeAgentId}`
      : externalConversation
        ? `external:${activeAgentId}`
        : viewingA2A
          ? `a2a:${activeAgentId}`
          : null;

  const inspectorArtifactId =
    panels.desktopPanel === "artifacts" || panels.mobilePanel === "artifacts"
      ? panels.selectedArtifactId
      : null;
  const inspectorValue = useMemo(
    () => ({
      selectedArtifactId: inspectorArtifactId,
      openArtifact: panels.openArtifact,
    }),
    [inspectorArtifactId, panels.openArtifact],
  );
  const scopeAgentId = controlAgent?.id ?? agentId;
  const subagentScope = useMemo(
    () => ({ slug, agentId: scopeAgentId }),
    [slug, scopeAgentId],
  );
  const conversationMessages = conversation?.messages;
  const agentInitialMessages = useMemo(
    () =>
      (conversationMessages ?? []).filter(
        (message) => !messageCompaction(message),
      ) as AgentUIMessage[],
    [conversationMessages],
  );
  const channelOutputShown =
    observingConversation &&
    !conversationAccessRevoked &&
    observedTaskId !== undefined &&
    !conversationOutputPersisted;

  return (
    <SubagentConversationScope.Provider value={subagentScope}>
      <ArtifactInspectorContext.Provider value={inspectorValue}>
        <ChatApp
          open={sidebarOpen}
          onOpenChange={setSidebarOpen}
          openMobile={mobilePane === "sessions"}
          onOpenMobileChange={(open) =>
            setMobilePane(open ? "sessions" : "work")
          }
          className="relative flex h-full min-w-0"
        >
          <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
            <WorkSidebar
              slug={slug}
              agents={agents}
              items={items}
              conversations={conversations}
              a2aPages={a2a.pages}
              a2aContext={a2a.context}
              onLoadMoreA2A={a2a.loadMore}
              preferences={sidebarPreferences}
              activeAgentId={activeAgentId}
              activeResourceId={activeResourceId}
              activeFolderKey={activeFolderKey}
              selectedWorkSessionId={effectiveWorkSessionId}
              conversationId={conversation?.id}
              workReturnTo={workReturnTo}
              onNewWork={startNewWork}
              onNavigate={() => {
                setOptimisticWorkSessionId(null);
                setDraftSelectionKey(null);
                setMobilePane("work");
              }}
              onWorkSessionDeleted={removeWorkSessions}
              onSessionsCleaned={finishCleanup}
              onDeleteAgent={(target) => void deleteAgent(target)}
            />

            <AnimatedSidebarInset className="h-full min-h-0 min-w-0 flex-1 overflow-hidden">
              <section
                aria-label={t("title")}
                className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background"
              >
                <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border/50 bg-background px-3 sm:px-5">
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    <ChatAppSidebarTrigger
                      openLabel={t("showSidebar")}
                      closeLabel={t("hideSidebar")}
                    >
                      <PanelLeft className="size-4" />
                    </ChatAppSidebarTrigger>
                    {canUseLocalAcp && (
                      <LocalAcpControl key={slug} slug={slug} />
                    )}
                    {sortedWorkAgents.length > 0 && switcherAgent ? (
                      <MorphPopover
                        open={agentSwitcherOpen}
                        onOpenChange={setAgentSwitcherOpen}
                        className="min-w-0"
                      >
                        <MorphPopoverTrigger>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label={t("switchAgent")}
                            className="h-8 min-w-0 gap-1.5 rounded-lg px-2 text-foreground hover:bg-muted"
                          >
                            <Bot className="size-4 shrink-0 text-primary" />
                            <span
                              aria-hidden="true"
                              title={
                                switcherAgent.ready
                                  ? t("agentReady")
                                  : t("agentNeedsSetup")
                              }
                              className={cn(
                                "size-1.5 shrink-0 rounded-full",
                                switcherAgent.ready
                                  ? "bg-emerald-500"
                                  : "bg-amber-500",
                              )}
                            />
                            <span className="sr-only">
                              {switcherAgent.ready
                                ? t("agentReady")
                                : t("agentNeedsSetup")}
                            </span>
                            <span className="max-w-32 truncate text-sm font-medium sm:max-w-48">
                              {switcherAgent.name}
                            </span>
                            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                          </Button>
                        </MorphPopoverTrigger>
                        <MorphPopoverContent
                          side="bottom"
                          align="start"
                          sideOffset={6}
                          className="z-50 w-72 max-w-[calc(100vw-2rem)] p-1.5"
                        >
                          <div className="max-h-72 space-y-0.5 overflow-y-auto overscroll-contain">
                            {sortedWorkAgents.map((item) => {
                              const current = item.id === switcherAgent.id;
                              return (
                                <button
                                  key={item.id}
                                  type="button"
                                  onClick={() => {
                                    setAgentSwitcherOpen(false);
                                    startNewWork(item.id);
                                  }}
                                  className={cn(
                                    "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors hover:bg-muted/70",
                                    current && "bg-muted/80 font-medium",
                                  )}
                                >
                                  <span
                                    aria-hidden="true"
                                    className={cn(
                                      "size-2 shrink-0 rounded-full",
                                      item.ready
                                        ? "bg-emerald-500"
                                        : "bg-amber-500",
                                    )}
                                  />
                                  <span className="sr-only">
                                    {item.ready
                                      ? t("agentReady")
                                      : t("agentNeedsSetup")}
                                  </span>
                                  <div className="min-w-0 flex-1">
                                    <div className="truncate text-foreground">
                                      {item.name}
                                    </div>
                                    {item.model ? (
                                      <div className="truncate font-mono text-[11px] text-muted-foreground">
                                        {item.model}
                                      </div>
                                    ) : null}
                                  </div>
                                  {current ? (
                                    <Check className="size-4 shrink-0 text-primary" />
                                  ) : null}
                                </button>
                              );
                            })}
                          </div>
                          <div className="my-1 h-px bg-border" />
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                              setAgentSwitcherOpen(false);
                              router.push(newAgentHref);
                            }}
                            className="w-full justify-start gap-2 rounded-lg text-sm"
                          >
                            <Plus className="size-4" />
                            <span>{t("newAgent")}</span>
                          </Button>
                        </MorphPopoverContent>
                      </MorphPopover>
                    ) : switcherAgent ? (
                      <span className="truncate text-sm font-medium text-foreground">
                        {switcherAgent.name}
                      </span>
                    ) : null}
                    {viewingA2A || selected || conversation ? (
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          aria-hidden="true"
                          className="hidden text-muted-foreground/40 sm:inline"
                        >
                          /
                        </span>
                        <p className="truncate text-sm text-muted-foreground">
                          {viewingA2A
                            ? a2a.context?.title ||
                              a2a.context?.peer.name ||
                              t("a2a.title")
                            : conversation?.title ||
                              conversation?.externalApp?.name ||
                              selected?.title ||
                              selected?.task ||
                              t("untitledSession")}
                        </p>
                        {viewingA2A ? (
                          <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                            {t("a2a.group")}
                          </span>
                        ) : channelConversation && conversation?.source ? (
                          <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                            {getMessagingPlatform(conversation.source.platform)
                              ?.label ?? t("channelGroup")}
                          </span>
                        ) : externalConversation &&
                          conversation?.externalApp ? (
                          <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                            {conversation.externalApp.name} ·{" "}
                            {t(
                              conversation.externalApp.via === "widget"
                                ? "externalSourceWidget"
                                : "externalSourceApi",
                            )}
                          </span>
                        ) : null}
                        {channelConversation && conversation?.modelOverride ? (
                          <span
                            className="max-w-48 truncate rounded-full bg-muted px-2.5 py-1 text-[11px] text-muted-foreground"
                            title={
                              conversation.modelOverride.providerName ??
                              undefined
                            }
                          >
                            {tChannels("sessionModelOverride", {
                              model: conversation.modelOverride.model,
                            })}
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <WorkInboxButton
                      key={workspaceId}
                      slug={slug}
                      agents={agents}
                      selected={selected}
                      alertsEnabled={alertsEnabled}
                      notifyCompletion={notifyCompletion}
                      notifyInbox={notifyInbox}
                    />
                    {!sessionReadOnly &&
                    !channelConversation &&
                    !externalConversation &&
                    !conversation?.triggerId &&
                    selectedAgent?.a2aEnabled &&
                    (selected?.id || conversation?.id) ? (
                      <WorkCollaboration
                        key={panelSessionScope}
                        slug={slug}
                        agentId={activeAgentId}
                        entryKind={selected ? "work" : "chat"}
                        sourceId={selected?.id ?? conversation?.id ?? ""}
                      />
                    ) : null}
                    {completionNotificationControl}
                    <WorkspacePanelToggles
                      panels={panels}
                      readOnly={
                        sessionReadOnly || controlSandbox?.readOnly === true
                      }
                      hasSandbox={hasWorkspacePanel}
                    />
                  </div>
                </header>
                {viewingA2A ? (
                  <p
                    role="status"
                    className="border-b border-border/60 bg-muted/15 px-4 py-2 text-xs text-muted-foreground sm:px-5"
                  >
                    {t("a2a.readOnly")}
                  </p>
                ) : externalConversation && conversation?.externalApp ? (
                  <p
                    role="status"
                    className="border-b border-border/60 bg-muted/15 px-4 py-2 text-xs text-muted-foreground sm:px-5"
                  >
                    {t("externalAppReadOnly", {
                      app: conversation.externalApp.name,
                      source: t(
                        conversation.externalApp.via === "widget"
                          ? "externalSourceWidget"
                          : "externalSourceApi",
                      ),
                    })}
                  </p>
                ) : (selected || conversation) && sessionReadOnly ? (
                  <p
                    role="status"
                    className="border-b border-border/60 bg-muted/15 px-4 py-2 text-xs text-muted-foreground sm:px-5"
                  >
                    {t("sessionHistoryReadOnly")}
                  </p>
                ) : null}
                {selected &&
                !sessionReadOnly &&
                controlAgent &&
                selected.agentRevisionVersion &&
                controlAgent.currentRevisionVersion &&
                selected.agentRevisionVersion <
                  controlAgent.currentRevisionVersion ? (
                  <RevisionUpgradeNotice
                    url={`/api/v1/agents/${controlAgent.id}/conversations/${selected.conversationId}/revision`}
                    fromVersion={selected.agentRevisionVersion}
                    targetVersion={controlAgent.currentRevisionVersion}
                    disabled={
                      selectedActive || Boolean(busy) || composerPending
                    }
                    onUpgraded={() => {
                      void refreshSelected();
                      router.refresh();
                    }}
                  />
                ) : null}
                {conversation &&
                channelConversation &&
                !sessionReadOnly &&
                controlAgent &&
                conversation.agentRevisionVersion &&
                controlAgent.currentRevisionVersion &&
                conversation.agentRevisionVersion <
                  controlAgent.currentRevisionVersion ? (
                  <RevisionUpgradeNotice
                    url={`/api/v1/agents/${conversation.agentId}/conversations/${conversation.id}/revision`}
                    fromVersion={conversation.agentRevisionVersion}
                    targetVersion={controlAgent.currentRevisionVersion}
                    disabled={
                      conversationBusy || Boolean(busy) || composerPending
                    }
                    onUpgraded={() => router.refresh()}
                  />
                ) : null}

                {observingConversation &&
                ["reconnecting", "disconnected", "revoked"].includes(
                  conversationConnection,
                ) ? (
                  <div className="mx-auto w-full max-w-3xl px-4 py-2 sm:px-6">
                    <LiveOutputStatus connection={conversationConnection} />
                  </div>
                ) : null}
                {viewingA2A ? (
                  a2a.context ? (
                    <A2AContextView
                      key={`${slug}:${a2a.context.contextId}`}
                      slug={slug}
                      context={a2a.context}
                      agentName={controlAgent?.name}
                      onArtifactsChange={setA2aArtifacts}
                    />
                  ) : (
                    <div className="mx-auto w-full max-w-3xl flex-1 space-y-3 px-4 py-6 sm:px-6">
                      <p
                        role={
                          a2a.selectionStatus === "loading" ? "status" : "alert"
                        }
                        className="text-sm text-muted-foreground"
                      >
                        {t(
                          a2a.selectionStatus === "loading"
                            ? "a2a.loading"
                            : a2a.selectionStatus === "missing"
                              ? "a2a.unavailable"
                              : "a2a.loadFailed",
                        )}
                      </p>
                      {a2a.selectionStatus !== "loading" ? (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={a2a.refreshSelection}
                        >
                          {t("executionRefresh")}
                        </Button>
                      ) : null}
                    </div>
                  )
                ) : conversation &&
                  !sessionReadOnly &&
                  !channelConversation &&
                  controlAgent ? (
                  <AgentConversation
                    key={conversation.id}
                    workspaceSlug={slug}
                    activeConversationId={conversation.id}
                    agentId={controlAgent.id}
                    agentName={controlAgent.name}
                    settingsHref={agentSettingsHref(
                      slug,
                      controlAgent.id,
                      workReturnTo,
                    )}
                    composerNotice={(
                      setEditorText,
                      widgetTarget,
                      renderedActivityIds,
                    ) => (
                      <ConversationExecution
                        key={`${controlAgent.id}:${conversation.id}`}
                        endpoint={`/api/v1/agents/${encodeURIComponent(controlAgent.id)}/conversations/${encodeURIComponent(conversation.id)}/execution`}
                        toolApprovalEndpoint={approvalEndpoint}
                        toolApprovalParts={approvalParts}
                        showStatus={false}
                        showActivities={false}
                        showTodos={false}
                        active={conversationBusy}
                        onSetEditorText={setEditorText}
                        belowEditorElement={widgetTarget}
                        renderedActivityIds={renderedActivityIds}
                        className="mb-3"
                        onChange={() => router.refresh()}
                        onOpenScreen={
                          panels.hasScreen ? panels.openScreen : undefined
                        }
                        onTakeoverRequest={panels.openTakeoverScreen}
                        onTakeoverAnswered={panels.releaseScreenControl}
                      />
                    )}
                    ready={!sessionReadOnly}
                    runtimeKind={conversation.runtimeKind ?? null}
                    agentRevisionVersion={conversation.agentRevisionVersion}
                    currentRevisionVersion={controlAgent.currentRevisionVersion}
                    mcpToolsUpdated={controlAgent.mcpToolsUpdated}
                    modelName={conversation.modelName}
                    modelOverride={composer.modelChoice}
                    modelPicker={(reasoning) => (
                      <ComposerModelSelect
                        providers={providers}
                        defaultSelection={composer.defaultModelSelection}
                        value={composer.modelChoice}
                        onChange={composer.setModelChoice}
                        reasoning={reasoning}
                      />
                    )}
                    initialMessages={agentInitialMessages}
                    initialReasoningEffort={
                      conversation.reasoningEffort ?? "default"
                    }
                    reasoningAvailable={composer.reasoningAvailable}
                    inheritedReasoningEffort={
                      controlAgent.reasoningEffort ?? null
                    }
                    creatingConversation={false}
                    ensureConversation={async () => conversation.id}
                    attachmentUploadUrl={`/api/v1/workspaces/${workspaceId}/attachments`}
                    mcpPromptApiPath={`/api/v1/agents/${controlAgent.id}/prompts`}
                    mcpResourceApiPath={`/api/v1/agents/${controlAgent.id}/composer`}
                    onBusyChange={setConversationBusy}
                    onConversationChanged={() => router.refresh()}
                  />
                ) : (
                  <MessageScroller
                    key={selected?.id ?? conversation?.id ?? "new"}
                    label={t("title")}
                    data-ui="work.transcript"
                    busy={
                      selectedActive ||
                      Boolean(composer.pendingTurn) ||
                      conversationOutputActive
                    }
                    followOutput={followingOutput}
                    onFollowChange={setFollowingOutput}
                    navigation="rail"
                    labels={agentUi.scroller}
                    className={
                      selected || conversation || composer.pendingTurn
                        ? "min-h-0 flex-1"
                        : needsFirstAgent
                          ? "my-auto min-h-0 flex-none"
                          : "mt-auto min-h-0 flex-none"
                    }
                  >
                    {selected || conversation || composer.pendingTurn ? (
                      <>
                        <WorkLiveTranscript
                          stream={stream.store}
                          workSessionId={effectiveWorkSessionId}
                          sessionStatus={selectedStatus}
                          sessionActive={selectedActive}
                          channel={channelOutputShown ? conversationLive : null}
                          pendingStartedAt={composer.pendingTurn?.startedAt}
                          fallbackRuntimeKind={commandRuntimeKind}
                          workspaceSlug={slug}
                          submitterName={selected?.a2aActor?.name ?? undefined}
                          treeActionsEnabled={Boolean(
                            selected &&
                              !composer.pendingTurn &&
                              !sessionReadOnly &&
                              !controlAgent?.acpEngine &&
                              selected.runtimeKind === "pi-sdk",
                          )}
                          treeActionsDisabled={
                            selectedActive ||
                            Boolean(busy) ||
                            composerPending ||
                            !MESSAGEABLE_STATUSES.has(selected?.status ?? "")
                          }
                          treeActionPending={busy === "tree"}
                          onTreeAction={composer.mutateConversationTree}
                          agentName={controlAgent?.name ?? t("agent")}
                          agentId={
                            conversation?.agentId ??
                            selected?.agentId ??
                            controlAgent?.id
                          }
                          conversationId={
                            conversation?.id ?? selected?.conversationId
                          }
                          modelName={
                            conversation?.modelOverride?.model ??
                            conversation?.modelName ??
                            selected?.modelName ??
                            composer.modelChoice?.model ??
                            controlAgent?.model ??
                            null
                          }
                          messages={
                            conversationAccessRevoked
                              ? []
                              : composer.pendingTurn
                                ? [
                                    ...(conversation?.messages ??
                                      selected?.messages ??
                                      []),
                                    composer.pendingTurn.userMessage,
                                  ]
                                : (conversation?.messages ??
                                  selected?.messages ??
                                  [])
                          }
                          sessionStartedAt={selected?.startedAt}
                          sessionCompletedAt={selected?.completedAt}
                          turnErrorCard={errorCard}
                        />
                        {selected?.artifacts.length &&
                        !sessionArtifacts.length ? (
                          <section className="mx-auto w-full max-w-3xl px-4 py-5">
                            <p className="flex items-center gap-2 text-xs font-semibold">
                              <FileOutput className="size-4" />
                              {t("artifacts")}
                            </p>
                            <ul className="mt-2 space-y-1 font-mono text-xs text-muted-foreground">
                              {selected.artifacts.map((artifact) => (
                                <li key={artifact}>{artifact}</li>
                              ))}
                            </ul>
                          </section>
                        ) : null}
                      </>
                    ) : (
                      <div className="flex items-center justify-center px-6 pb-7 pt-10 text-center">
                        <div className="max-w-lg">
                          <span className="mx-auto flex size-12 items-center justify-center rounded-2xl bg-muted text-foreground ring-1 ring-border/50">
                            <Bot className="size-6" />
                          </span>
                          {agent ? (
                            <p className="mt-4 text-sm font-medium text-muted-foreground">
                              {agent.name}
                            </p>
                          ) : null}
                          <h2 className="mt-2 text-2xl font-medium tracking-tight sm:text-3xl">
                            {t("emptyTitle")}
                          </h2>
                          <p className="mx-auto mt-3 max-w-md text-sm leading-6 text-muted-foreground">
                            {agent?.description &&
                            agent.description.trim() !== agent.name.trim()
                              ? agent.description
                              : t(
                                  needsFirstAgent
                                    ? "noAgentsDescription"
                                    : "emptyDescription",
                                )}
                          </p>
                          {needsFirstAgent ? (
                            <Button
                              onClick={() => router.push(newAgentHref)}
                              variant="primary"
                              size="sm"
                              className="mt-6 gap-2 rounded-full px-5"
                            >
                              <Plus className="size-4" />
                              {t("newAgent")}
                            </Button>
                          ) : null}
                          {agent?.mcpToolsUpdated ? (
                            <McpToolsUpdatedNote {...agent.mcpToolsUpdated} />
                          ) : null}
                        </div>
                      </div>
                    )}
                    {errorCard && !hasTranscriptView ? (
                      <div className="mx-auto my-3 w-[calc(100%_-_2rem)] max-w-3xl">
                        {errorCard}
                      </div>
                    ) : null}
                  </MessageScroller>
                )}
                {conversation &&
                channelConversation &&
                !conversationAccessRevoked ? (
                  <ConversationExecution
                    key={`${conversation.agentId}:${conversation.id}`}
                    endpoint={`/api/v1/agents/${encodeURIComponent(conversation.agentId)}/conversations/${encodeURIComponent(conversation.id)}/execution`}
                    toolApprovalEndpoint={approvalEndpoint}
                    toolApprovalParts={approvalParts}
                    showStatus
                    showActivities={false}
                    showTodos={false}
                    onBusyChange={setConversationBusy}
                    renderedActivityIds={renderedHookIds}
                    feedbackContext={{
                      workspaceSlug: slug,
                      conversationId: conversation.id,
                      agentId: conversation.agentId,
                    }}
                    settingsHref={agentSettingsHref(
                      slug,
                      conversation.agentId,
                      workReturnTo,
                      "mcp",
                    )}
                    className={conversationComposerDockClassName}
                    onChange={() => router.refresh()}
                    onOpenScreen={
                      panels.hasScreen ? panels.openScreen : undefined
                    }
                    onTakeoverRequest={panels.openTakeoverScreen}
                    onTakeoverAnswered={panels.releaseScreenControl}
                  />
                ) : null}
                {providers.length > 0 && unappliedDraft && agent ? (
                  <div
                    role="status"
                    className="mx-auto mb-2 flex w-[calc(100%_-_2rem)] max-w-[736px] flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-muted/40 px-4 py-3 text-sm"
                  >
                    <p className="text-muted-foreground">
                      {t("agentDraftUnapplied")}
                    </p>
                    <Button
                      onClick={() =>
                        router.push(
                          agentSettingsHref(slug, agent.id, workReturnTo),
                        )
                      }
                      variant="outline"
                      size="sm"
                      className="rounded-full"
                    >
                      {t("agentDraftReview")}
                    </Button>
                  </div>
                ) : null}
                {!providers.length ? (
                  <ModelProviderNotice
                    slug={slug}
                    className="mx-auto mb-2 w-[calc(100%_-_2rem)] max-w-[736px]"
                  />
                ) : showConfigurationNotice && controlAgent ? (
                  <Alert
                    variant="warning"
                    className="mx-auto mb-2 w-[calc(100%_-_2rem)] max-w-[736px]"
                  >
                    <AlertIcon />
                    <AlertContent>
                      <AlertDescription>{t("configureAgent")}</AlertDescription>
                    </AlertContent>
                    <AlertAction>
                      <Button
                        variant="outline"
                        size="sm"
                        className="rounded-full"
                        onClick={() =>
                          router.push(
                            agentSettingsHref(
                              slug,
                              controlAgent.id,
                              workReturnTo,
                            ),
                          )
                        }
                      >
                        {tAgents("configureAgent")}
                      </Button>
                    </AlertAction>
                  </Alert>
                ) : null}

                {!viewingA2A &&
                  !conversation &&
                  (!sessionReadOnly || selectedActive) && (
                    <div
                      className={`${conversationComposerDockClassName} ${!(selected || composer.pendingTurn) ? "mb-auto before:hidden" : ""} ${showConfigurationNotice || unappliedDraft ? "before:hidden" : ""}`}
                    >
                      <ScrollToBottomButton
                        visible={
                          !followingOutput && Boolean(selected || conversation)
                        }
                        onClick={() => setFollowingOutput(true)}
                        label={t("scrollToBottom")}
                      />
                      <div>
                        <div className="mb-2 max-h-[42dvh] space-y-2 overflow-y-auto overscroll-contain empty:hidden">
                          {selected && !sessionReadOnly ? (
                            <ConversationExecution
                              key={selected.id}
                              endpoint={`/api/v1/workspaces/${encodeURIComponent(slug)}/work-sessions/${encodeURIComponent(selected.id)}/ui`}
                              toolApprovalEndpoint={approvalEndpoint}
                              toolApprovalParts={approvalParts}
                              showStatus={false}
                              showActivities={false}
                              showTodos={false}
                              active={selectedActive}
                              onSetEditorText={composer.setDraft}
                              belowEditorElement={belowEditorElement}
                              renderedActivityIds={renderedHookIds}
                              onChange={() => void refreshSelected()}
                              onOpenScreen={
                                panels.hasScreen ? panels.openScreen : undefined
                              }
                              onTakeoverRequest={panels.openTakeoverScreen}
                              onTakeoverAnswered={panels.releaseScreenControl}
                              onRetry={
                                retryableMessageId
                                  ? () =>
                                      void composer.mutateConversationTree({
                                        kind: "retry",
                                        messageId: retryableMessageId,
                                      })
                                  : undefined
                              }
                              retrying={Boolean(busy)}
                              feedbackContext={{
                                workspaceSlug: slug,
                                workSessionId: selected.id,
                                conversationId:
                                  selected.conversationId || undefined,
                                agentId: selected.agentId,
                              }}
                              className="mb-3"
                            />
                          ) : null}
                          <AgentMessageQueueView
                            queue={messageQueue.queue}
                            onClear={() => void messageQueue.clear()}
                            onSendNow={(id) => void messageQueue.sendNow(id)}
                            onEditToPrompt={(item) => {
                              void messageQueue.remove(item.id);
                              composer.setDraft((current) =>
                                current.trim()
                                  ? `${current}\n${item.text}`
                                  : item.text,
                              );
                              window.requestAnimationFrame(() => {
                                const textarea =
                                  document.querySelector<HTMLTextAreaElement>(
                                    '[data-ui="chat.composer"] textarea',
                                  );
                                if (!textarea) return;
                                textarea.focus();
                                textarea.setSelectionRange(
                                  textarea.value.length,
                                  textarea.value.length,
                                );
                              });
                            }}
                            onRemove={(id) => void messageQueue.remove(id)}
                            disabled={
                              messageQueue.pending ||
                              messageQueue.forbidden ||
                              sessionReadOnly
                            }
                          />
                        </div>
                        <WorkComposer
                          key={composerScope}
                          agentId={controlAgent?.id}
                          sandboxId={controlSandbox?.id}
                          workSessionId={selected?.id}
                          conversationId={selected?.conversationId}
                          commands={commands}
                          draft={composer.draft}
                          onDraftChange={composer.setDraft}
                          attachments={composer.attachments}
                          onAttachmentsChange={composer.setAttachments}
                          references={composer.references}
                          onReferencesChange={composer.setReferences}
                          supportsAttachments={
                            !sessionReadOnly &&
                            (selected
                              ? controlSandbox?.kind
                              : activeSandbox?.kind) === "docker"
                          }
                          onError={composer.setError}
                          onPendingChange={composer.setComposerPending}
                          waitingQuestion={selected?.waitingQuestion}
                          toolbarStart={
                            <ComposerModelSelect
                              providers={providers}
                              defaultSelection={composer.defaultModelSelection}
                              value={composer.modelChoice}
                              onChange={composer.setModelChoice}
                              reasoning={{
                                value: composer.reasoningEffort,
                                inherited:
                                  controlAgent?.reasoningEffort ?? null,
                                disabled:
                                  sessionReadOnly ||
                                  unappliedDraft ||
                                  Boolean(busy) ||
                                  running ||
                                  composerPending,
                                onChange: composer.setReasoningEffort,
                              }}
                            />
                          }
                          disabled={
                            sessionReadOnly ||
                            unappliedDraft ||
                            Boolean(busy) ||
                            messageQueue.forbidden ||
                            (!canSend && !selectedActive && !localCommand) ||
                            composerPending
                          }
                          loading={running && !messageQueue.fallback}
                          onRunningSubmit={
                            selectedActive &&
                            !controlAgent?.acpEngine &&
                            !messageQueue.fallback
                              ? (mode) => void composer.sendQueuedMessage(mode)
                              : undefined
                          }
                          queuePending={messageQueue.pending}
                          onStop={
                            selected && busy !== "cancel"
                              ? () => void composer.postAction("cancel")
                              : undefined
                          }
                          onSubmit={() => void composer.sendMessage()}
                          toolbarEnd={
                            <WorkContextUsage
                              stream={stream.store}
                              workSessionId={effectiveWorkSessionId}
                              messages={activeUsageMessages}
                              maxTokens={sessionContextWindow}
                              modelName={sessionModelName}
                              estimated={sessionContextEstimated}
                              busy={running}
                              compacting={busy === "compact"}
                              onCompact={
                                selected &&
                                !sessionReadOnly &&
                                !running &&
                                !busy &&
                                commands.some((item) => item.name === "compact")
                                  ? () => void composer.compactContext()
                                  : undefined
                              }
                            />
                          }
                        />
                        <div
                          ref={setBelowEditorElement}
                          className="space-y-3 empty:hidden"
                        />
                        {!selected && agent?.ready && !sandboxOptions.length ? (
                          <p className="px-3 pt-3 text-center text-[11px] text-muted-foreground">
                            {t("attachSandbox")}
                          </p>
                        ) : null}
                      </div>
                    </div>
                  )}
              </section>
            </AnimatedSidebarInset>
            <WorkspacePanels
              panels={panels}
              hidden={false}
              workspace={{
                slug,
                sessionKey: viewingA2A
                  ? `a2a:${a2a.context?.contextId ?? requestedA2ATaskId ?? ""}`
                  : (conversation?.id ?? selected?.id ?? "new"),
                hasSandbox: hasWorkspacePanel,
                sandbox: screenSandbox,
                pending: Boolean(workspacePending),
                readOnly: sessionReadOnly || controlSandbox?.readOnly === true,
                initialPath: activeWorkingDirectory,
                rpcApiBase: workspaceRpcApiBase,
                terminalApiBase: workspaceTerminalApiBase,
                unavailableLabel: workspaceUnavailableLabel,
              }}
            />
          </div>
        </ChatApp>
      </ArtifactInspectorContext.Provider>
    </SubagentConversationScope.Provider>
  );
}
