"use client";

import { ArrowUp, Loader2, RotateCcw, Square, X } from "lucide-react";
import { useTranslations } from "next-intl";
import {
  type CSSProperties,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { StreamingResponse } from "@/components/agents/streaming-response";
import { SafeStreamdown } from "@/components/dashboard/SafeStreamdown";
import type { PublicWidgetView } from "@/lib/external-apps/widget";
import { cn } from "@/lib/utils";

type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  status?: "streaming" | "completed" | "failed" | "cancelled";
};

type StoredSession = {
  token: string;
  expiresAt: string;
  conversationId: string | null;
};

type ApiErrorPayload = {
  error?: {
    code?: string;
    message?: string;
  };
};

type ConversationItem = {
  id?: string;
  role?: string;
  content?: Array<{ type?: string; text?: string }>;
};

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const memorySessions = new Map<string, StoredSession>();

function storageKey(publicId: string) {
  return `toolplane:widget:${publicId}`;
}

function readStoredSession(publicId: string): StoredSession | null {
  try {
    const raw = window.localStorage.getItem(storageKey(publicId));
    if (!raw) return memorySessions.get(publicId) ?? null;
    const parsed = JSON.parse(raw) as Partial<StoredSession>;
    if (
      typeof parsed.token !== "string" ||
      typeof parsed.expiresAt !== "string"
    ) {
      return memorySessions.get(publicId) ?? null;
    }
    return {
      token: parsed.token,
      expiresAt: parsed.expiresAt,
      conversationId:
        typeof parsed.conversationId === "string"
          ? parsed.conversationId
          : null,
    };
  } catch {
    return memorySessions.get(publicId) ?? null;
  }
}

function writeStoredSession(publicId: string, session: StoredSession) {
  memorySessions.set(publicId, session);
  try {
    window.localStorage.setItem(storageKey(publicId), JSON.stringify(session));
  } catch {
    // Storage may be blocked inside private/cross-origin iframes.
  }
}

function isTokenFresh(session: StoredSession | null): session is StoredSession {
  if (!session?.token) return false;
  const expiresMs = Date.parse(session.expiresAt);
  return Number.isFinite(expiresMs) && expiresMs - Date.now() > 60_000;
}

function accentForeground(hex: string): string {
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.62 ? "#0f172a" : "#ffffff";
}

function messageTextFromItem(item: ConversationItem): string {
  if (!Array.isArray(item.content)) return "";
  return item.content
    .map((part) => (typeof part?.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n\n");
}

function createLocalId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function EmbedChatWidget({
  widget,
  mode,
}: {
  widget: PublicWidgetView;
  mode: "inline" | "floating";
}) {
  const t = useTranslations("embed");
  const [resolvedTheme, setResolvedTheme] = useState<"light" | "dark">(
    widget.theme === "dark" ? "dark" : "light",
  );
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(true);

  const sessionRef = useRef<StoredSession | null>(null);
  const activeResponseIdRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const listEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);

  useEffect(() => {
    if (widget.theme !== "auto") {
      setResolvedTheme(widget.theme);
      return;
    }
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => setResolvedTheme(media.matches ? "dark" : "light");
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [widget.theme]);

  useEffect(() => {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(
        {
          type: "toolplane:widget:ready",
          title: widget.title,
          ...(HEX_COLOR.test(widget.accentColor)
            ? { accentColor: widget.accentColor }
            : {}),
        },
        "*",
      );
    }
  }, [widget.title, widget.accentColor]);

  const scrollToBottom = useCallback(() => {
    listEndRef.current?.scrollIntoView({ block: "end" });
  }, []);

  useEffect(() => {
    void messages.length;
    void working;
    scrollToBottom();
  }, [messages, working, scrollToBottom]);

  const ensureSession = useCallback(
    async (forceRefresh = false): Promise<StoredSession> => {
      const current = sessionRef.current ?? readStoredSession(widget.publicId);
      if (!forceRefresh && isTokenFresh(current)) {
        sessionRef.current = current;
        return current;
      }
      const res = await fetch(
        `/api/embed/apps/${encodeURIComponent(widget.publicId)}/session`,
        {
          method: "POST",
          headers: current?.token
            ? { Authorization: `Bearer ${current.token}` }
            : undefined,
        },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as ApiErrorPayload;
        throw new Error(body.error?.code ?? "session_failed");
      }
      const data = (await res.json()) as { token: string; expires_at: string };
      const next: StoredSession = {
        token: data.token,
        expiresAt: data.expires_at,
        conversationId: current?.conversationId ?? null,
      };
      sessionRef.current = next;
      writeStoredSession(widget.publicId, next);
      return next;
    },
    [widget.publicId],
  );

  const errorMessageForCode = useCallback(
    (code?: string) => {
      if (code === "rate_limited" || code === "concurrency_limited")
        return t("errorRateLimited");
      if (code === "widget_not_found" || code === "app_disabled")
        return t("errorDisabled");
      if (code === "conversation_busy") return t("errorBusy");
      return t("errorGeneric");
    },
    [t],
  );

  useEffect(() => {
    let active = true;
    const restore = async () => {
      const stored = readStoredSession(widget.publicId);
      sessionRef.current = stored;
      if (!stored?.conversationId) {
        if (active) setRestoring(false);
        return;
      }
      try {
        const session = await ensureSession(false);
        const res = await fetch(
          `/api/embed/apps/${encodeURIComponent(widget.publicId)}/conversations/${encodeURIComponent(stored.conversationId)}/items`,
          {
            headers: { Authorization: `Bearer ${session.token}` },
          },
        );
        if (!active) return;
        if (res.status === 404) {
          const cleared: StoredSession = { ...session, conversationId: null };
          sessionRef.current = cleared;
          writeStoredSession(widget.publicId, cleared);
          return;
        }
        if (res.ok) {
          const data = (await res.json()) as { items?: ConversationItem[] };
          const restored = (data.items ?? []).flatMap((item): ChatMessage[] => {
            if (item.role !== "user" && item.role !== "assistant") return [];
            const text = messageTextFromItem(item);
            if (!text) return [];
            return [
              {
                id: item.id ?? createLocalId(item.role),
                role: item.role,
                text,
                status: "completed",
              },
            ];
          });
          setMessages(restored);
        }
      } catch {
        // Keep the widget usable even if prior history cannot be restored.
      } finally {
        if (active) setRestoring(false);
      }
    };
    void restore();
    return () => {
      active = false;
    };
  }, [widget.publicId, ensureSession]);

  const stopStream = useCallback(async () => {
    const responseId = activeResponseIdRef.current;
    abortRef.current?.abort();
    abortRef.current = null;
    activeResponseIdRef.current = null;
    setWorking(false);
    setSending(false);
    const session = sessionRef.current;
    if (responseId && session?.token) {
      await fetch(
        `/api/embed/apps/${encodeURIComponent(widget.publicId)}/responses/${encodeURIComponent(responseId)}/cancel`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${session.token}` },
        },
      ).catch(() => undefined);
    }
  }, [widget.publicId]);

  const sendMessage = useCallback(
    async (rawText: string) => {
      const text = rawText.trim();
      if (!text || sending) return;
      // Clear input synchronously before awaiting the network stream (TP-L029).
      setInput("");
      setError(null);
      setSending(true);
      setWorking(false);

      const userMsgId = createLocalId("user");
      const assistantMsgId = createLocalId("asst");
      setMessages((current) => [
        ...current,
        { id: userMsgId, role: "user", text, status: "completed" },
        {
          id: assistantMsgId,
          role: "assistant",
          text: "",
          status: "streaming",
        },
      ]);

      const controller = new AbortController();
      abortRef.current = controller;
      activeResponseIdRef.current = null;

      try {
        let session = await ensureSession(false);
        const execute = async (token: string) =>
          fetch(
            `/api/embed/apps/${encodeURIComponent(widget.publicId)}/responses`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                Authorization: `Bearer ${token}`,
              },
              body: JSON.stringify({
                input: text,
                conversation: session.conversationId,
              }),
              signal: controller.signal,
            },
          );

        let res = await execute(session.token);
        if (res.status === 401) {
          session = await ensureSession(true);
          res = await execute(session.token);
        }

        if (!res.ok || !res.body) {
          const body = (await res.json().catch(() => ({}))) as ApiErrorPayload;
          if (body.error?.code === "conversation_not_found") {
            const cleared: StoredSession = { ...session, conversationId: null };
            sessionRef.current = cleared;
            writeStoredSession(widget.publicId, cleared);
          }
          setError(errorMessageForCode(body.error?.code));
          setMessages((current) =>
            current.map((msg) =>
              msg.id === assistantMsgId ? { ...msg, status: "failed" } : msg,
            ),
          );
          return;
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let accumulated = "";
        let finalStatus: ChatMessage["status"] = "completed";

        const handleEvent = (dataText: string) => {
          if (!dataText || dataText === "[DONE]") return;
          let event: Record<string, unknown>;
          try {
            event = JSON.parse(dataText) as Record<string, unknown>;
          } catch {
            return;
          }
          const type = event.type;
          const response = event.response as
            | {
                id?: string;
                conversation?: { id?: string };
                status?: string;
              }
            | undefined;
          if (type === "response.created" && response) {
            if (typeof response.id === "string") {
              activeResponseIdRef.current = response.id;
            }
            const nextConversationId = response.conversation?.id;
            if (
              typeof nextConversationId === "string" &&
              nextConversationId !== session.conversationId
            ) {
              session = { ...session, conversationId: nextConversationId };
              sessionRef.current = session;
              writeStoredSession(widget.publicId, session);
            }
          } else if (type === "response.mcp_call.in_progress") {
            setWorking(true);
          } else if (
            type === "response.mcp_call.completed" ||
            type === "response.mcp_call.failed"
          ) {
            setWorking(false);
          } else if (
            type === "response.output_text.delta" &&
            typeof event.delta === "string"
          ) {
            setWorking(false);
            accumulated += event.delta;
            const snapshot = accumulated;
            setMessages((current) =>
              current.map((msg) =>
                msg.id === assistantMsgId
                  ? { ...msg, text: snapshot, status: "streaming" }
                  : msg,
              ),
            );
          } else if (
            type === "response.output_text.done" &&
            typeof event.text === "string"
          ) {
            accumulated = event.text;
            const snapshot = accumulated;
            setMessages((current) =>
              current.map((msg) =>
                msg.id === assistantMsgId ? { ...msg, text: snapshot } : msg,
              ),
            );
          } else if (type === "response.failed") {
            finalStatus = "failed";
            setWorking(false);
            setError(t("errorGeneric"));
          } else if (type === "response.incomplete") {
            finalStatus =
              response?.status === "cancelled" ? "cancelled" : "failed";
            setWorking(false);
          } else if (type === "response.completed") {
            finalStatus = "completed";
            setWorking(false);
          }
        };

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split("\n\n");
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            const lines = frame.split("\n");
            for (const line of lines) {
              if (line.startsWith("data:")) {
                handleEvent(line.slice(5).trim());
              }
            }
          }
        }
        if (buffer.trim()) {
          for (const line of buffer.split("\n")) {
            if (line.startsWith("data:")) {
              handleEvent(line.slice(5).trim());
            }
          }
        }

        setMessages((current) =>
          current.map((msg) =>
            msg.id === assistantMsgId ? { ...msg, status: finalStatus } : msg,
          ),
        );
      } catch (err) {
        if (controller.signal.aborted) {
          setMessages((current) =>
            current.map((msg) =>
              msg.id === assistantMsgId ? { ...msg, status: "cancelled" } : msg,
            ),
          );
          return;
        }
        const code = err instanceof Error ? err.message : undefined;
        setError(errorMessageForCode(code));
        setMessages((current) =>
          current.map((msg) =>
            msg.id === assistantMsgId ? { ...msg, status: "failed" } : msg,
          ),
        );
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          activeResponseIdRef.current = null;
          setWorking(false);
          setSending(false);
        }
      }
    },
    [sending, ensureSession, widget.publicId, errorMessageForCode, t],
  );

  const resetConversation = useCallback(() => {
    if (sending) void stopStream();
    const current = sessionRef.current ?? readStoredSession(widget.publicId);
    if (current) {
      const next: StoredSession = { ...current, conversationId: null };
      sessionRef.current = next;
      writeStoredSession(widget.publicId, next);
    }
    setMessages([]);
    setError(null);
    textareaRef.current?.focus();
  }, [sending, stopStream, widget.publicId]);

  const handleClose = useCallback(() => {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: "toolplane:widget:close" }, "*");
    }
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !composingRef.current &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      void sendMessage(input);
    }
  };

  const isDark = resolvedTheme === "dark";
  const accent = HEX_COLOR.test(widget.accentColor)
    ? widget.accentColor
    : isDark
      ? "#e2e8f0"
      : "#111827";
  const accentFg = accentForeground(accent);

  const themeVars: CSSProperties = isDark
    ? ({
        "--background": "#0f1115",
        "--foreground": "#f4f4f5",
        "--card": "#161920",
        "--card-foreground": "#f4f4f5",
        "--muted": "#1e222b",
        "--muted-foreground": "#9ca3af",
        "--border": "#2a2f3a",
        "--primary": accent,
        "--primary-foreground": accentFg,
        colorScheme: "dark",
      } as CSSProperties)
    : ({
        "--background": "#ffffff",
        "--foreground": "#111827",
        "--card": "#ffffff",
        "--card-foreground": "#111827",
        "--muted": "#f3f4f6",
        "--muted-foreground": "#6b7280",
        "--border": "#e5e7eb",
        "--primary": accent,
        "--primary-foreground": accentFg,
        colorScheme: "light",
      } as CSSProperties);

  const placeholder = widget.placeholder || t("inputPlaceholder");

  return (
    <div
      style={themeVars}
      className={cn(
        isDark ? "dark" : "light",
        "flex h-dvh flex-col overflow-hidden bg-[var(--background)] text-[var(--foreground)]",
      )}
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className="size-2.5 shrink-0 rounded-full"
            style={{ backgroundColor: accent }}
            aria-hidden
          />
          <h1 className="truncate text-sm font-semibold">{widget.title}</h1>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={resetConversation}
            aria-label={t("newConversation")}
            title={t("newConversation")}
            className="inline-flex size-8 items-center justify-center rounded-lg text-[var(--muted-foreground)] transition-colors hover:bg-[var(--muted)] hover:text-[var(--foreground)]"
          >
            <RotateCcw className="size-4" aria-hidden />
          </button>
          {mode === "floating" ? (
            <button
              type="button"
              onClick={handleClose}
              aria-label={t("close")}
              title={t("close")}
              className="inline-flex size-8 items-center justify-center rounded-lg text-[var(--muted-foreground)] transition-colors hover:bg-[var(--muted)] hover:text-[var(--foreground)]"
            >
              <X className="size-4" aria-hidden />
            </button>
          ) : null}
        </div>
      </header>

      <main className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {restoring ? (
          <div className="flex h-full items-center justify-center text-[var(--muted-foreground)]">
            <Loader2 className="size-4 animate-spin" aria-hidden />
          </div>
        ) : messages.length === 0 ? (
          <div className="flex h-full flex-col justify-center gap-4 py-6">
            {widget.welcomeMessage ? (
              <p className="text-sm leading-relaxed text-[var(--foreground)]">
                {widget.welcomeMessage}
              </p>
            ) : null}
            {widget.starterPrompts.length > 0 ? (
              <div className="flex flex-col items-start gap-2">
                {widget.starterPrompts.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    disabled={sending}
                    onClick={() => void sendMessage(prompt)}
                    className="rounded-xl border border-[var(--border)] bg-[var(--card)] px-3 py-2 text-left text-xs text-[var(--foreground)] transition-colors hover:bg-[var(--muted)]"
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : (
          <div className="space-y-4">
            {messages.map((message) =>
              message.role === "user" ? (
                <div key={message.id} className="flex justify-end">
                  <div
                    className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm px-3.5 py-2 text-sm leading-relaxed"
                    style={{
                      backgroundColor: accent,
                      color: accentFg,
                    }}
                  >
                    {message.text}
                  </div>
                </div>
              ) : (
                <div key={message.id} className="min-w-0">
                  {message.text ? (
                    <StreamingResponse
                      status={
                        message.status === "streaming"
                          ? "streaming"
                          : message.status === "failed"
                            ? "error"
                            : "complete"
                      }
                      showActions={false}
                      className="w-full text-sm leading-relaxed [&_a]:underline [&_code]:rounded [&_code]:bg-[var(--muted)] [&_code]:px-1 [&_code]:py-0.5 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:bg-[var(--muted)] [&_pre]:p-3"
                    >
                      <SafeStreamdown
                        assistant
                        mode={
                          message.status === "streaming"
                            ? "streaming"
                            : "static"
                        }
                        parseIncompleteMarkdown={message.status === "streaming"}
                        animated
                        isAnimating={false}
                        preserveSoftBreaks
                      >
                        {message.text}
                      </SafeStreamdown>
                    </StreamingResponse>
                  ) : message.status === "streaming" ? (
                    <div className="inline-flex items-center gap-2 text-xs text-[var(--muted-foreground)]">
                      <Loader2 className="size-3.5 animate-spin" aria-hidden />
                      <span>{t("working")}</span>
                    </div>
                  ) : null}
                  {message.status === "streaming" && working && message.text ? (
                    <div className="mt-1.5 inline-flex items-center gap-1.5 text-xs text-[var(--muted-foreground)]">
                      <Loader2 className="size-3 animate-spin" aria-hidden />
                      <span>{t("working")}</span>
                    </div>
                  ) : null}
                </div>
              ),
            )}
            <div ref={listEndRef} />
          </div>
        )}
      </main>

      {error ? (
        <div
          role="alert"
          className="mx-4 mb-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-500"
        >
          {error}
        </div>
      ) : null}

      <footer className="shrink-0 border-t border-[var(--border)] px-3 py-2.5">
        <form
          className="flex items-end gap-2 rounded-xl border border-[var(--border)] bg-[var(--card)] p-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            void sendMessage(input);
          }}
        >
          <textarea
            ref={textareaRef}
            rows={1}
            value={input}
            maxLength={8000}
            placeholder={placeholder}
            aria-label={placeholder}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={onKeyDown}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            className="max-h-28 min-h-9 min-w-0 flex-1 resize-none bg-transparent px-2 py-1.5 text-sm text-[var(--foreground)] placeholder:text-[var(--muted-foreground)] focus:outline-none"
          />
          {sending ? (
            <button
              type="button"
              onClick={() => void stopStream()}
              aria-label={t("stop")}
              title={t("stop")}
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border)] text-[var(--foreground)] transition-colors hover:bg-[var(--muted)]"
            >
              <Square className="size-3.5 fill-current" aria-hidden />
            </button>
          ) : (
            <button
              type="submit"
              disabled={!input.trim()}
              aria-label={t("send")}
              title={t("send")}
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg transition-opacity disabled:opacity-40"
              style={{
                backgroundColor: accent,
                color: accentFg,
              }}
            >
              <ArrowUp className="size-4" aria-hidden />
            </button>
          )}
        </form>
      </footer>
    </div>
  );
}
