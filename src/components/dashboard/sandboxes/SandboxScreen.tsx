"use client";

import { apiRequest } from "@/lib/client/api";
import { Switch } from "@/components/motion/switch";

import { Button } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import { FormSelect } from "@/components/ui/FormSelect";

import {
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslations } from "next-intl";
import {
  Keyboard,
  Loader2,
  Maximize2,
  Minimize2,
  Monitor,
  RefreshCw,
} from "lucide-react";

const VIRTUAL_KEYBOARD_PAD = "_".repeat(99);
const SPECIAL_KEYSYMS: Record<string, number> = {
  Backspace: 0xff08,
  Tab: 0xff09,
  Enter: 0xff0d,
  Escape: 0xff1b,
  Delete: 0xffff,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
};

function characterKeysym(character: string): number {
  if (character === "\n" || character === "\r") return SPECIAL_KEYSYMS.Enter;
  if (character === "\t") return SPECIAL_KEYSYMS.Tab;
  const codepoint = character.codePointAt(0) ?? 0;
  return codepoint <= 0xff ? codepoint : 0x01000000 | codepoint;
}

export type SandboxDisplay = {
  id: string;
  label: string;
  transport: "snapshot" | "rfb";
  control: boolean;
  width?: number | null;
  height?: number | null;
};

type RfbSession = {
  sessionId: string;
  viewerUrl?: string;
};

export function SandboxScreen({
  workspace,
  sandboxId,
  displays,
  running,
  compact = false,
  controlRequest = 0,
  releaseRequest = 0,
  sessionErrorFallback,
  onControlChange,
}: {
  workspace: string;
  sandboxId: string;
  displays: SandboxDisplay[];
  running: boolean;
  /** Hides redundant monitor title inside right-hand inspector panels. */
  compact?: boolean;
  controlRequest?: number;
  /** Each new non-zero value hands control back (view only). */
  releaseRequest?: number;
  /** Replaces the generic error for session refusals with this error code. */
  sessionErrorFallback?: (code: string) => ReactNode;
  /** Whether the viewer currently sends input; false again on unmount. */
  onControlChange?: (controlling: boolean) => void;
}) {
  const t = useTranslations("console.sandboxes");
  const errorT = useTranslations("errors");
  const [displayId, setDisplayId] = useState(displays[0]?.id ?? "");
  const [visible, setVisible] = useState(true);
  const [frame, setFrame] = useState(0);
  const [frameStatus, setFrameStatus] = useState<"loading" | "ready" | "error">(
    "loading",
  );
  const [rfbStatus, setRfbStatus] = useState<
    "idle" | "connecting" | "connected" | "credentials" | "error"
  >("idle");
  const [rfbAttempt, setRfbAttempt] = useState(0);
  const [rfbErrorCode, setRfbErrorCode] = useState<string | null>(null);
  const [viewOnly, setViewOnly] = useState(true);
  const [password, setPassword] = useState("");
  const [virtualKeyboardOpen, setVirtualKeyboardOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const sectionRef = useRef<HTMLElement>(null);
  const rfbTarget = useRef<HTMLDivElement>(null);
  const rfbClient = useRef<import("@novnc/novnc").default | null>(null);
  const rfbSessionId = useRef<string | null>(null);
  const rfbConnected = useRef(false);
  const lastControlRequest = useRef(0);
  const lastReleaseRequest = useRef(releaseRequest);
  const viewOnlyRef = useRef(viewOnly);
  const virtualKeyboard = useRef<HTMLTextAreaElement>(null);
  const virtualKeyboardValue = useRef(VIRTUAL_KEYBOARD_PAD);
  const display =
    displays.find((candidate) => candidate.id === displayId) ?? displays[0];
  const selectedDisplayId = display?.id;
  const displayTransport = display?.transport;
  const displayControl = display?.control;
  const apiBase = useMemo(
    () =>
      `/api/v1/workspaces/${encodeURIComponent(workspace)}/sandboxes/${encodeURIComponent(sandboxId)}/screen`,
    [sandboxId, workspace],
  );

  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== "hidden");
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);

  useEffect(() => {
    if (!display || display.transport === "rfb" || !running || !visible) return;
    if (frameStatus === "loading") return;
    const timer = window.setTimeout(() => {
      setFrameStatus("loading");
      setFrame(Date.now());
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [display, frameStatus, running, visible]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: The reconnect action must dispose and recreate the noVNC session even when its endpoint is unchanged.
  useEffect(() => {
    if (
      displayTransport !== "rfb" ||
      !selectedDisplayId ||
      !running ||
      !visible
    )
      return;
    const controller = new AbortController();
    let active = true;
    const statusTimer = window.setTimeout(() => {
      if (!active) return;
      setRfbErrorCode(null);
      setRfbStatus("connecting");
    }, 0);
    void (async () => {
      try {
        const response = await apiRequest(`${apiBase}/sessions`, {
          method: "POST",
          json: { displayId: selectedDisplayId },
          signal: controller.signal,
        });
        if (!response.ok) {
          if (active) setRfbErrorCode(response.code);
          throw new Error(String(response.status));
        }
        const session = response.data as RfbSession;
        if (!session.viewerUrl || !rfbTarget.current)
          throw new Error("missing viewer URL");
        const { default: RFB } = await import("@novnc/novnc");
        if (!active || !rfbTarget.current) return;
        const client = new RFB(rfbTarget.current, session.viewerUrl);
        rfbSessionId.current = session.sessionId;
        client.scaleViewport = true;
        client.viewOnly = viewOnlyRef.current;
        if (!client.viewOnly) client.focus();
        client.addEventListener("connect", () => {
          if (!active) return;
          rfbConnected.current = true;
          setRfbStatus("connected");
        });
        client.addEventListener("disconnect", () => {
          if (!active) return;
          rfbConnected.current = false;
          setRfbStatus("error");
        });
        client.addEventListener(
          "credentialsrequired",
          () => active && setRfbStatus("credentials"),
        );
        client.addEventListener(
          "securityfailure",
          () => active && setRfbStatus("error"),
        );
        rfbClient.current = client;
      } catch (error) {
        if (active && (error as { name?: string }).name !== "AbortError")
          setRfbStatus("error");
      }
    })();
    return () => {
      active = false;
      window.clearTimeout(statusTimer);
      controller.abort();
      rfbClient.current?.disconnect();
      rfbClient.current = null;
      rfbSessionId.current = null;
      rfbConnected.current = false;
    };
  }, [
    apiBase,
    selectedDisplayId,
    displayTransport,
    rfbAttempt,
    running,
    visible,
  ]);

  useEffect(() => {
    viewOnlyRef.current = viewOnly;
    if (viewOnly) virtualKeyboard.current?.blur();
    if (!rfbClient.current) return;
    rfbClient.current.viewOnly = viewOnly;
    if (!viewOnly) rfbClient.current.focus();
  }, [viewOnly]);

  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(
        Boolean(
          sectionRef.current &&
            document.fullscreenElement === sectionRef.current,
        ),
      );
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () =>
      document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, []);

  useEffect(() => {
    const sessionId = rfbSessionId.current;
    if (rfbStatus !== "connected" || !rfbConnected.current || !sessionId)
      return;
    void apiRequest(`${apiBase}/control`, {
      method: "POST",
      json: { sessionId, control: !viewOnly },
    }).catch(() => {
      // Control synchronization must not interrupt the viewer or show repeated toasts.
    });
  }, [apiBase, rfbStatus, viewOnly]);

  useEffect(() => {
    if (!controlRequest) {
      lastControlRequest.current = 0;
      return;
    }
    if (controlRequest === lastControlRequest.current || !displayControl)
      return;
    lastControlRequest.current = controlRequest;
    setViewOnly(false);
  }, [controlRequest, displayControl]);

  useEffect(() => {
    if (!releaseRequest || releaseRequest === lastReleaseRequest.current)
      return;
    lastReleaseRequest.current = releaseRequest;
    setViewOnly(true);
  }, [releaseRequest]);

  const reportedControl =
    displayControl === true &&
    !viewOnly &&
    running &&
    (displayTransport !== "rfb" || rfbStatus === "connected");
  const onControlChangeRef = useRef(onControlChange);
  onControlChangeRef.current = onControlChange;
  useEffect(() => {
    onControlChangeRef.current?.(reportedControl);
  }, [reportedControl]);
  useEffect(() => () => onControlChangeRef.current?.(false), []);

  const resetVirtualKeyboard = () => {
    if (!virtualKeyboard.current) return;
    virtualKeyboard.current.value = VIRTUAL_KEYBOARD_PAD;
    virtualKeyboard.current.setSelectionRange(
      VIRTUAL_KEYBOARD_PAD.length,
      VIRTUAL_KEYBOARD_PAD.length,
    );
    virtualKeyboardValue.current = VIRTUAL_KEYBOARD_PAD;
  };

  const handleVirtualKeyboardInput = (
    event: FormEvent<HTMLTextAreaElement>,
  ) => {
    const input = event.currentTarget;
    const next = input.value;
    const previous = virtualKeyboardValue.current;
    const nextLength = Math.max(
      input.selectionStart ?? next.length,
      next.length,
    );
    let common = 0;
    while (
      common < Math.min(previous.length, nextLength) &&
      previous[common] === next[common]
    )
      common += 1;
    const backspaces = [...previous.slice(common)].length;
    for (let index = 0; index < backspaces; index += 1) {
      rfbClient.current?.sendKey(SPECIAL_KEYSYMS.Backspace, "Backspace");
    }
    for (const character of next.slice(common, nextLength)) {
      rfbClient.current?.sendKey(characterKeysym(character));
    }
    if (nextLength > VIRTUAL_KEYBOARD_PAD.length * 2 || nextLength < 1) {
      resetVirtualKeyboard();
    } else {
      virtualKeyboardValue.current = next;
    }
  };

  const handleVirtualKeyboardKey = (
    event: KeyboardEvent<HTMLTextAreaElement>,
    down: boolean,
  ) => {
    const keysym = SPECIAL_KEYSYMS[event.key];
    if (!keysym) return;
    event.preventDefault();
    rfbClient.current?.sendKey(keysym, event.code || undefined, down);
  };

  if (!display) return null;
  const snapshot = display.transport !== "rfb";
  const frameUrl = `${apiBase}/frame?displayId=${encodeURIComponent(display.id)}&frame=${frame}`;
  const controlling = display.control && !viewOnly && running;
  const errorFallback =
    rfbStatus === "error" && rfbErrorCode
      ? sessionErrorFallback?.(rfbErrorCode)
      : null;

  return (
    <section
      ref={sectionRef}
      className={`flex h-full min-h-0 flex-col overflow-hidden bg-background ${controlling ? "ring-1 ring-inset ring-primary/40" : ""}`}
    >
      <header
        className={
          compact
            ? "flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3"
            : "flex min-h-14 shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-2"
        }
      >
        <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          {!compact || displays.length > 1 ? (
            <>
              <Monitor className="size-4 shrink-0 text-muted-foreground" />
              <span className="truncate text-sm font-semibold">
                {display.label}
              </span>
            </>
          ) : null}
          {display.width && display.height ? (
            <span className="font-mono text-xs font-normal text-muted-foreground">
              {display.width}×{display.height}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          {displays.length > 1 ? (
            <FormSelect
              value={display.id}
              onValueChange={(value) => {
                setDisplayId(value);
                setFrameStatus("loading");
                setRfbStatus("idle");
                setViewOnly(true);
                setPassword("");
              }}
              label={t("selectDisplay")}
              options={[
                ...displays.map((candidate) => ({
                  value: candidate.id,
                  label: candidate.label,
                })),
              ]}
            />
          ) : null}
          {snapshot ? (
            <Button
              type="button"
              onClick={() => {
                setFrameStatus("loading");
                setFrame(Date.now());
              }}
              disabled={!running || !visible}
              variant="ghost"
              size="icon"
              title={t("refreshScreen")}
              aria-label={t("refreshScreen")}
            >
              <RefreshCw className="size-3.5" />
            </Button>
          ) : display.control ? (
            <div className="flex items-center gap-2">
              {rfbStatus === "connected" && !viewOnly ? (
                <Button
                  type="button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    if (virtualKeyboardOpen) virtualKeyboard.current?.blur();
                    else {
                      resetVirtualKeyboard();
                      virtualKeyboard.current?.focus();
                    }
                  }}
                  aria-label={t("virtualKeyboard")}
                  aria-pressed={virtualKeyboardOpen}
                  title={t("virtualKeyboard")}
                  variant="ghost"
                  size="icon"
                >
                  <Keyboard className="size-4" />
                </Button>
              ) : null}
              <Switch
                checked={!viewOnly}
                onCheckedChange={(checked) => setViewOnly(!checked)}
                label={t("controlScreen")}
              />
            </div>
          ) : null}
          <Button
            type="button"
            onClick={() => {
              const el = sectionRef.current;
              if (!el) return;
              if (document.fullscreenElement === el) {
                void document.exitFullscreen?.();
              } else {
                void el.requestFullscreen?.();
              }
            }}
            variant="ghost"
            size="icon"
            title={isFullscreen ? t("exitFullscreen") : t("fullscreen")}
            aria-label={isFullscreen ? t("exitFullscreen") : t("fullscreen")}
          >
            {isFullscreen ? (
              <Minimize2 className="size-3.5" />
            ) : (
              <Maximize2 className="size-3.5" />
            )}
          </Button>
        </div>
      </header>

      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto bg-background p-2">
        {!running ? (
          <p className="text-sm text-muted-foreground">
            {t("startTheSandboxToViewScreen")}
          </p>
        ) : !visible ? (
          <p className="text-sm text-muted-foreground">{t("screenPaused")}</p>
        ) : snapshot ? (
          <>
            {/* biome-ignore lint/performance/noImgElement: Authenticated live snapshots have unknown dimensions and require native per-frame load/error events. */}
            <img
              src={frameUrl}
              alt={t("screenImageAlt", { display: display.label })}
              onLoad={() => setFrameStatus("ready")}
              onError={() => setFrameStatus("error")}
              className="max-h-full max-w-full object-contain"
            />
            {frameStatus === "loading" ? (
              <Loader2
                aria-label={t("loadingScreen")}
                className="absolute size-6 animate-spin text-muted-foreground"
              />
            ) : null}
            {frameStatus === "error" ? (
              <p role="alert" className="text-sm text-destructive">
                {t("screenUnavailable")}
              </p>
            ) : null}
          </>
        ) : (
          <>
            <div
              ref={rfbTarget}
              data-testid="rfb-target"
              role="application"
              tabIndex={display.control && !viewOnly ? 0 : -1}
              aria-label={t("screenImageAlt", { display: display.label })}
              onMouseDownCapture={(event) => {
                if (virtualKeyboardOpen) event.preventDefault();
              }}
              onFocus={() => {
                if (!virtualKeyboardOpen) rfbClient.current?.focus();
              }}
              className="h-full w-full overflow-hidden focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border"
            />
            <textarea
              ref={virtualKeyboard}
              defaultValue={VIRTUAL_KEYBOARD_PAD}
              aria-label={t("virtualKeyboardInput")}
              autoCapitalize="off"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              tabIndex={-1}
              onInput={handleVirtualKeyboardInput}
              onKeyDown={(event) => handleVirtualKeyboardKey(event, true)}
              onKeyUp={(event) => handleVirtualKeyboardKey(event, false)}
              onFocus={() => {
                setVirtualKeyboardOpen(true);
                if (rfbClient.current) rfbClient.current.focusOnClick = false;
              }}
              onBlur={() => {
                resetVirtualKeyboard();
                setVirtualKeyboardOpen(false);
                if (rfbClient.current) rfbClient.current.focusOnClick = true;
              }}
              className="absolute -left-10 -z-10 h-px w-px resize-none border-0 bg-border text-foreground"
            />
            {rfbStatus === "idle" || rfbStatus === "connecting" ? (
              <Loader2
                aria-label={t("loadingScreen")}
                className="absolute size-6 animate-spin text-muted-foreground"
              />
            ) : null}
            {rfbStatus === "credentials" ? (
              <form
                className="absolute flex max-w-sm items-end gap-2 rounded-xl border border-border bg-background p-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  rfbClient.current?.sendCredentials({ password });
                  setPassword("");
                  setRfbStatus("connecting");
                }}
              >
                <div className="grid gap-1 text-xs text-muted-foreground">
                  <Input
                    label={t("vncPassword")}
                    type="password"
                    value={password}
                    onChange={(value) => setPassword(value)}
                    autoComplete="new-password"
                  />
                </div>
                <Button type="submit" variant="primary" size="sm">
                  {t("connectScreen")}
                </Button>
              </form>
            ) : null}
            {errorFallback ? (
              errorFallback
            ) : rfbStatus === "error" ? (
              <div className="absolute flex items-center gap-3 rounded-xl border border-border bg-background px-3 py-2 text-sm text-muted-foreground">
                <p role="alert">{t("screenUnavailable")}</p>
                <Button
                  type="button"
                  onClick={() => {
                    setPassword("");
                    setRfbStatus("connecting");
                    setRfbAttempt((attempt) => attempt + 1);
                  }}
                  variant="secondary"
                  size="sm"
                >
                  <RefreshCw className="size-3.5" />
                  {errorT("tryAgain")}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
