"use client";

import { apiRequest } from "@/lib/client/api";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/motion/button/base";
import {
  MessageBubble,
  MessageBubbleContent,
  MessageFooter,
  MessageGroup,
} from "@/components/agents/message";
import { MessageScroller } from "@/components/agents/message-scroller";
import { useAgentUiLabels } from "@/components/dashboard/agent-ui-labels";
import { ConversationFilePreview } from "@/components/dashboard/ConversationComposer";
import { ConversationContentBlocks } from "@/components/dashboard/ConversationContentBlocks";
import {
  ConversationMessageShell,
  conversationUserBubbleClassName,
} from "@/components/dashboard/ConversationMessage";
import { ScrollToBottomButton } from "@/components/dashboard/ConversationUxPrimitives";
import { CopyButton } from "@/components/dashboard/CopyButton";
import {
  A2ATaskTree,
  type TaskTreeNode,
} from "@/components/observability/A2ATaskDetail";
import { StatusBadge } from "@/components/observability/LogPrimitives";
import type { ConsoleTaskTree } from "@/lib/a2a/console-tasks";
import { agentTurnTimeline } from "@/lib/agents/turn-timeline";
import {
  a2aDeliverableParts,
  a2aWireContentParts,
  extractA2AReplyText,
  type A2AWirePart,
} from "@/lib/conversation/a2a-parts";
import { formatContentDuration } from "@/lib/conversation/content-blocks";
import {
  liveTurnParts,
  projectContent,
} from "@/lib/conversation/content-projection";
import type { SessionArtifactItem } from "./ArtifactInspectorContext";
import { LiveOutputStatus } from "./LiveOutputView";
import { WorkTurnTrace } from "./WorkTurnTrace";
import { useLiveTaskOutput } from "./useLiveTaskOutput";
import {
  CenterMorphModal,
  CenterMorphModalContent,
} from "@/components/motion/center-morph-modal";
import { DialogHeader, DialogBody } from "@/components/dashboard/dialog";
import { ConversationExecution } from "./ConversationExecution";
import { TaskHandoff, TaskLocation } from "./TaskHandoff";

export type A2AContextSummary = {
  contextId: string;
  peer: { kind: "agent" | "remote" | "client"; name: string };
  title: string;
  state: string;
  updatedAt: string;
  tasks: Array<{
    taskId: string;
    rootTaskId: string;
    rootAgentId: string;
    createdAt: string;
  }>;
};

export type A2AContextPage = {
  items: A2AContextSummary[];
  nextCursor: string | null;
};

type ContextList = A2AContextPage & {
  loading: boolean;
  failed: boolean;
  expanded: boolean;
};

type ContextSelection = {
  key: string;
  context: A2AContextSummary | null;
  status: "ready" | "missing" | "failed";
};

const stageKeys = {
  queued: "executionQueued",
  preparing: "executionPreparing",
  "waiting-model": "executionWaitingModel",
  generating: "executionGenerating",
  "tool-running": "executionToolRunning",
} as const;

const messageActionClassName =
  "size-7 rounded-lg border-0 bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-3.5";

/** Resource identities, not translated labels or refreshed server props, own requests. */
export function useA2AContexts(
  slug: string,
  agentIds: string[],
  selectedAgentId?: string,
  selectedTaskId?: string,
) {
  const agentKey = JSON.stringify([...new Set(agentIds)].sort());
  const [lists, setLists] = useState<Record<string, ContextList>>({});
  const [selection, setSelection] = useState<ContextSelection | null>(null);
  const [selectionRefresh, setSelectionRefresh] = useState(0);
  const requests = useRef(new Map<string, AbortController>());
  const selectionKey = selectedTaskId
    ? `${slug}:${selectedAgentId ?? ""}:${selectedTaskId}`
    : "";
  const load = useCallback(
    async (agentId: string, cursor?: string) => {
      const key = `${slug}:${agentId}`;
      if (requests.current.has(key)) return;
      const controller = new AbortController();
      requests.current.set(key, controller);
      setLists((current) => ({
        ...current,
        [key]: {
          ...(current[key] ?? {
            items: [],
            nextCursor: null,
            failed: false,
            expanded: false,
          }),
          loading: true,
        },
      }));
      const timeout = window.setTimeout(() => controller.abort(), 15_000);
      try {
        const query = new URLSearchParams(cursor ? { cursor } : {});
        const response = await apiRequest(
          `${a2aConsoleBase(slug, agentId)}/contexts?${query}`,
          {
            credentials: "same-origin",
            cache: "no-store",
            signal: controller.signal,
          },
        );
        if (controller.signal.aborted) return;
        if ([401, 403, 404].includes(response.status)) {
          setLists((current) => ({
            ...current,
            [key]: {
              items: [],
              nextCursor: null,
              loading: false,
              failed: true,
              expanded: false,
            },
          }));
          return;
        }
        if (!response.ok) throw new Error("Contexts unavailable");
        const page = response.data as A2AContextPage;
        if (controller.signal.aborted) return;
        if (!Array.isArray(page.items)) throw new Error("Invalid contexts");
        setLists((current) => {
          const previous = current[key];
          const keepOlder = Boolean(cursor || previous?.expanded);
          const items = new Map(
            (keepOlder ? (previous?.items ?? []) : []).map((item) => [
              item.contextId,
              item,
            ]),
          );
          for (const item of page.items) items.set(item.contextId, item);
          return {
            ...current,
            [key]: {
              items: [...items.values()].sort((a, b) =>
                b.updatedAt.localeCompare(a.updatedAt),
              ),
              nextCursor:
                !cursor && previous?.expanded
                  ? previous.nextCursor
                  : page.nextCursor,
              expanded: Boolean(cursor || previous?.expanded),
              failed: false,
              loading: false,
            },
          };
        });
      } catch {
        if (requests.current.get(key) === controller) {
          setLists((current) => ({
            ...current,
            [key]: {
              ...(current[key] ?? {
                items: [],
                nextCursor: null,
                expanded: false,
              }),
              loading: false,
              failed: true,
            },
          }));
        }
      } finally {
        clearTimeout(timeout);
        if (requests.current.get(key) === controller)
          requests.current.delete(key);
      }
    },
    [slug],
  );

  useEffect(() => {
    const ids = JSON.parse(agentKey) as string[];
    const refresh = () => {
      if (!document.hidden) for (const id of ids) void load(id);
    };
    refresh();
    const timer = window.setInterval(refresh, 15_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [agentKey, load]);

  useEffect(() => {
    const pending = requests.current;
    return () => {
      for (const controller of pending.values()) controller.abort();
      pending.clear();
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: The retry action must reload the selected context even when its identity is unchanged.
  useEffect(() => {
    if (!selectedTaskId || !selectedAgentId) return;
    let stopped = false;
    let flight: AbortController | undefined;
    const loadSelection = async () => {
      if (stopped || flight || document.hidden) return;
      const controller = new AbortController();
      flight = controller;
      const timeout = window.setTimeout(() => controller.abort(), 15_000);
      try {
        const query = new URLSearchParams({ taskId: selectedTaskId });
        const response = await apiRequest(
          `${a2aConsoleBase(slug, selectedAgentId)}/contexts?${query}`,
          {
            credentials: "same-origin",
            cache: "no-store",
            signal: controller.signal,
          },
        );
        if (stopped) return;
        if ([401, 403, 404].includes(response.status)) {
          setSelection({ key: selectionKey, context: null, status: "missing" });
          return;
        }
        if (!response.ok) throw new Error("Context unavailable");
        const page = response.data as A2AContextPage;
        if (!Array.isArray(page.items)) throw new Error("Invalid contexts");
        if (!stopped)
          setSelection({
            key: selectionKey,
            context: page.items[0] ?? null,
            status: page.items.length ? "ready" : "missing",
          });
      } catch {
        if (!stopped)
          setSelection((current) => ({
            key: selectionKey,
            context: current?.key === selectionKey ? current.context : null,
            status: "failed",
          }));
      } finally {
        clearTimeout(timeout);
        if (flight === controller) flight = undefined;
      }
    };
    void loadSelection();
    const timer = window.setInterval(() => void loadSelection(), 15_000);
    const visibility = () => {
      if (document.hidden) flight?.abort();
      else void loadSelection();
    };
    document.addEventListener("visibilitychange", visibility);
    return () => {
      stopped = true;
      clearInterval(timer);
      flight?.abort();
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [slug, selectedAgentId, selectedTaskId, selectionKey, selectionRefresh]);

  const selected = selection?.key === selectionKey ? selection : null;
  const pages = Object.fromEntries(
    agentIds.map((id) => [id, lists[`${slug}:${id}`]]),
  );
  const listedContext = pages[selectedAgentId ?? ""]?.items.find(
    (item) => item.contextId === selected?.context?.contextId,
  );
  const context =
    selected?.context &&
    listedContext &&
    listedContext.updatedAt > selected.context.updatedAt
      ? listedContext
      : (selected?.context ?? null);
  return {
    pages,
    context,
    selectionStatus: !selectedAgentId
      ? "missing"
      : (selected?.status ?? "loading"),
    loadMore: (agentId: string) => {
      const cursor = lists[`${slug}:${agentId}`]?.nextCursor;
      if (cursor) void load(agentId, cursor);
    },
    /** Drops deleted contexts from a loaded list, then reloads it from the server. */
    removeContexts: (agentId: string, contextIds: string[]) => {
      const key = `${slug}:${agentId}`;
      if (!lists[key]) return;
      // A request started before the deletion could list the deleted contexts again.
      requests.current.get(key)?.abort();
      requests.current.delete(key);
      const removed = new Set(contextIds);
      setLists((current) => {
        const list = current[key];
        return list
          ? {
              ...current,
              [key]: {
                ...list,
                items: list.items.filter(
                  (item) => !removed.has(item.contextId),
                ),
              },
            }
          : current;
      });
      void load(agentId);
    },
    refreshSelection: () => setSelectionRefresh((value) => value + 1),
  };
}

export function a2aConsoleBase(slug: string, agentId: string) {
  return `/api/v1/workspaces/${encodeURIComponent(slug)}/agents/${encodeURIComponent(agentId)}/a2a/console`;
}

export function a2aStateKey(state: string) {
  const key = state
    .replace(/^TASK_STATE_/, "")
    .toLowerCase()
    .replaceAll("_", "-");
  return key === "unspecified" ? "unknown" : key;
}

function terminal(state: string) {
  return [
    "TASK_STATE_COMPLETED",
    "TASK_STATE_FAILED",
    "TASK_STATE_CANCELED",
    "TASK_STATE_REJECTED",
  ].includes(state);
}

type ResultTask = {
  id: string;
  status?: {
    state?: string;
    message?: { messageId?: string; parts?: A2AWirePart[] };
  };
  history?: Array<{ messageId: string; role: string; parts?: A2AWirePart[] }>;
  artifacts?: Array<{
    artifactId: string;
    name?: string;
    parts?: A2AWirePart[];
  }>;
  metadata?: {
    toolplaneFileDelivery?: { state: "pending" | "failed" | "ready" };
  };
};

function dedupeParagraphs(segments: readonly string[]): string {
  const result: string[] = [];
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const normalized = trimmed.replace(/\s+/g, " ");
    if (result.some((existing) => existing.replace(/\s+/g, " ") === normalized))
      continue;
    result.push(trimmed);
  }
  return result.join("\n\n");
}

function A2AContextTask({
  slug,
  task,
  peerName,
  fallbackAgentName,
  index,
  latest,
  initialState,
  onState,
  onUnavailable,
  onTaskArtifacts,
}: {
  slug: string;
  task: Pick<
    A2AContextSummary["tasks"][number],
    "taskId" | "rootTaskId" | "rootAgentId"
  >;
  peerName: string;
  fallbackAgentName?: string;
  index: number;
  latest: boolean;
  initialState: string;
  onState?: (state: string) => void;
  onUnavailable: () => void;
  onTaskArtifacts?: (key: string, items: SessionArtifactItem[]) => void;
}) {
  const t = useTranslations("console.work.a2a");
  const a2a = useTranslations("console.agents.a2a");
  const work = useTranslations("console.work");
  const agentsT = useTranslations("console.agents");
  const common = useTranslations("common");
  const base = a2aConsoleBase(slug, task.rootAgentId);
  const { rootTaskId, taskId } = task;
  const taskScopeKey = `${rootTaskId}:${taskId}`;
  const [selectedNodeState, setSelectedNodeState] = useState({
    scope: taskScopeKey,
    nodeId: taskId,
  });
  const activeTaskId =
    selectedNodeState.scope === taskScopeKey
      ? selectedNodeState.nodeId
      : taskId;
  const [tree, setTree] = useState<ConsoleTaskTree | null>(null);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [watchOutput, setWatchOutput] = useState(
    latest && !terminal(initialState),
  );
  if (latest && !terminal(initialState) && !watchOutput) setWatchOutput(true);
  const notifyState = useEffectEvent((state: string) => onState?.(state));
  const unavailable = useEffectEvent(onUnavailable);
  const reportArtifacts = useEffectEvent(
    (key: string, items: SessionArtifactItem[]) =>
      onTaskArtifacts?.(key, items),
  );
  const live = useLiveTaskOutput({
    url:
      latest && watchOutput
        ? `${base}/tasks/events?${new URLSearchParams({ rootTaskId, selectedTaskId: activeTaskId })}`
        : null,
    onSettled: (settledId) => {
      if (settledId === activeTaskId) setRefresh((value) => value + 1);
    },
    onRevoked: () => {
      setTree(null);
      unavailable();
    },
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: Settlement bumps refresh to reload the final task snapshot.
  useEffect(() => {
    let stopped = false;
    let flight: AbortController | undefined;
    let timer: number | undefined;
    let failures = 0;
    let done = false;
    const load = async () => {
      if (stopped || flight || document.hidden) return;
      const controller = new AbortController();
      flight = controller;
      let timedOut = false;
      const timeout = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 15_000);
      try {
        const query = new URLSearchParams({
          rootTaskId,
          selectedTaskId: activeTaskId,
          historyLength: "32",
        });
        const response = await apiRequest(`${base}/tasks?${query}`, {
          credentials: "same-origin",
          cache: "no-store",
          signal: controller.signal,
        });
        if (stopped || controller.signal.aborted) return;
        if ([401, 403, 404].includes(response.status)) {
          done = true;
          setTree(null);
          unavailable();
          return;
        }
        if (!response.ok) throw new Error("Task unavailable");
        const value = response.data as ConsoleTaskTree;
        if (stopped || controller.signal.aborted) return;
        if (
          value.rootTaskId !== rootTaskId ||
          value.selectedTask?.id !== activeTaskId ||
          !Array.isArray(value.nodes)
        )
          throw new Error("Invalid task tree");
        setTree(value);
        setFailed(false);
        failures = 0;
        const rootSelected = value.nodes.find((node) => node.id === taskId);
        if (latest && rootSelected) notifyState(rootSelected.state);
        done = value.nodes.every(
          (node) =>
            node.remoteOutcome !== "unknown" &&
            terminal(node.remoteState ?? node.state),
        );
      } catch {
        if (!stopped && (!controller.signal.aborted || timedOut)) {
          failures++;
          setFailed(true);
        }
      } finally {
        clearTimeout(timeout);
        if (flight === controller) flight = undefined;
        if (!stopped && latest && !done && failures < 3 && !document.hidden)
          timer = window.setTimeout(
            () => void load(),
            Math.min(30_000, 5_000 * 2 ** failures),
          );
      }
    };
    const visibility = () => {
      clearTimeout(timer);
      timer = undefined;
      if (document.hidden) flight?.abort();
      else if (!done) {
        failures = 0;
        void load();
      }
    };
    document.addEventListener("visibilitychange", visibility);
    void load();
    return () => {
      stopped = true;
      clearTimeout(timer);
      flight?.abort();
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [base, rootTaskId, taskId, activeTaskId, latest, refresh]);

  const selected =
    tree?.selectedTask.id === activeTaskId
      ? (tree.selectedTask as ResultTask)
      : undefined;
  const output =
    live.output?.taskId === activeTaskId
      ? live.output
      : selected
        ? (tree?.selectedOutput ?? null)
        : null;

  const activeNode = tree?.nodes.find((node) => node.id === activeTaskId);
  const parentNode = activeNode?.parentTaskId
    ? tree?.nodes.find((node) => node.id === activeNode.parentTaskId)
    : undefined;
  const callerName = parentNode?.name ?? peerName;
  const agentName = activeNode?.name ?? fallbackAgentName ?? work("agent");

  const nodes: TaskTreeNode[] = (tree?.nodes ?? []).map((node) => ({
    taskId: node.id,
    parentTaskId: node.parentTaskId,
    state:
      node.remoteOutcome === "unknown"
        ? "unknown"
        : a2aStateKey(node.remoteState ?? node.state),
    from: {
      kind: node.parentTaskId ? "agent" : "user",
      id: node.parentTaskId,
      name:
        tree?.nodes.find((parent) => parent.id === node.parentTaskId)?.name ??
        (peerName || a2a("historyUser")),
    },
    to: { kind: "agent", id: node.agentId, name: node.name },
  }));

  const userMessages = (selected?.history ?? []).filter(
    (message) => message.role === "ROLE_USER",
  );
  const agentMessages = [
    ...(selected?.history ?? []).filter(
      (message) => message.role !== "ROLE_USER",
    ),
    ...(selected?.status?.message?.parts?.length &&
    !selected.history?.some(
      (message) => message.messageId === selected.status?.message?.messageId,
    )
      ? [
          {
            messageId:
              selected.status.message.messageId ?? `${selected.id}:status`,
            role: "ROLE_AGENT",
            parts: selected.status.message.parts,
          },
        ]
      : []),
  ];

  const persistedAgentText = dedupeParagraphs([
    ...agentMessages.flatMap((message) =>
      (message.parts ?? []).flatMap((part) =>
        typeof part.text === "string" ? [part.text] : [],
      ),
    ),
    extractA2AReplyText(selected?.artifacts ?? []),
  ]);

  const active = Boolean(
    (output?.active && !output?.done) ||
      (selected?.status?.state && !terminal(selected.status.state)),
  );
  const replyText =
    output?.active && output.text
      ? output.text
      : persistedAgentText || output?.text || "";

  const assistantMessageId = `a2a-turn-${activeTaskId}`;
  const deliverableParts = useMemo(
    () =>
      a2aDeliverableParts(selected?.artifacts ?? [], {
        taskId: activeTaskId,
        producer: agentName,
      }),
    [selected?.artifacts, activeTaskId, agentName],
  );
  const assistantParts = useMemo(
    () => [
      ...liveTurnParts({
        text: replyText,
        activities: output?.activities ?? [],
        todos: output?.todos,
        startedAt: output?.startedAt,
        runtimeKind: output?.runtimeKind,
        modelName: output?.modelName,
      }),
      ...deliverableParts,
    ],
    [
      replyText,
      output?.activities,
      output?.todos,
      output?.startedAt,
      output?.runtimeKind,
      output?.modelName,
      deliverableParts,
    ],
  );

  const taskArtifacts = useMemo<SessionArtifactItem[]>(() => {
    const blocks = projectContent(assistantMessageId, assistantParts, {
      streaming: false,
    });
    return blocks.flatMap((block) =>
      block.kind === "file"
        ? [
            {
              id: block.id,
              name: block.filename ?? agentsT("attachment"),
              ...(block.url ? { url: block.url } : {}),
              ...(block.textContent !== undefined
                ? { textContent: block.textContent }
                : {}),
              mimeType: block.mediaType,
              size: block.size,
              producer: block.producer ?? agentName,
            },
          ]
        : [],
    );
  }, [assistantMessageId, assistantParts, agentsT, agentName]);

  useEffect(() => {
    reportArtifacts(taskScopeKey, taskArtifacts);
    return () => reportArtifacts(taskScopeKey, []);
  }, [taskScopeKey, taskArtifacts]);

  const stateKey = selected?.status?.state
    ? a2aStateKey(selected.status.state)
    : a2aStateKey(initialState);
  const timeline = output?.done ? agentTurnTimeline(output, replyText) : null;
  const stageLabel = output?.executionStage
    ? work(stageKeys[output.executionStage])
    : work("thinking");
  const hasAssistantContent =
    Boolean(replyText.trim()) ||
    Boolean(output?.activities.length) ||
    Boolean(output?.todos?.length) ||
    deliverableParts.length > 0 ||
    active;

  const replyMetadata = (
    <div className="flex min-w-0 flex-wrap items-center gap-2 text-[11px] font-normal text-muted-foreground/80">
      {output?.modelName ? (
        <span
          data-ui="assistant-reply-model"
          title={output.modelName}
          className="truncate"
        >
          {output.modelName}
        </span>
      ) : null}
      {timeline ? (
        <WorkTurnTrace
          messageId={activeTaskId}
          timing={timeline}
          durationMs={timeline.completedAt - timeline.startedAt}
          parts={output?.activities ?? []}
          modelName={output?.modelName}
          status={
            stateKey === "failed" || stateKey === "rejected"
              ? "failed"
              : stateKey === "canceled"
                ? "cancelled"
                : "completed"
          }
        >
          <span data-ui="task-output-duration">
            {formatContentDuration(timeline.completedAt - timeline.startedAt)}
          </span>
        </WorkTurnTrace>
      ) : null}
      {stateKey !== "completed" ? <StatusBadge status={stateKey} /> : null}
    </div>
  );

  return (
    <section
      className="min-w-0 space-y-6"
      aria-label={t("task", { number: index + 1 })}
    >
      {tree && nodes.length ? (
        <section
          className="min-w-0 space-y-3 overflow-x-auto"
          aria-label={a2a("taskTree")}
        >
          <A2ATaskTree
            nodes={nodes}
            selectedId={activeTaskId}
            onSelect={(nextId) =>
              setSelectedNodeState({ scope: taskScopeKey, nodeId: nextId })
            }
            renderMetadata={(id) => {
              const node = tree.nodes.find((item) => item.id === id);
              return node ? <TaskLocation slug={slug} node={node} /> : null;
            }}
          />
          {selected && activeNode?.canHandoff ? (
            <TaskHandoff
              key={activeTaskId}
              slug={slug}
              base={base}
              rootTaskId={rootTaskId}
              taskId={activeTaskId}
            />
          ) : null}
          {selected &&
          activeNode?.canRespond &&
          activeNode.pendingUiRequests ? (
            <ConversationExecution
              key={activeTaskId}
              endpoint={`${base}/ui?${new URLSearchParams({ rootTaskId, taskId: activeTaskId })}`}
              showStatus={false}
              showActivities={false}
              showTodos={false}
              active
            />
          ) : null}
        </section>
      ) : null}

      {latest &&
      watchOutput &&
      ["reconnecting", "disconnected", "revoked"].includes(live.connection) ? (
        <LiveOutputStatus connection={live.connection} />
      ) : null}

      {failed ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-muted/20 px-3.5 py-2.5 text-sm text-muted-foreground">
          <span role="alert">{a2a("monitoringFailed")}</span>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setRefresh((value) => value + 1)}
          >
            {work("executionRefresh")}
          </Button>
        </div>
      ) : null}

      {!tree && !failed ? (
        <p role="status" className="text-sm text-muted-foreground">
          {t("loading")}
        </p>
      ) : null}

      {tree?.restricted ? (
        <p role="status" className="text-xs text-muted-foreground">
          {a2a("restrictedTasks")}
        </p>
      ) : null}
      {selected?.metadata?.toolplaneFileDelivery?.state === "pending" ? (
        <p role="status" className="text-xs text-muted-foreground">
          {a2a("filesReceiving")}
        </p>
      ) : null}
      {selected?.metadata?.toolplaneFileDelivery?.state === "failed" ? (
        <p role="status" className="text-xs text-muted-foreground">
          {a2a("fileDeliveryFailed")}
        </p>
      ) : null}

      {userMessages.map((message) => {
        const wireParts = a2aWireContentParts(message.parts ?? [], {
          taskId: activeTaskId,
        });
        const userText = wireParts
          .flatMap((part) =>
            part.type === "text" && typeof part.text === "string"
              ? [part.text]
              : [],
          )
          .join("\n\n");
        return (
          <ConversationMessageShell
            key={`${activeTaskId}:${message.messageId}`}
            from="user"
            name={agentName}
            data-message-id={message.messageId}
          >
            {callerName ? (
              <div
                data-ui="work-message-submitter"
                className="mb-1 text-xs text-muted-foreground"
              >
                {callerName}
              </div>
            ) : null}
            <MessageBubble
              variant="soft"
              className={conversationUserBubbleClassName}
            >
              <MessageBubbleContent>
                {wireParts.map((part, partIndex) => {
                  const partKey = `${message.messageId}:${partIndex}`;
                  if (part.type === "text" && typeof part.text === "string") {
                    return (
                      <span key={partKey} className="whitespace-pre-wrap">
                        {part.text}
                      </span>
                    );
                  }
                  if (part.type === "file" && typeof part.url === "string") {
                    return (
                      <ConversationFilePreview
                        key={partKey}
                        display="inline"
                        url={part.url}
                        name={
                          typeof part.filename === "string"
                            ? part.filename
                            : agentsT("attachment")
                        }
                        mimeType={
                          typeof part.mediaType === "string"
                            ? part.mediaType
                            : undefined
                        }
                      />
                    );
                  }
                  return null;
                })}
              </MessageBubbleContent>
            </MessageBubble>
            {userText ? (
              <MessageFooter className="gap-0.5 opacity-0 pointer-events-none transition-opacity group-hover/message:opacity-100 group-hover/message:pointer-events-auto group-focus-within/message:opacity-100 group-focus-within/message:pointer-events-auto [@media(hover:none)]:opacity-100 [@media(hover:none)]:pointer-events-auto motion-reduce:transition-none">
                <CopyButton
                  text={userText}
                  label={common("copy")}
                  iconOnly
                  className={messageActionClassName}
                />
              </MessageFooter>
            ) : null}
          </ConversationMessageShell>
        );
      })}

      {hasAssistantContent ? (
        <ConversationMessageShell
          from="assistant"
          name={agentName}
          showIdentity
          metadata={replyMetadata}
          data-message-id={assistantMessageId}
          aria-busy={active || undefined}
        >
          <div data-ui="work-process" className="w-full">
            <ConversationContentBlocks
              messageId={assistantMessageId}
              parts={assistantParts}
              streaming={active}
              activeLabel={stageLabel}
            />
          </div>
          {!active && replyText.trim() ? (
            <MessageFooter className="gap-0.5">
              <CopyButton
                text={replyText.trim()}
                label={common("copy")}
                iconOnly
                className={messageActionClassName}
              />
            </MessageFooter>
          ) : null}
        </ConversationMessageShell>
      ) : null}
    </section>
  );
}

export function WorkCollaboration({
  slug,
  agentId,
  entryKind,
  sourceId,
}: {
  slug: string;
  agentId: string;
  entryKind: "work" | "chat";
  sourceId: string;
}) {
  const t = useTranslations("console.work.a2a");
  const common = useTranslations("common");
  const [open, setOpen] = useState(false);
  const [entry, setEntry] = useState<{ taskId: string; state: string } | null>(
    null,
  );
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void apiRequest<{ taskId: string; state: string }>(
      `${a2aConsoleBase(slug, agentId)}/tasks?${new URLSearchParams({ entryKind, sourceId })}`,
      {
        cache: "no-store",
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(15_000),
        ]),
      },
    ).then((result) => {
      if (controller.signal.aborted) return;
      if (result.ok) setEntry(result.data);
      else setFailed(true);
    });
    return () => controller.abort();
  }, [open, slug, agentId, entryKind, sourceId]);
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        onClick={() => {
          setEntry(null);
          setFailed(false);
          setOpen(true);
        }}
      >
        {t("collaboration")}
      </Button>
      <CenterMorphModal open={open} onOpenChange={setOpen}>
        <CenterMorphModalContent
          ariaLabel={t("collaboration")}
          closeButtonLabel={common("cancel")}
          className="flex max-h-full max-w-3xl flex-col overflow-hidden"
        >
          <DialogHeader title={t("collaboration")} />
          <DialogBody>
            {failed ? (
              <p role="alert">{t("unavailable")}</p>
            ) : open && entry ? (
              <A2AContextTask
                slug={slug}
                task={{
                  taskId: entry.taskId,
                  rootTaskId: entry.taskId,
                  rootAgentId: agentId,
                }}
                peerName={t("initiator")}
                index={0}
                latest
                initialState={entry.state}
                onUnavailable={() => setFailed(true)}
              />
            ) : (
              <p role="status">{t("loading")}</p>
            )}
          </DialogBody>
        </CenterMorphModalContent>
      </CenterMorphModal>
    </>
  );
}

/** A2A ledger contexts stay separate from chat Conversations and never get a composer. */
export function A2AContextView({
  slug,
  context,
  agentName,
  onArtifactsChange,
}: {
  slug: string;
  context: A2AContextSummary;
  agentName?: string;
  onArtifactsChange?: (artifacts: SessionArtifactItem[]) => void;
}) {
  const t = useTranslations("console.work.a2a");
  const work = useTranslations("console.work");
  const agentUi = useAgentUiLabels();
  const [unavailable, setUnavailable] = useState(false);
  const [followingOutput, setFollowingOutput] = useState(true);
  const [artifactsByTask, setArtifactsByTask] = useState<
    Record<string, SessionArtifactItem[]>
  >({});
  const latestTaskId = context.tasks.at(-1)?.taskId;
  const [observedState, setObservedState] = useState({
    taskId: latestTaskId,
    sourceUpdatedAt: context.updatedAt,
    state: context.state,
  });
  const state =
    observedState.taskId === latestTaskId &&
    observedState.sourceUpdatedAt === context.updatedAt
      ? observedState.state
      : context.state;

  const updateTaskArtifacts = useCallback(
    (key: string, items: SessionArtifactItem[]) => {
      setArtifactsByTask((current) => {
        const previous = current[key] ?? [];
        if (
          previous.length === items.length &&
          previous.every(
            (item, idx) =>
              item.id === items[idx]?.id &&
              item.name === items[idx]?.name &&
              item.url === items[idx]?.url &&
              item.textContent === items[idx]?.textContent,
          )
        ) {
          return current;
        }
        return { ...current, [key]: items };
      });
    },
    [],
  );

  const orderedArtifacts = useMemo(
    () =>
      context.tasks.flatMap(
        (task) => artifactsByTask[`${task.rootTaskId}:${task.taskId}`] ?? [],
      ),
    [context.tasks, artifactsByTask],
  );

  const notifyArtifacts = useEffectEvent((items: SessionArtifactItem[]) =>
    onArtifactsChange?.(items),
  );
  useEffect(() => {
    notifyArtifacts(orderedArtifacts);
    return () => notifyArtifacts([]);
  }, [orderedArtifacts]);

  return (
    <section
      className="relative flex min-h-0 min-w-0 flex-1 flex-col"
      aria-label={t("title")}
    >
      {unavailable ? (
        <p
          role="alert"
          className="mx-auto w-full max-w-3xl px-4 py-6 text-sm text-muted-foreground sm:px-6"
        >
          {t("unavailable")}
        </p>
      ) : (
        <>
          <MessageScroller
            label={t("title")}
            data-ui="work.transcript"
            busy={!terminal(state)}
            followOutput={followingOutput}
            onFollowChange={setFollowingOutput}
            navigation="rail"
            labels={agentUi.scroller}
            className="min-h-0 flex-1"
          >
            <MessageGroup
              spacing="default"
              className="mx-auto w-full max-w-3xl gap-6 px-4 py-8 sm:px-6"
            >
              {context.tasks.map((task, index) => (
                <A2AContextTask
                  key={`${task.rootTaskId}:${task.taskId}`}
                  slug={slug}
                  task={task}
                  peerName={context.peer.name}
                  fallbackAgentName={agentName}
                  index={index}
                  latest={task.taskId === latestTaskId}
                  initialState={context.state}
                  onState={(next) =>
                    setObservedState({
                      taskId: latestTaskId,
                      sourceUpdatedAt: context.updatedAt,
                      state: next,
                    })
                  }
                  onUnavailable={() => setUnavailable(true)}
                  onTaskArtifacts={updateTaskArtifacts}
                />
              ))}
            </MessageGroup>
          </MessageScroller>
          <div className="pointer-events-none relative mx-auto w-full max-w-3xl shrink-0 px-4">
            <div className="pointer-events-auto">
              <ScrollToBottomButton
                visible={!followingOutput && context.tasks.length > 0}
                onClick={() => setFollowingOutput(true)}
                label={work("scrollToBottom")}
              />
            </div>
          </div>
        </>
      )}
    </section>
  );
}
