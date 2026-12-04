"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { parseConversationBudgetWarning } from "@/components/dashboard/ConversationMessage";
import type { BudgetWarning } from "@/lib/agents/budget-warning";
import type { AgentExecutionStage } from "@/lib/agents/execution-stages";
import type { AgentMessageQueue } from "@/lib/agents/execution/message-queue";
import {
  StreamRuleTriggerSchema,
  type StreamRuleTrigger,
} from "@/lib/agents/stream-rules";
import {
  parseTodoBlockItems,
  type TodoBlockItem,
} from "@/lib/conversation/content-blocks";
import { createWorkCompletionTransition } from "./completion-transition";
import { createLiveStore, useLiveStore, type LiveStore } from "./live-store";
import type { WorkActivity } from "./work-types";

function mergeStreamRuleTriggers(
  current: StreamRuleTrigger[],
  incoming: unknown[],
) {
  const triggers = new Map(current.map((trigger) => [trigger.id, trigger]));
  for (const value of incoming) {
    const parsed = StreamRuleTriggerSchema.safeParse(value);
    if (parsed.success) triggers.set(parsed.data.id, parsed.data);
  }
  return [...triggers.values()];
}

const EMPTY_WORK_ACTIVITIES: WorkActivity[] = [];
const EMPTY_WORK_TODOS: TodoBlockItem[] = [];
const EMPTY_STREAM_RULE_TRIGGERS: StreamRuleTrigger[] = [];

export type WorkStreamOutput = {
  workSessionId: string;
  text: string;
  activities: WorkActivity[];
  todos?: TodoBlockItem[];
  budgetWarning?: BudgetWarning;
  streamRuleTriggers?: StreamRuleTrigger[];
  startedAt?: number;
  runtimeKind?: string;
  modelName?: string;
  executionStage?: AgentExecutionStage;
};

/** The live turn of the selected Work session; read it with `useLiveStore`. */
export type WorkSessionStream = LiveStore<WorkStreamOutput>;

/**
 * The selected Work session's live turn, read from its SSE output stream.
 * Increments land in a store, not in the caller's state: only components that
 * select from `store` re-render while the turn streams.
 */
export function useWorkSessionStream({
  selectedWorkSessionId,
  creatingMode,
  selectedActive,
  refreshSelected,
  notifyCompletion,
  observeMessageQueue,
}: {
  selectedWorkSessionId: string | null;
  creatingMode: boolean;
  selectedActive: boolean;
  refreshSelected: () => Promise<boolean>;
  notifyCompletion: (workSessionId: string, startedAt: number) => void;
  observeMessageQueue: (queue: AgentMessageQueue) => void;
}) {
  const [store] = useState(() =>
    createLiveStore<WorkStreamOutput>({
      workSessionId: "",
      text: "",
      activities: [],
    }),
  );
  const setStreamOutput = store.set;
  const outputSubscription = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (creatingMode || !selectedWorkSessionId) return;
    return () => {
      outputSubscription.current?.();
      outputSubscription.current = null;
    };
  }, [creatingMode, selectedWorkSessionId]);

  useEffect(() => {
    if (
      !selectedWorkSessionId ||
      creatingMode ||
      !selectedActive ||
      outputSubscription.current ||
      typeof EventSource === "undefined"
    )
      return undefined;

    let disposed = false;
    let finishing = false;
    const completion = createWorkCompletionTransition();
    const source = new EventSource(
      `/api/v1/work-sessions/${encodeURIComponent(selectedWorkSessionId)}/events`,
    );

    const payload = <T>(event: Event): T | null => {
      try {
        return JSON.parse((event as MessageEvent).data) as T;
      } catch {
        return null;
      }
    };
    const finish = async () => {
      if (finishing) return;
      finishing = true;
      source.close();
      const refreshed = await refreshSelected();
      if (!disposed && refreshed) {
        setStreamOutput({
          workSessionId: selectedWorkSessionId,
          text: "",
          activities: [],
        });
      }
      dispose();
    };

    source.addEventListener("snapshot", (event) => {
      const next = payload<{
        text?: string;
        activities?: WorkActivity[];
        todos?: unknown;
        budgetWarning?: unknown;
        streamRuleTriggers?: unknown[];
        active?: boolean;
        done?: boolean;
        startedAt?: number;
        runtimeKind?: string;
        modelName?: string;
        executionStage?: AgentExecutionStage;
        messageQueue?: AgentMessageQueue;
      }>(event);
      if (!next) return;
      completion.observe("snapshot", next);
      observeMessageQueue(
        next.messageQueue ?? { messages: [], pendingMessageCount: 0 },
      );
      const todos = parseTodoBlockItems(next.todos);
      setStreamOutput({
        workSessionId: selectedWorkSessionId,
        text: next.text ?? "",
        activities: Array.isArray(next.activities) ? next.activities : [],
        ...(todos?.length ? { todos } : {}),
        streamRuleTriggers: mergeStreamRuleTriggers(
          [],
          Array.isArray(next.streamRuleTriggers) ? next.streamRuleTriggers : [],
        ),
        executionStage: next.executionStage,
        budgetWarning: parseConversationBudgetWarning(next.budgetWarning),
        ...(typeof next.startedAt === "number"
          ? { startedAt: next.startedAt }
          : {}),
        ...(typeof next.runtimeKind === "string"
          ? { runtimeKind: next.runtimeKind }
          : {}),
        ...(typeof next.modelName === "string"
          ? { modelName: next.modelName }
          : {}),
      });
      if (next.done) {
        void finish();
        return;
      }
    });
    source.addEventListener("start", (event) => {
      const next = payload<{
        active?: boolean;
        done?: boolean;
        startedAt?: number;
        runtimeKind?: string;
        modelName?: string;
        executionStage?: AgentExecutionStage;
      }>(event);
      if (next) completion.observe("start", next);
      setStreamOutput({
        workSessionId: selectedWorkSessionId,
        text: "",
        activities: [],
        executionStage: next?.executionStage,
        ...(typeof next?.startedAt === "number"
          ? { startedAt: next.startedAt }
          : {}),
        ...(typeof next?.runtimeKind === "string"
          ? { runtimeKind: next.runtimeKind }
          : {}),
        ...(typeof next?.modelName === "string"
          ? { modelName: next.modelName }
          : {}),
      });
      void refreshSelected();
      observeMessageQueue({ messages: [], pendingMessageCount: 0 });
    });
    source.addEventListener("stream_rule_triggered", (event) => {
      const next = payload<{
        trigger?: unknown;
        streamRuleTriggers?: unknown[];
        startedAt?: number;
      }>(event);
      if (!next) return;
      setStreamOutput((current) => {
        const sameTurn =
          current.workSessionId === selectedWorkSessionId &&
          (next.startedAt === undefined ||
            current.startedAt === next.startedAt);
        return {
          ...(sameTurn
            ? current
            : {
                workSessionId: selectedWorkSessionId,
                text: "",
                activities: [],
                startedAt: next.startedAt,
              }),
          streamRuleTriggers: mergeStreamRuleTriggers(
            sameTurn ? (current.streamRuleTriggers ?? []) : [],
            [
              ...(Array.isArray(next.streamRuleTriggers)
                ? next.streamRuleTriggers
                : []),
              next.trigger,
            ],
          ),
        };
      });
    });
    source.addEventListener("stage", (event) => {
      receiveBudgetWarning(event);
      const next = payload<{
        text: string;
        activities: WorkActivity[];
        todos?: unknown;
        executionStage?: AgentExecutionStage;
        messageQueue?: AgentMessageQueue;
        refreshTranscript?: boolean;
      }>(event);
      if (!next) return;
      observeMessageQueue(
        next.messageQueue ?? { messages: [], pendingMessageCount: 0 },
      );
      const todos = parseTodoBlockItems(next.todos);
      setStreamOutput((current) => ({
        ...(current.workSessionId === selectedWorkSessionId
          ? current
          : { workSessionId: selectedWorkSessionId }),
        text: next.text,
        activities: next.activities,
        ...(todos?.length
          ? { todos }
          : current.workSessionId === selectedWorkSessionId && current.todos
            ? { todos: current.todos }
            : {}),
        executionStage: next.executionStage,
      }));
      // Stage snapshots also carry consumption boundaries, not just stage labels.
      if (next.refreshTranscript) void refreshSelected();
    });
    source.addEventListener("todos", (event) => {
      const next = payload<{ todos?: unknown; startedAt?: number }>(event);
      if (!next) return;
      const todos = parseTodoBlockItems(next.todos) ?? [];
      setStreamOutput((current) => {
        const sameSession = current.workSessionId === selectedWorkSessionId;
        return {
          ...(sameSession
            ? current
            : {
                workSessionId: selectedWorkSessionId,
                text: "",
                activities: [],
                ...(typeof next.startedAt === "number"
                  ? { startedAt: next.startedAt }
                  : {}),
              }),
          todos,
        };
      });
    });
    source.addEventListener("delta", (event) => {
      receiveBudgetWarning(event);
      const next = payload<{ delta?: string }>(event);
      if (!next?.delta) return;
      setStreamOutput((current) => ({
        workSessionId: selectedWorkSessionId,
        text:
          (current.workSessionId === selectedWorkSessionId
            ? current.text
            : "") + next.delta,
        activities:
          current.workSessionId === selectedWorkSessionId
            ? current.activities
            : [],
        ...(current.workSessionId === selectedWorkSessionId && current.todos
          ? { todos: current.todos }
          : {}),
        budgetWarning:
          current.workSessionId === selectedWorkSessionId
            ? current.budgetWarning
            : undefined,
        streamRuleTriggers:
          current.workSessionId === selectedWorkSessionId
            ? current.streamRuleTriggers
            : [],
        executionStage:
          current.workSessionId === selectedWorkSessionId
            ? current.executionStage
            : undefined,
        ...(current.workSessionId === selectedWorkSessionId &&
        current.startedAt !== undefined
          ? { startedAt: current.startedAt }
          : {}),
        ...(current.workSessionId === selectedWorkSessionId &&
        current.runtimeKind
          ? { runtimeKind: current.runtimeKind }
          : {}),
        ...(current.workSessionId === selectedWorkSessionId && current.modelName
          ? { modelName: current.modelName }
          : {}),
      }));
    });
    source.addEventListener("activity", (event) => {
      receiveBudgetWarning(event);
      const next = payload<{
        activity?: WorkActivity;
        activities?: WorkActivity[];
        todos?: unknown;
      }>(event);
      if (!next?.activity && !Array.isArray(next?.activities)) return;
      const incomingTodos = parseTodoBlockItems(next?.todos);
      setStreamOutput((current) => {
        const sameSession = current.workSessionId === selectedWorkSessionId;
        let activities: WorkActivity[];
        if (Array.isArray(next.activities)) {
          activities = next.activities;
        } else if (next.activity) {
          const base = sameSession ? current.activities : [];
          const incoming = next.activity;
          const idx = base.findIndex((item) => item.id === incoming.id);
          if (idx < 0) {
            activities = [...base, incoming];
          } else {
            activities = base.slice();
            activities[idx] = { ...activities[idx], ...incoming };
          }
        } else {
          activities = sameSession ? current.activities : [];
        }
        return {
          workSessionId: selectedWorkSessionId,
          text: sameSession ? current.text : "",
          activities,
          ...(incomingTodos?.length
            ? { todos: incomingTodos }
            : sameSession && current.todos
              ? { todos: current.todos }
              : {}),
          budgetWarning: sameSession ? current.budgetWarning : undefined,
          streamRuleTriggers: sameSession ? current.streamRuleTriggers : [],
          executionStage: sameSession ? current.executionStage : undefined,
          ...(sameSession && current.startedAt !== undefined
            ? { startedAt: current.startedAt }
            : {}),
          ...(sameSession && current.runtimeKind
            ? { runtimeKind: current.runtimeKind }
            : {}),
          ...(sameSession && current.modelName
            ? { modelName: current.modelName }
            : {}),
        };
      });
    });
    const receiveBudgetWarning = (event: Event) => {
      const next = payload<{ budgetWarning?: unknown; data?: unknown }>(event);
      const warning = parseConversationBudgetWarning(
        next?.budgetWarning ??
          (event.type === "data-budget-warning" ? next?.data : undefined),
      );
      if (!warning) return;
      setStreamOutput((current) => {
        const sameSession = current.workSessionId === selectedWorkSessionId;
        if (sameSession && current.budgetWarning?.taskId === warning.taskId)
          return current;
        return {
          ...(sameSession
            ? current
            : {
                workSessionId: selectedWorkSessionId,
                text: "",
                activities: [],
              }),
          budgetWarning: warning,
        };
      });
    };
    source.addEventListener("data-budget-warning", receiveBudgetWarning);
    source.addEventListener("error", () => completion.disconnect());
    source.addEventListener("done", (event) => {
      if (disposed) return;
      receiveBudgetWarning(event);
      const next = payload<{
        active?: boolean;
        done?: boolean;
        startedAt?: number;
      }>(event);
      const startedAt = next ? completion.observe("done", next) : null;
      if (startedAt !== null)
        notifyCompletion(selectedWorkSessionId, startedAt);
      void finish();
    });

    function dispose() {
      disposed = true;
      completion.disconnect();
      source.close();
      if (outputSubscription.current === dispose)
        outputSubscription.current = null;
    }
    // REST status becomes terminal before the coordinator publishes SSE done.
    // Only the stream itself or a selection/unmount may dispose this listener.
    outputSubscription.current = dispose;
  }, [
    creatingMode,
    refreshSelected,
    selectedActive,
    selectedWorkSessionId,
    notifyCompletion,
    observeMessageQueue,
    setStreamOutput,
  ]);

  /** A queued retry or edit starts a fresh live turn for this session. */
  const resetStream = useCallback(
    (workSessionId: string) =>
      setStreamOutput({ workSessionId, text: "", activities: [] }),
    [setStreamOutput],
  );
  return { store, resetStream };
}

/** The selected session's live turn; the caller re-renders on every increment. */
export function useWorkStreamTurn(
  store: WorkSessionStream,
  selectedWorkSessionId: string | null,
  selectedStatus: string | undefined,
) {
  const streamOutput = useLiveStore(store, (output) => output);
  const current = streamOutput.workSessionId === selectedWorkSessionId;
  const pendingStage = selectedStatus === "queued" ? "queued" : "preparing";
  return {
    streamText: current ? streamOutput.text : "",
    streamActivities: current ? streamOutput.activities : EMPTY_WORK_ACTIVITIES,
    streamTodos: current
      ? (streamOutput.todos ?? EMPTY_WORK_TODOS)
      : EMPTY_WORK_TODOS,
    streamBudgetWarning: current ? streamOutput.budgetWarning : undefined,
    streamRuleTriggers: current
      ? (streamOutput.streamRuleTriggers ?? EMPTY_STREAM_RULE_TRIGGERS)
      : EMPTY_STREAM_RULE_TRIGGERS,
    streamStartedAt: current ? streamOutput.startedAt : undefined,
    streamRuntimeKind: current ? streamOutput.runtimeKind : undefined,
    streamModelName: current ? streamOutput.modelName : undefined,
    executionStage: current
      ? (streamOutput.executionStage ?? pendingStage)
      : pendingStage,
  };
}
