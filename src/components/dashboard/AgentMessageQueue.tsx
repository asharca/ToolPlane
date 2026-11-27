"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { ArrowRight, ChevronDown, Pencil, Trash2 } from "lucide-react";
import { notify } from "@/components/dashboard/Toaster";
import { apiRequest } from "@/lib/client/api";
import type {
  AgentMessageQueue,
  QueuedAgentMessage,
} from "@/lib/agents/execution/message-queue";
import { cn } from "@/lib/utils";

export type QueueMode = QueuedAgentMessage["mode"];
const emptyQueue: AgentMessageQueue = { messages: [], pendingMessageCount: 0 };

function parseMessageQueue(value: unknown): AgentMessageQueue | null {
  if (!value || typeof value !== "object") return null;
  const queue = value as AgentMessageQueue;
  if (
    !Number.isInteger(queue.pendingMessageCount) ||
    queue.pendingMessageCount < 0 ||
    !Array.isArray(queue.messages)
  )
    return null;
  if (
    !queue.messages.every(
      (message) =>
        message &&
        typeof message.id === "string" &&
        typeof message.text === "string" &&
        (message.mode === "steer" || message.mode === "follow_up"),
    )
  )
    return null;
  return queue;
}

type LocalStagedItem = {
  tempId: string;
  sessionKey: string;
  mode: QueueMode;
  text: string;
};

type QueueRequestPayload =
  | { method: "POST"; json: Record<string, unknown>; silentCleared?: boolean }
  | { method: "DELETE"; urlSuffix?: string; silentCleared?: boolean };

/** Pending input is not a user transcript message until the runtime consumes it. */
export function useAgentMessageQueue({
  agentId,
  conversationId,
  active,
  readyToDispatch = true,
  onRefresh,
}: {
  agentId?: string;
  conversationId?: string | null;
  active: boolean;
  readyToDispatch?: boolean;
  onRefresh?: () => void;
}) {
  const t = useTranslations("console.messageQueue");
  const endpoint =
    agentId && conversationId
      ? `/api/v1/agents/${encodeURIComponent(agentId)}/conversations/${encodeURIComponent(conversationId)}/queue`
      : null;
  const sessionKey = agentId ?? "";
  const [serverState, setServerState] = useState({
    scope: endpoint,
    queue: emptyQueue,
    forbidden: false,
    fallback: false,
  });
  const [stagedItems, setStagedItems] = useState<LocalStagedItem[]>([]);
  const [optimisticOverrides, setOptimisticOverrides] = useState<
    Record<string, { text?: string; mode?: QueueMode; deleted?: boolean }>
  >({});

  const endpointRef = useRef(endpoint);
  endpointRef.current = endpoint;
  const activeRef = useRef(active);
  activeRef.current = active;
  const readyRef = useRef(readyToDispatch);
  readyRef.current = readyToDispatch;
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;
  const stagedRef = useRef<LocalStagedItem[]>([]);
  stagedRef.current = stagedItems.filter(
    (item) => item.sessionKey === sessionKey,
  );
  const chainRef = useRef<Promise<void>>(Promise.resolve());
  const retryTimerRef = useRef<number | null>(null);
  const observation = useRef(0);

  useEffect(() => {
    setServerState((current) =>
      current.scope === endpoint
        ? current
        : {
            scope: endpoint,
            queue: emptyQueue,
            forbidden: false,
            fallback: false,
          },
    );
  }, [endpoint]);

  useEffect(() => {
    if (!active) {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      setStagedItems([]);
      setOptimisticOverrides({});
      setServerState((current) => ({
        ...current,
        queue: emptyQueue,
        forbidden: false,
        fallback: false,
      }));
    }
  }, [active]);

  useEffect(
    () => () => {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
      }
    },
    [],
  );

  const observe = useCallback((value: unknown) => {
    const queue = parseMessageQueue(value);
    if (!queue) return;
    observation.current += 1;
    setServerState((current) => ({
      ...current,
      scope: endpointRef.current,
      queue,
    }));
    setOptimisticOverrides((prev) => {
      if (!Object.keys(prev).length) return prev;
      const activeIds = new Set(queue.messages.map((m) => m.id));
      const next: typeof prev = {};
      for (const [id, patch] of Object.entries(prev)) {
        if (activeIds.has(id)) {
          const serverItem = queue.messages.find((m) => m.id === id);
          const settled =
            !patch.deleted &&
            (patch.text === undefined || serverItem?.text === patch.text) &&
            (patch.mode === undefined || serverItem?.mode === patch.mode);
          if (!settled) next[id] = patch;
        }
      }
      return next;
    });
  }, []);

  const dispatchOnce = useCallback(
    async (
      url: string,
      payload: QueueRequestPayload,
    ): Promise<
      | { ok: true; queue: AgentMessageQueue; disposition: string }
      | { ok: false; status: number; message?: string }
    > => {
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 15_000);
      const targetUrl =
        payload.method === "DELETE" && payload.urlSuffix
          ? `${url}${payload.urlSuffix}`
          : url;
      try {
        const result = await apiRequest<{
          queue?: unknown;
          disposition?: string;
        }>(targetUrl, {
          method: payload.method,
          signal: controller.signal,
          json: payload.method === "POST" ? payload.json : undefined,
        });
        if (!result.ok) {
          return {
            ok: false,
            status: result.status,
            message: result.message ?? undefined,
          };
        }
        const parsed = parseMessageQueue(result.data?.queue);
        const disposition = result.data?.disposition;
        if (
          !parsed ||
          (disposition !== "queued" &&
            disposition !== "handled" &&
            disposition !== "cleared")
        ) {
          return { ok: false, status: 502, message: "AGENT_QUEUE_FAILED" };
        }
        return { ok: true, queue: parsed, disposition };
      } finally {
        window.clearTimeout(timeout);
      }
    },
    [],
  );

  const enqueueSerial = useCallback((fn: () => Promise<boolean>) => {
    const next = chainRef.current.then(fn, fn);
    chainRef.current = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }, []);

  // Flush locally staged messages once conversationId/endpoint is ready and runtime accepts queue input.
  const flushStaged = useCallback(() => {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    void enqueueSerial(async () => {
      while (
        activeRef.current &&
        readyRef.current &&
        stagedRef.current.length > 0
      ) {
        const currentEndpoint = endpointRef.current;
        if (!currentEndpoint) {
          retryTimerRef.current = window.setTimeout(flushStaged, 800);
          return true;
        }
        const head = stagedRef.current[0];
        if (!head) break;
        const version = observation.current;
        const res = await dispatchOnce(currentEndpoint, {
          method: "POST",
          json: { mode: head.mode, text: head.text },
        });
        if (!activeRef.current) return false;
        if (!res.ok) {
          // While the sandbox turn is still starting up (409) or transient timeout (0),
          // keep staged and retry while active remains true.
          if (res.status === 409 || res.status === 0) {
            retryTimerRef.current = window.setTimeout(flushStaged, 1_200);
            return true;
          }
          setStagedItems((items) =>
            items.filter((item) => item.tempId !== head.tempId),
          );
          const code =
            res.message && t.has(res.message)
              ? res.message
              : "AGENT_QUEUE_FAILED";
          notify(t(code), { severity: "error" });
          if ([401, 403, 404, 410].includes(res.status)) {
            setServerState((s) => ({ ...s, forbidden: true }));
          }
          onRefresh?.();
          return false;
        }
        setStagedItems((items) =>
          items.filter((item) => item.tempId !== head.tempId),
        );
        if (version === observation.current) observe(res.queue);
        if (res.disposition === "handled") notify(t("handled"));
        onRefresh?.();
      }
      return true;
    });
  }, [dispatchOnce, enqueueSerial, observe, onRefresh, t]);

  // Whenever endpoint arrives and runtime enters active execution, flush staged items.
  useEffect(() => {
    if (endpoint && active && readyToDispatch && stagedRef.current.length > 0) {
      flushStaged();
    }
  }, [active, endpoint, flushStaged, readyToDispatch]);

  const send = useCallback(
    async (mode: QueueMode, text: string): Promise<boolean> => {
      const trimmed = text.trim();
      if (!trimmed || !activeRef.current || serverState.forbidden) return false;
      const tempId = `staged-${crypto.randomUUID()}`;
      setStagedItems((current) => [
        ...current.filter((item) => item.sessionKey === sessionKeyRef.current),
        { tempId, sessionKey: sessionKeyRef.current, mode, text },
      ]);
      flushStaged();
      return true;
    },
    [flushStaged, serverState.forbidden],
  );

  const sendNow = useCallback(
    async (id: string): Promise<boolean> => {
      if (!activeRef.current || serverState.forbidden) return false;
      if (id.startsWith("staged-")) {
        setStagedItems((items) =>
          items.map((item) =>
            item.tempId === id ? { ...item, mode: "steer" } : item,
          ),
        );
        flushStaged();
        return true;
      }
      const currentEndpoint = endpointRef.current;
      if (!currentEndpoint) return false;
      setOptimisticOverrides((prev) => ({
        ...prev,
        [id]: { ...prev[id], mode: "steer" },
      }));
      return enqueueSerial(async () => {
        const version = observation.current;
        const res = await dispatchOnce(currentEndpoint, {
          method: "POST",
          json: { action: "send_now", id },
          silentCleared: true,
        });
        if (!res.ok) {
          setOptimisticOverrides((prev) => {
            const next = { ...prev };
            delete next[id];
            return next;
          });
          if (res.status !== 409) {
            const code =
              res.message && t.has(res.message)
                ? res.message
                : "AGENT_QUEUE_FAILED";
            notify(t(code), { severity: "error" });
          }
          onRefresh?.();
          return false;
        }
        if (version === observation.current) observe(res.queue);
        onRefresh?.();
        return true;
      });
    },
    [
      dispatchOnce,
      enqueueSerial,
      flushStaged,
      observe,
      onRefresh,
      serverState.forbidden,
      t,
    ],
  );

  const edit = useCallback(
    async (id: string, text: string): Promise<boolean> => {
      const trimmed = text.trim();
      if (!trimmed || !activeRef.current || serverState.forbidden) return false;
      if (id.startsWith("staged-")) {
        setStagedItems((items) =>
          items.map((item) => (item.tempId === id ? { ...item, text } : item)),
        );
        return true;
      }
      const currentEndpoint = endpointRef.current;
      if (!currentEndpoint) return false;
      setOptimisticOverrides((prev) => ({
        ...prev,
        [id]: { ...prev[id], text },
      }));
      return enqueueSerial(async () => {
        const version = observation.current;
        const res = await dispatchOnce(currentEndpoint, {
          method: "POST",
          json: { action: "edit", id, text },
          silentCleared: true,
        });
        if (!res.ok) {
          setOptimisticOverrides((prev) => {
            const next = { ...prev };
            delete next[id];
            return next;
          });
          if (res.status !== 409) {
            const code =
              res.message && t.has(res.message)
                ? res.message
                : "AGENT_QUEUE_FAILED";
            notify(t(code), { severity: "error" });
          }
          onRefresh?.();
          return false;
        }
        if (version === observation.current) observe(res.queue);
        onRefresh?.();
        return true;
      });
    },
    [dispatchOnce, enqueueSerial, observe, onRefresh, serverState.forbidden, t],
  );

  const remove = useCallback(
    async (id: string): Promise<boolean> => {
      if (!activeRef.current || serverState.forbidden) return false;
      if (id.startsWith("staged-")) {
        setStagedItems((items) => items.filter((item) => item.tempId !== id));
        return true;
      }
      const currentEndpoint = endpointRef.current;
      if (!currentEndpoint) return false;
      setOptimisticOverrides((prev) => ({
        ...prev,
        [id]: { ...prev[id], deleted: true },
      }));
      return enqueueSerial(async () => {
        const version = observation.current;
        const res = await dispatchOnce(currentEndpoint, {
          method: "DELETE",
          urlSuffix: `?id=${encodeURIComponent(id)}`,
          silentCleared: true,
        });
        if (!res.ok) {
          setOptimisticOverrides((prev) => {
            const next = { ...prev };
            delete next[id];
            return next;
          });
          if (res.status !== 409) {
            const code =
              res.message && t.has(res.message)
                ? res.message
                : "AGENT_QUEUE_FAILED";
            notify(t(code), { severity: "error" });
          }
          onRefresh?.();
          return false;
        }
        if (version === observation.current) observe(res.queue);
        onRefresh?.();
        return true;
      });
    },
    [dispatchOnce, enqueueSerial, observe, onRefresh, serverState.forbidden, t],
  );

  const clear = useCallback(async (): Promise<boolean> => {
    setStagedItems([]);
    const currentEndpoint = endpointRef.current;
    if (!currentEndpoint || serverState.forbidden) return true;
    return enqueueSerial(async () => {
      const version = observation.current;
      const res = await dispatchOnce(currentEndpoint, { method: "DELETE" });
      if (!res.ok) return false;
      if (version === observation.current) observe(res.queue);
      if (res.disposition === "cleared") notify(t("cleared"));
      onRefresh?.();
      return true;
    });
  }, [
    dispatchOnce,
    enqueueSerial,
    observe,
    onRefresh,
    serverState.forbidden,
    t,
  ]);

  const effectiveQueue = useMemo<AgentMessageQueue>(() => {
    if (!active) return emptyQueue;
    const baseMessages =
      serverState.scope === endpoint ? serverState.queue.messages : [];
    const mergedServer = baseMessages
      .filter((m) => !optimisticOverrides[m.id]?.deleted)
      .map((m) => {
        const patch = optimisticOverrides[m.id];
        if (!patch) return m;
        return {
          ...m,
          text: patch.text ?? m.text,
          mode: patch.mode ?? m.mode,
        };
      });
    const stagedAsQueued: QueuedAgentMessage[] = stagedItems
      .filter((item) => item.sessionKey === sessionKey)
      .map((item) => ({
        id: item.tempId,
        mode: item.mode,
        text: item.text,
      }));
    const all = [
      ...mergedServer.filter((m) => m.mode === "steer"),
      ...stagedAsQueued.filter((m) => m.mode === "steer"),
      ...mergedServer.filter((m) => m.mode !== "steer"),
      ...stagedAsQueued.filter((m) => m.mode !== "steer"),
    ];
    return {
      messages: all,
      pendingMessageCount: all.length,
    };
  }, [
    active,
    endpoint,
    optimisticOverrides,
    serverState.queue.messages,
    serverState.scope,
    sessionKey,
    stagedItems,
  ]);

  return {
    queue: effectiveQueue,
    pending: false,
    forbidden: serverState.scope === endpoint && serverState.forbidden,
    fallback: serverState.scope === endpoint && serverState.fallback,
    observe,
    send,
    sendNow,
    edit,
    remove,
    clear,
  };
}

export function AgentMessageQueueView({
  queue,
  onClear,
  onSendNow,
  onEditToPrompt,
  onRemove,
  disabled = false,
}: {
  queue?: AgentMessageQueue | null;
  onClear?: () => void;
  onSendNow?: (id: string) => void;
  onEditToPrompt?: (message: QueuedAgentMessage) => void;
  onRemove?: (id: string) => void;
  disabled?: boolean;
}) {
  const t = useTranslations("console.messageQueue");
  const [expanded, setExpanded] = useState(true);

  if (!queue?.pendingMessageCount) return null;

  return (
    <section
      data-ui="agent-queued-messages"
      aria-label={t("queuedTitle")}
      className="mb-2 rounded-2xl border border-foreground/10 bg-muted/40 px-4 py-2.5 dark:bg-muted/35"
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={expanded ? t("collapseQueue") : t("expandQueue")}
        onClick={() => setExpanded((current) => !current)}
        className="flex w-full min-w-0 items-center gap-2 text-left text-xs outline-none focus-visible:ring-1 focus-visible:ring-border"
      >
        <span className="shrink-0 font-medium text-muted-foreground">
          {t("queuedTitle")}
        </span>
        <span
          role="status"
          className="inline-flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full bg-foreground/10 px-1.5 text-[11px] font-medium tabular-nums text-muted-foreground"
        >
          {queue.pendingMessageCount}
        </span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground/70">
          {t("queuedSubtitle")}
        </span>
        <ChevronDown
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
            !expanded && "-rotate-90",
          )}
        />
      </button>

      {expanded ? (
        <ol className="mt-2 max-h-44 space-y-1.5 overflow-y-auto">
          {queue.messages.map((message) => {
            const isSendingNext = message.mode === "steer";
            return (
              <li
                key={message.id}
                data-ui="agent-queued-message-item"
                className="group/queued flex min-h-7 min-w-0 items-center justify-between gap-2 text-sm"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="min-w-0 whitespace-pre-wrap break-words text-sm text-foreground [overflow-wrap:anywhere]">
                    {message.text}
                  </span>
                  {isSendingNext ? (
                    <span className="shrink-0 rounded-full bg-primary/12 px-2 py-0.5 text-[11px] font-medium text-primary">
                      {t("sendingNextBadge")}
                    </span>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-0.5 text-muted-foreground">
                  {onSendNow && !isSendingNext ? (
                    <button
                      type="button"
                      disabled={disabled}
                      aria-label={t("sendNow")}
                      title={t("sendNow")}
                      onClick={() => onSendNow(message.id)}
                      className="inline-flex size-6 items-center justify-center rounded-md transition-colors hover:bg-foreground/10 hover:text-foreground disabled:opacity-40"
                    >
                      <ArrowRight className="size-3.5" />
                    </button>
                  ) : null}
                  {onEditToPrompt && !isSendingNext ? (
                    <button
                      type="button"
                      disabled={disabled}
                      aria-label={t("editMessage")}
                      title={t("editMessage")}
                      onClick={() => onEditToPrompt(message)}
                      className="inline-flex size-6 items-center justify-center rounded-md transition-colors hover:bg-foreground/10 hover:text-foreground disabled:opacity-40"
                    >
                      <Pencil className="size-3.5" />
                    </button>
                  ) : null}
                  {onRemove || onClear ? (
                    <button
                      type="button"
                      disabled={disabled}
                      aria-label={t("deleteMessage")}
                      title={t("deleteMessage")}
                      onClick={() => {
                        if (onRemove) onRemove(message.id);
                        else onClear?.();
                      }}
                      className="inline-flex size-6 items-center justify-center rounded-md transition-colors hover:bg-foreground/10 hover:text-destructive disabled:opacity-40"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ol>
      ) : null}
    </section>
  );
}
