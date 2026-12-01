"use client";
import { Button } from "@/components/motion/button/base";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { ConversationExecution } from "../work/ConversationExecution";
import { MessageScroller } from "@/components/agents/message-scroller";
import { useLiveTaskOutput } from "../work/useLiveTaskOutput";
import { LiveOutputStatus, LiveOutputView } from "../work/LiveOutputView";
import type { A2AWirePart } from "@/lib/conversation/a2a-parts";
import { A2AArtifactParts } from "./A2AArtifactParts";

import type { ConsoleTaskTree } from "@/lib/a2a/console-tasks";
import { apiRequest } from "@/lib/client/api";
import {
  A2ATaskConversation,
  A2ATaskTree,
  type TaskTreeNode,
} from "@/components/observability/A2ATaskDetail";
import { Timeline } from "@/components/observability/Timeline";
import type { JsonValue } from "@/lib/observability/views/types";

type ResultTask = {
  id: string;
  metadata?: {
    toolplaneFileDelivery?: {
      state: "pending" | "failed" | "ready";
      remoteState?: number;
    };
  };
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
};
const terminal = (state: string) =>
  [
    "TASK_STATE_COMPLETED",
    "TASK_STATE_FAILED",
    "TASK_STATE_CANCELED",
    "TASK_STATE_REJECTED",
  ].includes(state);

/** Read-only task monitoring never resubmits work, even after a network failure. */
export function AgentA2ATaskMonitor({
  base,
  rootTaskId,
  onRootState,
  onUnavailable,
  showHistory = false,
}: {
  base: string;
  rootTaskId: string;
  onRootState: (state: string) => void;
  onUnavailable?: () => void;
  showHistory?: boolean;
}) {
  const t = useTranslations("console.agents.a2a");
  const liveT = useTranslations("console.liveOutput");
  const [tree, setTree] = useState<ConsoleTaskTree | null>(null);
  const [transitions, setTransitions] = useState<ConsoleTaskTree["nodes"]>([]);
  const [selectedId, setSelectedId] = useState(rootTaskId);
  const [automatic, setAutomatic] = useState(true);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [accessRevoked, setAccessRevoked] = useState(false);
  const [scope, setScope] = useState(`${base}:${rootTaskId}`);
  if (scope !== `${base}:${rootTaskId}`) {
    setScope(`${base}:${rootTaskId}`);
    setTree(null);
    setTransitions([]);
    setSelectedId(rootTaskId);
    setAccessRevoked(false);
    setFailed(false);
  }
  const [retryingFiles, setRetryingFiles] = useState(false);
  const [fileRetryFailed, setFileRetryFailed] = useState(false);
  const live = useLiveTaskOutput({
    url: accessRevoked
      ? null
      : `${base}/tasks/events?${new URLSearchParams({ rootTaskId, selectedTaskId: selectedId })}`,
    paused: !automatic,
    onSettled: (taskId) => {
      if (taskId !== selectedId) return;
      setRefresh((value) => value + 1);
    },
    onRevoked: () => {
      setAccessRevoked(true);
      setTree(null);
      setTransitions([]);
      unavailable.current?.();
    },
  });
  const notify = useRef(onRootState);
  const unavailable = useRef(onUnavailable);
  const lastRequest = useRef({ refresh, selectedId });
  useEffect(() => {
    unavailable.current = onUnavailable;
  }, [onUnavailable]);
  useEffect(() => {
    notify.current = onRootState;
  }, [onRootState]);
  useEffect(() => {
    if (accessRevoked) return;
    const manual =
      lastRequest.current.refresh !== refresh ||
      lastRequest.current.selectedId !== selectedId;
    lastRequest.current = { refresh, selectedId };
    let stopped = false;
    let flight: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let done = false;
    const load = async () => {
      if (stopped || flight || document.hidden) return;
      const controller = new AbortController();
      flight = controller;
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 15_000);
      try {
        const query = new URLSearchParams({
          rootTaskId,
          selectedTaskId: selectedId,
        });
        if (showHistory) query.set("historyLength", "32");
        const result = await apiRequest<ConsoleTaskTree>(
          `${base}/tasks?${query}`,
          { cache: "no-store", signal: controller.signal },
        );
        if ([401, 403, 404].includes(result.status)) {
          if (!stopped && !controller.signal.aborted) {
            done = true;
            setTree(null);
            setTransitions([]);
            setAccessRevoked(true);
            setFailed(true);
            unavailable.current?.();
          }
          return;
        }
        if (!result.ok) throw new Error("Task tree unavailable");
        const value = result.data;
        if (stopped || controller.signal.aborted) return;
        if (value.rootTaskId !== rootTaskId || !Array.isArray(value.nodes))
          throw new Error("Invalid task tree");
        setTree(value);
        setTransitions((previous) => {
          const visible = new Set(value.nodes.map((node) => node.id));
          const snapshots = new Map(
            previous
              .filter((node) => visible.has(node.id))
              .map((node) => [`${node.id}:${node.updatedAt}`, node]),
          );
          for (const node of value.nodes)
            snapshots.set(`${node.id}:${node.updatedAt}`, node);
          return Array.from(snapshots.values())
            .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
            .slice(-500);
        });
        setFailed(false);
        failures = 0;
        const root = value.nodes.find((node) => node.id === rootTaskId);
        if (root) notify.current(root.state);
        done =
          value.nodes.length > 0 &&
          value.nodes.every(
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
        if (
          !stopped &&
          automatic &&
          !done &&
          failures < 3 &&
          !document.hidden
        ) {
          timer = setTimeout(
            () => {
              timer = undefined;
              void load();
            },
            Math.min(30_000, 5_000 * 2 ** failures),
          );
        }
      }
    };
    const visibility = () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      if (document.hidden) flight?.abort();
      else if (automatic && !done) {
        failures = 0;
        void load();
      }
    };
    document.addEventListener("visibilitychange", visibility);
    if (automatic || manual) void load();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      flight?.abort();
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [
    base,
    rootTaskId,
    selectedId,
    automatic,
    refresh,
    showHistory,
    accessRevoked,
  ]);

  const selected =
    tree?.selectedTask.id === selectedId
      ? (tree.selectedTask as ResultTask)
      : undefined;
  const output = live.output?.taskId === selectedId ? live.output : null;
  // Failed/cancelled partial text may exist only in the live-output replay.
  // A settled notification alone must never discard it.
  const renderedTextParts = selected
    ? [
        ...(showHistory
          ? (selected.history ?? []).filter(
              (message) => message.role !== "ROLE_USER",
            )
          : []),
        ...(selected.status?.message ? [selected.status.message] : []),
        ...(selected.artifacts ?? []),
        {
          parts: (selected.artifacts ?? []).flatMap(
            (artifact) => artifact.parts ?? [],
          ),
        },
      ]
    : [];
  const outputText = output?.text.replace(/\s+/g, " ").trim();
  const outputTextPersisted =
    !output?.text ||
    renderedTextParts.some((item) => {
      const texts = (item.parts ?? []).flatMap((part) =>
        typeof part.text === "string" ? [part.text] : [],
      );
      return [texts.join("\n"), texts.join("")].some((text) => {
        const persisted = text.replace(/\s+/g, " ").trim();
        return (
          persisted === outputText ||
          (!output.active &&
            Boolean(outputText) &&
            persisted.startsWith(outputText ?? ""))
        );
      });
    });
  const nodes: TaskTreeNode[] = (tree?.nodes ?? []).map((node) => ({
    taskId: node.id,
    parentTaskId: node.parentTaskId,
    state:
      node.remoteOutcome === "unknown"
        ? "unknown"
        : (node.remoteState ?? node.state)
            .replace(/^TASK_STATE_/, "")
            .toLowerCase()
            .replaceAll("_", "-"),
    from: {
      kind: node.parentTaskId ? "agent" : "user",
      id: node.parentTaskId,
      name:
        tree?.nodes.find((parent) => parent.id === node.parentTaskId)?.name ??
        t("historyUser"),
    },
    to: { kind: "agent", id: node.agentId, name: node.name },
  }));
  const participants = (id: string) => {
    const node = tree?.nodes.find((item) => item.id === id);
    if (!node) return undefined;
    const parent = node.parentTaskId
      ? tree?.nodes.find((item) => item.id === node.parentTaskId)
      : undefined;
    return {
      user: parent?.name,
      agent: node.name,
    };
  };
  return (
    <section className="space-y-3" aria-label={t("taskTree")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-semibold">{t("taskTree")}</h4>
        <div className="flex gap-2">
          <LiveOutputStatus
            connection={accessRevoked ? "revoked" : live.connection}
          />
          <Button
            onClick={() => setAutomatic((value) => !value)}
            variant="secondary"
            size="sm"
            disabled={accessRevoked}
            aria-pressed={!automatic}
          >
            {liveT(automatic ? "pause" : "resume")}
          </Button>
          <Button
            onClick={() => setRefresh((value) => value + 1)}
            variant={"secondary"}
            size={"sm"}
            disabled={!automatic || accessRevoked}
          >
            {t("refreshTasks")}
          </Button>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">{t("monitoringHint")}</p>
      {failed ? (
        <div role="alert" className="space-y-2 text-sm text-muted-foreground">
          {t("monitoringFailed")}
        </div>
      ) : null}
      {tree?.restricted ? (
        <div role="alert" className="space-y-2 text-sm text-muted-foreground">
          {t("restrictedTasks")}
        </div>
      ) : null}
      {tree?.nodes.some(
        (node) =>
          node.remoteOutcome === "unknown" ||
          (node.remoteOutcome === "observed" &&
            node.cancelRequested &&
            !terminal(node.remoteState ?? node.state)),
      ) ? (
        <p role="status" className="text-sm text-muted-foreground">
          {t("remoteMayContinue")}
        </p>
      ) : null}
      {!tree && !failed ? <p role="status">{t("loading")}</p> : null}
      {tree && (
        <A2ATaskTree
          nodes={nodes}
          selectedId={selectedId}
          onSelect={(id) => {
            setSelectedId(id);
            setFileRetryFailed(false);
            setRefresh((value) => value + 1);
          }}
          renderMetadata={(id) => {
            const node = tree?.nodes.find((item) => item.id === id);
            if (!node) return null;
            return (
              <span className="flex flex-wrap items-center gap-2 text-xs">
                {node.remoteOutcome === "unknown" && (
                  <span>{t("remoteOutcomeUnknown")}</span>
                )}
                {node.authorizedReservation && (
                  <span>
                    {t("authorizedReservation", {
                      currency: node.authorizedReservation.currency,
                      reserved:
                        node.authorizedReservation.reservedMicros / 1_000_000,
                      limit: node.authorizedReservation.limitMicros / 1_000_000,
                    })}
                  </span>
                )}
                <span>
                  {t(
                    node.executionBackend === "pi-harness" &&
                      node.phase === "resumable"
                      ? "phase_recovering"
                      : `phase_${node.phase}`,
                  )}
                </span>
                {node.cancelRequested &&
                  (node.remoteOutcome === "unknown" ? (
                    <span>{t("cancellationUnknown")}</span>
                  ) : !terminal(node.remoteState ?? node.state) ? (
                    <span>{t("cancellationPending")}</span>
                  ) : null)}
              </span>
            );
          }}
        />
      )}
      {tree && (
        <Timeline
          entries={transitions.map((node) => ({
            id: `${node.id}:${node.updatedAt}`,
            taskId: node.id,
            time: node.updatedAt,
            level: node.state === "TASK_STATE_FAILED" ? "error" : "info",
            message: `${node.name} · ${t(node.executionBackend === "pi-harness" && node.phase === "resumable" ? "phase_recovering" : `phase_${node.phase}`)}`,
            state:
              node.remoteOutcome === "unknown"
                ? "unknown"
                : (node.remoteState ?? node.state)
                    .replace(/^TASK_STATE_/, "")
                    .toLowerCase()
                    .replaceAll("_", "-"),
          }))}
        />
      )}
      <MessageScroller
        key={`${base}:${rootTaskId}:${selectedId}`}
        label={t("taskResult")}
        busy={automatic && Boolean(output?.active)}
        viewportClassName="max-h-[65vh]"
        contentClassName="space-y-3"
      >
        {selected ? (
          <section
            className="space-y-2 rounded-lg border border-border bg-muted/30 p-3"
            aria-label={t("taskResult")}
          >
            <code className="block break-all text-xs">{selected.id}</code>
            {selected.metadata?.toolplaneFileDelivery?.state === "pending" ? (
              <p role="status" className="text-sm">
                {t("filesReceiving")}
              </p>
            ) : null}
            {selected.metadata?.toolplaneFileDelivery?.state === "failed" ? (
              <div className="space-y-2">
                <p role="status" className="text-sm">
                  {t("fileDeliveryFailed")}
                </p>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={retryingFiles || !automatic}
                  onClick={async () => {
                    setRetryingFiles(true);
                    setFileRetryFailed(false);
                    const result = await apiRequest(`${base}/tasks`, {
                      method: "POST",
                      cache: "no-store",
                      json: {
                        action: "retryFiles",
                        rootTaskId,
                        taskId: selected.id,
                      },
                      signal: AbortSignal.timeout(15_000),
                    });
                    setRetryingFiles(false);
                    if (result.ok) setRefresh((value) => value + 1);
                    else setFileRetryFailed(true);
                  }}
                >
                  {t("retryFiles")}
                </Button>
                {fileRetryFailed ? (
                  <p role="alert" className="text-sm text-destructive">
                    {t("fileRetryFailed")}
                  </p>
                ) : null}
              </div>
            ) : null}
            <ConversationExecution
              key={`${rootTaskId}:${selected.id}`}
              endpoint={`${base}/ui?${new URLSearchParams({ rootTaskId, taskId: selected.id })}`}
              showStatus={false}
              paused={!automatic}
              showActivities={false}
              showTodos={!output?.todos?.length}
              active={!terminal(selected.status?.state ?? "")}
            />
            <A2ATaskConversation
              messages={[
                ...(showHistory ? (selected.history ?? []) : []),
                ...(selected.status?.message?.parts?.length &&
                !(
                  showHistory &&
                  selected.history?.some(
                    (message) =>
                      message.messageId === selected.status?.message?.messageId,
                  )
                )
                  ? [
                      {
                        messageId:
                          selected.status.message.messageId ??
                          `${selected.id}:status`,
                        role: "ROLE_AGENT",
                        parts: selected.status.message.parts,
                      },
                    ]
                  : []),
              ].map((message) => ({
                id: message.messageId,
                taskId: selected.id,
                role: message.role === "ROLE_USER" ? "user" : "agent",
                parts: (message.parts ?? []) as JsonValue[],
                time: null,
              }))}
              artifacts={(selected.artifacts ?? []).map((artifact) => ({
                id: artifact.artifactId,
                taskId: selected.id,
                name: artifact.name ?? null,
                description: null,
                parts: (artifact.parts ?? []) as JsonValue[],
              }))}
              liveContent={
                output &&
                !accessRevoked &&
                (!outputTextPersisted ||
                  output.activities.length > 0 ||
                  Boolean(output.todos?.length) ||
                  output.active) ? (
                  <div className="rounded-lg border border-border bg-muted/20 p-3">
                    <LiveOutputView
                      output={output}
                      hideText={outputTextPersisted}
                    />
                  </div>
                ) : null
              }
              participants={participants}
              renderParts={(parts, name, id) => (
                <A2AArtifactParts
                  taskId={id}
                  name={name}
                  parts={parts as A2AWirePart[]}
                  producer={participants(id)?.agent}
                />
              )}
            />
          </section>
        ) : null}
        {!selected &&
        output &&
        !accessRevoked &&
        (!outputTextPersisted ||
          output.activities.length > 0 ||
          Boolean(output.todos?.length) ||
          output.active) ? (
          <div className="rounded-lg border border-border bg-muted/30 p-3">
            <LiveOutputView output={output} hideText={outputTextPersisted} />
          </div>
        ) : null}
      </MessageScroller>
    </section>
  );
}
