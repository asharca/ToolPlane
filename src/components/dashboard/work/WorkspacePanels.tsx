"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useTranslations } from "next-intl";
import {
  AppWindow,
  Boxes,
  ChevronsLeftRight,
  FileText,
  Folder,
  Monitor,
  ScreenShare,
  TerminalSquare,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/motion/button";
import {
  CenterMorphModal,
  CenterMorphModalContent,
} from "@/components/motion/center-morph-modal";
import {
  formatByteSize,
  loadConversationArtifactBlob,
} from "@/components/dashboard/ConversationComposer";
import {
  FilePreviewBody,
  FileVisualTile,
} from "@/components/dashboard/FilePreviewDialog";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { SandboxConsole } from "@/components/dashboard/sandboxes/SandboxConsole";
import {
  SandboxScreen,
  type SandboxDisplay,
} from "@/components/dashboard/sandboxes/SandboxScreen";
import { apiRequest } from "@/lib/client/api";
import { fileVisualMeta, previewType } from "@/lib/file-preview";
import type { SessionArtifactItem } from "./ArtifactInspectorContext";
import {
  ComputerPanelBody,
  ComputerPowerSwitch,
  useAgentComputer,
  type AgentComputerControl,
} from "./ComputerPanel";
import {
  DesktopPowerSwitch,
  useAgentDesktop,
  type AgentDesktopControl,
  type DesktopActivity,
} from "./DesktopSwitch";
import type { WorkItem, WorkPanel } from "./work-types";

const EMPTY_SANDBOX_DISPLAYS: SandboxDisplay[] = [];
const EMPTY_ARTIFACTS: readonly SessionArtifactItem[] = [];
const DESKTOP_PANEL_QUERY = "(min-width: 1280px)";
const DESKTOP_DISPLAY_POLL_MS = 3000;
/** About two minutes for a restarted sandbox to bring up its desktop. */
const DESKTOP_DISPLAY_POLL_LIMIT = 40;

type ControlSandbox = WorkItem["sandbox"];
const IDLE_DESKTOP_ACTIVITY: DesktopActivity = {
  aiActive: false,
  aiActing: false,
};

export type WorkspacePanelsState = {
  desktopPanel: WorkPanel | null;
  mobilePanel: WorkPanel | null;
  closeDesktopPanel: () => void;
  closeMobilePanel: () => void;
  artifacts: readonly SessionArtifactItem[];
  transientArtifactId: string | null;
  selectedArtifactId: string | null;
  selectArtifact: (id: string) => void;
  openArtifact: (artifact: SessionArtifactItem) => boolean;
  closeArtifact: (id: string) => void;
  displays: SandboxDisplay[];
  hasScreen: boolean;
  /** Increments ask the open screen to take control; 0 only shows it. */
  controlRequest: number;
  screenReleaseRequest: number;
  openScreen: () => void;
  openTakeoverScreen: (requestId: string) => void;
  releaseScreenControl: () => void;
  togglePanel: (panel: WorkPanel) => void;
  /** The Agent's dedicated computer switch, shown when `computer.visible`. */
  computer: AgentComputerControl;
  /** The desktop image switch, shown in the screen panel when `desktop.visible`. */
  desktop: AgentDesktopControl;
  /** An open files, terminal or browser panel is starting its idle session sandbox. */
  sandboxWake: "starting" | "failed" | null;
  /** A desktop switch is waiting for the session sandbox to restart. */
  desktopRestarting: boolean;
} & DesktopActivity;

/**
 * Which workspace panel (artifacts, files, terminal, screen, computer) is open,
 * and the screen's displays. Screen control requests are scoped to the composer
 * identity, so a request from one conversation never opens control in another.
 */
export function useWorkspacePanels({
  slug,
  agentId = null,
  desktopAgentId = null,
  conversationId = null,
  draftConversationId = null,
  desktopRevision,
  refreshSession,
  refreshSandbox,
  desktopActivity = IDLE_DESKTOP_ACTIVITY,
  controlSandbox,
  sandboxApiBase,
  composerScope,
  sessionScope = composerScope,
  artifacts: sessionArtifacts = EMPTY_ARTIFACTS,
}: {
  slug: string;
  /** Agent whose dedicated computer the panel switches; null hides it. */
  agentId?: string | null;
  /** Executable Agent of the session whose desktop the screen panel switches; null hides it. */
  desktopAgentId?: string | null;
  /** Conversation moved onto the switched revision; null before the first message. */
  conversationId?: string | null;
  /** The new session's prewarmed draft, whose browser shows before the first message. */
  draftConversationId?: string | null;
  /** Agent and session revision identity; a change reloads the desktop state. */
  desktopRevision?: string;
  /** Reloads the page data (Agent revision, session) after a desktop switch. */
  refreshSession?: () => void;
  /** Reloads only the session record, polled while its sandbox restarts. */
  refreshSandbox?: () => void;
  /** Whether the live turn is using desktop tools. */
  desktopActivity?: DesktopActivity;
  controlSandbox: ControlSandbox;
  /** The session's `…/sandbox` API; given only when the viewer may start its sandbox. */
  sandboxApiBase?: string;
  composerScope: string;
  /** Session-only key so open panels bind to the active conversation and close when switching sessions. */
  sessionScope?: string;
  artifacts?: readonly SessionArtifactItem[];
}): WorkspacePanelsState {
  const [desktopPanelsByScope, setDesktopPanelsByScope] = useState<
    Record<string, WorkPanel | null>
  >({});
  const [mobilePanelState, setMobilePanelState] = useState<{
    scope: string;
    panel: WorkPanel | null;
  }>({ scope: sessionScope, panel: null });
  const desktopPanel = desktopPanelsByScope[sessionScope] ?? null;
  const mobilePanel =
    mobilePanelState.scope === sessionScope ? mobilePanelState.panel : null;
  const computer = useAgentComputer(
    slug,
    agentId,
    desktopPanel === "computer" || mobilePanel === "computer",
  );
  const [screenReload, setScreenReload] = useState(0);
  const [desktopSwitchPending, setDesktopSwitchPending] = useState<{
    scope: string;
    pending: boolean;
  }>({ scope: sessionScope, pending: false });
  const desktop = useAgentDesktop({
    slug,
    agentId: desktopAgentId,
    conversationId,
    revision: desktopRevision,
    onChanged: () => {
      setDesktopSwitchPending({ scope: sessionScope, pending: true });
      setScreenReload((current) => current + 1);
      refreshSession?.();
    },
  });

  const setDesktopPanelForSession = useCallback(
    (
      next:
        | WorkPanel
        | null
        | ((current: WorkPanel | null) => WorkPanel | null),
    ) => {
      setDesktopPanelsByScope((prev) => {
        const current = prev[sessionScope] ?? null;
        const resolved = typeof next === "function" ? next(current) : next;
        if (current === resolved) return prev;
        return { ...prev, [sessionScope]: resolved };
      });
    },
    [sessionScope],
  );

  const setMobilePanelForSession = useCallback(
    (
      next:
        | WorkPanel
        | null
        | ((current: WorkPanel | null) => WorkPanel | null),
    ) => {
      setMobilePanelState((prev) => {
        const current = prev.scope === sessionScope ? prev.panel : null;
        const resolved = typeof next === "function" ? next(current) : next;
        if (prev.scope === sessionScope && current === resolved) return prev;
        return { scope: sessionScope, panel: resolved };
      });
    },
    [sessionScope],
  );

  const [selectedArtifactState, setSelectedArtifactState] = useState<{
    scope: string;
    id: string | null;
    transient?: SessionArtifactItem;
  }>({ scope: sessionScope, id: null });
  const [screenDisplays, setScreenDisplays] = useState<{
    key: string;
    displays: SandboxDisplay[];
  }>({ key: "", displays: EMPTY_SANDBOX_DISPLAYS });
  const [screenControlRequest, setScreenControlRequest] = useState({
    scope: "",
    value: 0,
  });
  const [screenReleaseRequest, setScreenReleaseRequest] = useState(0);
  const seenTakeoverRequests = useRef(new Set<string>());
  const screenSandboxId = controlSandbox?.id;
  const screenRunning = controlSandbox?.running === true;
  const screenKey = `${slug}:${screenSandboxId}`;
  const displays =
    screenRunning && screenDisplays.key === screenKey
      ? screenDisplays.displays
      : EMPTY_SANDBOX_DISPLAYS;
  // A session switched off the desktop keeps its last displays until the restart lands.
  const hasScreen =
    displays.length > 0 && !(desktop.visible && !desktop.checked);
  const controlRequest =
    screenControlRequest.scope === composerScope
      ? screenControlRequest.value
      : 0;
  // Opening files, terminal or the browser wakes a session sandbox that idled
  // out, through the same start path a turn uses; nothing else starts it.
  const openPanel = desktopPanel ?? mobilePanel;
  const wakeKey =
    sandboxApiBase &&
    !controlSandbox?.running &&
    ((controlSandbox &&
      !controlSandbox.readOnly &&
      (openPanel === "files" || openPanel === "terminal")) ||
      (openPanel === "screen" && desktop.checked))
      ? `${sandboxApiBase}:${controlSandbox?.id ?? "pending"}`
      : null;
  const [wake, setWake] = useState<{
    key: string;
    state: "starting" | "failed";
  } | null>(null);
  const sandboxWake = wakeKey && wake?.key === wakeKey ? wake.state : null;
  const refreshSandboxRef = useRef(refreshSandbox);
  refreshSandboxRef.current = refreshSandbox;
  useEffect(() => {
    if (!wakeKey || !sandboxApiBase) {
      setWake(null);
      return;
    }
    if (wake?.key === wakeKey) return;
    setWake({ key: wakeKey, state: "starting" });
    void apiRequest(`${sandboxApiBase}/wake`, { method: "POST" }).then(
      (result) => {
        if (!result.ok) {
          setWake((current) =>
            current?.key === wakeKey
              ? { ...current, state: "failed" }
              : current,
          );
          return;
        }
        refreshSandboxRef.current?.();
      },
    );
  }, [wakeKey, sandboxApiBase, wake?.key]);
  const desktopSwitched =
    desktopSwitchPending.scope === sessionScope &&
    desktopSwitchPending.pending &&
    !hasScreen;
  const sandboxStarting =
    sandboxWake === "starting" ||
    ["copying", "provisioning"].includes(controlSandbox?.status ?? "");
  const awaitingDesktop =
    desktop.visible &&
    desktop.checked &&
    !hasScreen &&
    (conversationId ?? draftConversationId) !== null &&
    (desktopSwitched ||
      sandboxStarting ||
      (screenRunning && openPanel === "screen") ||
      // The draft binds its sandbox shortly after the prewarm returns.
      (!screenSandboxId && openPanel === "screen"));
  const displayPollKey = awaitingDesktop
    ? `${screenKey}:${conversationId ?? draftConversationId}:${screenReload}`
    : "";
  const [displayPoll, setDisplayPoll] = useState({ key: "", tick: 0 });
  const displayPollTick =
    displayPoll.key === displayPollKey ? displayPoll.tick : 0;

  useEffect(() => {
    if (!displayPollKey || displayPollTick >= DESKTOP_DISPLAY_POLL_LIMIT)
      return;
    const timer = window.setTimeout(() => {
      setDisplayPoll({ key: displayPollKey, tick: displayPollTick + 1 });
      // A restarting sandbox reports running again only through fresh session data.
      if (!screenRunning) refreshSandboxRef.current?.();
    }, DESKTOP_DISPLAY_POLL_MS);
    return () => window.clearTimeout(timer);
  }, [displayPollKey, displayPollTick, screenRunning]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: A desktop switch or poll tick refetches the same sandbox.
  useEffect(() => {
    if (!screenSandboxId || !screenRunning) {
      setScreenDisplays({ key: screenKey, displays: EMPTY_SANDBOX_DISPLAYS });
      return;
    }
    const controller = new AbortController();
    void apiRequest<{ displays?: unknown }>(
      `/api/v1/workspaces/${encodeURIComponent(slug)}/sandboxes/${encodeURIComponent(screenSandboxId)}/screen`,
      { cache: "no-store", signal: controller.signal },
    ).then((result) => {
      if (controller.signal.aborted) return;
      setScreenDisplays({
        key: screenKey,
        displays:
          result.ok && Array.isArray(result.data?.displays)
            ? (result.data.displays as SandboxDisplay[])
            : EMPTY_SANDBOX_DISPLAYS,
      });
    });
    return () => controller.abort();
  }, [
    screenSandboxId,
    screenRunning,
    screenKey,
    slug,
    screenReload,
    displayPollTick,
  ]);

  const openScreen = useCallback(() => {
    if (!hasScreen) return;
    if (window.matchMedia(DESKTOP_PANEL_QUERY).matches) {
      setMobilePanelForSession(null);
      setDesktopPanelForSession("screen");
    } else {
      setDesktopPanelForSession(null);
      setMobilePanelForSession("screen");
    }
    setScreenControlRequest((current) => ({
      scope: composerScope,
      value: current.scope === composerScope ? current.value + 1 : 1,
    }));
  }, [
    hasScreen,
    composerScope,
    setDesktopPanelForSession,
    setMobilePanelForSession,
  ]);

  const openTakeoverScreen = useCallback(
    (id: string) => {
      if (!hasScreen || !window.matchMedia(DESKTOP_PANEL_QUERY).matches) return;
      const key = `${composerScope}:${id}`;
      if (seenTakeoverRequests.current.has(key)) return;
      seenTakeoverRequests.current.add(key);
      setScreenControlRequest({ scope: composerScope, value: 0 });
      setMobilePanelForSession(null);
      setDesktopPanelForSession("screen");
    },
    [
      hasScreen,
      composerScope,
      setDesktopPanelForSession,
      setMobilePanelForSession,
    ],
  );
  const releaseScreenControl = useCallback(
    () => setScreenReleaseRequest((current) => current + 1),
    [],
  );

  const previewableArtifacts = sessionArtifacts.filter(
    (item) => previewType(item.name, item.mimeType).kind !== "archive",
  );
  const transientArtifact =
    selectedArtifactState.scope === sessionScope &&
    selectedArtifactState.transient &&
    previewType(
      selectedArtifactState.transient.name,
      selectedArtifactState.transient.mimeType,
    ).kind !== "archive"
      ? selectedArtifactState.transient
      : undefined;
  const artifacts =
    transientArtifact &&
    !previewableArtifacts.some((item) => item.id === transientArtifact.id)
      ? [...previewableArtifacts, transientArtifact]
      : previewableArtifacts;
  const scopedSelectedId =
    selectedArtifactState.scope === sessionScope
      ? selectedArtifactState.id
      : null;
  const selectedArtifactId =
    scopedSelectedId && artifacts.some((item) => item.id === scopedSelectedId)
      ? scopedSelectedId
      : (artifacts.at(-1)?.id ?? null);

  const selectArtifact = useCallback(
    (id: string) => {
      setSelectedArtifactState((current) => ({
        scope: sessionScope,
        id,
        transient:
          current.scope === sessionScope ? current.transient : undefined,
      }));
    },
    [sessionScope],
  );

  const openArtifact = useCallback(
    (artifact: SessionArtifactItem) => {
      if (
        typeof window.matchMedia !== "function" ||
        !window.matchMedia(DESKTOP_PANEL_QUERY).matches
      ) {
        return false;
      }
      setSelectedArtifactState({
        scope: sessionScope,
        id: artifact.id,
        transient: artifact,
      });
      setMobilePanelForSession(null);
      setDesktopPanelForSession("artifacts");
      return true;
    },
    [sessionScope, setDesktopPanelForSession, setMobilePanelForSession],
  );

  const clearTransientArtifact = useCallback(() => {
    setSelectedArtifactState((current) =>
      current.scope === sessionScope && current.transient
        ? { ...current, transient: undefined }
        : current,
    );
  }, [sessionScope]);

  const closeDesktopPanel = useCallback(() => {
    clearTransientArtifact();
    setDesktopPanelForSession(null);
  }, [clearTransientArtifact, setDesktopPanelForSession]);

  const closeMobilePanel = useCallback(() => {
    clearTransientArtifact();
    setMobilePanelForSession(null);
  }, [clearTransientArtifact, setMobilePanelForSession]);

  const closeArtifact = useCallback(
    (id: string) => {
      const removingTransient = transientArtifact?.id === id;
      const remainingCount = removingTransient
        ? previewableArtifacts.length
        : artifacts.length;
      if (removingTransient) {
        setSelectedArtifactState((current) =>
          current.scope === sessionScope
            ? {
                scope: sessionScope,
                id: current.id === id ? null : current.id,
              }
            : current,
        );
      }
      if (remainingCount <= 0 || (!removingTransient && remainingCount <= 1)) {
        clearTransientArtifact();
        setDesktopPanelForSession((current) =>
          current === "artifacts" ? null : current,
        );
        setMobilePanelForSession((current) =>
          current === "artifacts" ? null : current,
        );
      }
    },
    [
      transientArtifact?.id,
      previewableArtifacts.length,
      artifacts.length,
      sessionScope,
      clearTransientArtifact,
      setDesktopPanelForSession,
      setMobilePanelForSession,
    ],
  );

  function togglePanel(panel: WorkPanel) {
    if (panel === "screen") {
      setScreenControlRequest({ scope: composerScope, value: 0 });
    }
    if (
      typeof window.matchMedia === "function" &&
      window.matchMedia(DESKTOP_PANEL_QUERY).matches
    ) {
      if (panel === "screen") setMobilePanelForSession(null);
      if (desktopPanel === panel && panel === "artifacts")
        clearTransientArtifact();
      setDesktopPanelForSession((current) =>
        current === panel ? null : panel,
      );
      return;
    }
    if (panel === "screen") setDesktopPanelForSession(null);
    if (mobilePanel === panel && panel === "artifacts")
      clearTransientArtifact();
    setMobilePanelForSession((current) => (current === panel ? null : panel));
  }

  return {
    desktopPanel,
    mobilePanel,
    closeDesktopPanel,
    closeMobilePanel,
    artifacts,
    transientArtifactId: transientArtifact?.id ?? null,
    selectedArtifactId,
    selectArtifact,
    openArtifact,
    closeArtifact,
    displays,
    hasScreen,
    controlRequest,
    screenReleaseRequest,
    openScreen,
    openTakeoverScreen,
    releaseScreenControl,
    togglePanel,
    computer,
    desktop,
    sandboxWake,
    desktopRestarting: desktopSwitched,
    aiActive: desktopActivity.aiActive,
    aiActing: desktopActivity.aiActing,
  };
}

/** Pulsing marker shown while the AI uses the desktop. */
function AiActivityDot({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn("pointer-events-none relative flex size-2", className)}
    >
      <span className="absolute inline-flex size-full animate-ping rounded-full bg-primary opacity-75" />
      <span className="relative inline-flex size-2 rounded-full bg-primary" />
    </span>
  );
}

/** Header buttons that open the conversation's workspace panels. */
export function WorkspacePanelToggles({
  panels,
  readOnly,
  hasSandbox = true,
}: {
  panels: WorkspacePanelsState;
  readOnly: boolean;
  hasSandbox?: boolean;
}) {
  const t = useTranslations("console.work");
  const tSandboxes = useTranslations("console.sandboxes");
  const tAgents = useTranslations("console.agents");
  const showArtifacts =
    panels.artifacts.length > 0 ||
    panels.desktopPanel === "artifacts" ||
    panels.mobilePanel === "artifacts";
  const showComputer = panels.computer.visible;
  const showScreen = (hasSandbox && panels.hasScreen) || panels.desktop.visible;
  const browserBusy = panels.desktop.visible && panels.aiActive;
  const screenLabel = panels.desktop.visible
    ? tAgents(browserBusy ? "desktop.aiUsing" : "builtinFeatures.desktop.name")
    : tSandboxes("screen");
  if (!showArtifacts && !hasSandbox && !showComputer && !showScreen)
    return null;
  const activeButtonClass = (active: boolean) =>
    cn(
      "size-7 rounded-md transition-colors",
      active
        ? "bg-background text-foreground shadow-xs hover:bg-background"
        : "text-muted-foreground hover:text-foreground",
    );
  return (
    <div className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-muted/60 p-0.5">
      {showArtifacts ? (
        <Button
          type="button"
          onClick={() => panels.togglePanel("artifacts")}
          aria-label={t("artifacts")}
          title={t("artifacts")}
          aria-pressed={panels.desktopPanel === "artifacts"}
          variant="ghost"
          size={panels.artifacts.length > 0 ? "sm" : "icon"}
          className={cn(
            panels.artifacts.length > 0
              ? "h-7 gap-1 rounded-md px-2 text-xs transition-colors"
              : "size-7 rounded-md transition-colors",
            panels.desktopPanel === "artifacts"
              ? "bg-background font-medium text-foreground shadow-xs hover:bg-background"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <FileText className="size-3.5 shrink-0" />
          {panels.artifacts.length > 0 ? (
            <span className="tabular-nums">{panels.artifacts.length}</span>
          ) : null}
        </Button>
      ) : null}
      {hasSandbox ? (
        <>
          <Button
            type="button"
            onClick={() => panels.togglePanel("files")}
            aria-label={t("sandboxFiles")}
            title={t("sandboxFiles")}
            aria-pressed={panels.desktopPanel === "files"}
            variant="ghost"
            size="icon"
            className={activeButtonClass(panels.desktopPanel === "files")}
          >
            <Folder className="size-4" />
          </Button>
          <Button
            type="button"
            disabled={readOnly}
            onClick={() => panels.togglePanel("terminal")}
            aria-label={tSandboxes("terminal")}
            title={tSandboxes("terminal")}
            aria-pressed={panels.desktopPanel === "terminal"}
            variant="ghost"
            size="icon"
            className={activeButtonClass(panels.desktopPanel === "terminal")}
          >
            <TerminalSquare className="size-4" />
          </Button>
        </>
      ) : null}
      {showScreen ? (
        <Button
          type="button"
          onClick={() => panels.togglePanel("screen")}
          aria-label={screenLabel}
          title={screenLabel}
          aria-pressed={
            panels.desktopPanel === "screen" || panels.mobilePanel === "screen"
          }
          variant="ghost"
          size="icon"
          className={cn(
            "relative",
            activeButtonClass(
              panels.desktopPanel === "screen" ||
                panels.mobilePanel === "screen",
            ),
          )}
        >
          {panels.desktop.visible ? (
            <AppWindow className="size-4" />
          ) : (
            <ScreenShare className="size-4" />
          )}
          {browserBusy ? (
            <AiActivityDot className="absolute top-0.5 right-0.5" />
          ) : null}
        </Button>
      ) : null}
      {showComputer ? (
        <Button
          type="button"
          onClick={() => panels.togglePanel("computer")}
          aria-label={tAgents("computerTitle")}
          title={tAgents("computerTitle")}
          aria-pressed={panels.desktopPanel === "computer"}
          variant="ghost"
          size="icon"
          className={activeButtonClass(panels.desktopPanel === "computer")}
        >
          <Monitor className="size-4" />
        </Button>
      ) : null}
    </div>
  );
}

type PanelWorkspace = {
  slug: string;
  /** Conversation or Work session that owns the workspace directory. */
  sessionKey: string;
  hasSandbox?: boolean;
  sandbox: ControlSandbox;
  pending: boolean;
  readOnly: boolean;
  initialPath: string;
  rpcApiBase?: string;
  terminalApiBase?: string;
  unavailableLabel: string;
};

function ArtifactSelectorStrip({
  panels,
  className,
}: {
  panels: WorkspacePanelsState;
  className?: string;
}) {
  const t = useTranslations("console.work");
  const {
    artifacts,
    transientArtifactId,
    selectedArtifactId,
    selectArtifact,
    closeArtifact,
  } = panels;
  const activeId = selectedArtifactId ?? artifacts.at(-1)?.id ?? null;
  if (artifacts.length <= 1) return null;
  return (
    <div
      role="listbox"
      aria-label={t("artifacts")}
      className={cn(
        "flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        className,
      )}
    >
      {artifacts.map((item) => {
        const selected = item.id === activeId;
        const dismissible = item.id === transientArtifactId;
        return (
          <div
            key={item.id}
            className={cn(
              "inline-flex max-w-52 shrink-0 items-center rounded-md border transition-colors",
              selected
                ? "border-border/80 bg-background text-foreground shadow-2xs"
                : "border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
            )}
          >
            <button
              type="button"
              role="option"
              aria-selected={selected}
              onClick={() => selectArtifact(item.id)}
              title={
                item.producer ? `${item.name} · ${item.producer}` : item.name
              }
              className={cn(
                "flex min-w-0 items-center gap-1.5 py-1 pl-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring",
                dismissible ? "pr-1" : "pr-2",
                selected && "font-medium",
              )}
            >
              <FileVisualTile
                name={item.name}
                mimeType={item.mimeType}
                size="sm"
                className="size-4 rounded"
              />
              <span className="truncate">{item.name}</span>
            </button>
            {dismissible ? (
              <button
                type="button"
                aria-label={t("closeWorkspace")}
                title={t("closeWorkspace")}
                onClick={() => closeArtifact(item.id)}
                className="mr-1 inline-flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="size-2.5" />
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function ArtifactsPanelBody({
  panels,
  showFileTabs = true,
  hideTitle = false,
}: {
  panels: WorkspacePanelsState;
  showFileTabs?: boolean;
  hideTitle?: boolean;
}) {
  const t = useTranslations("console.work");
  const previewT = useTranslations("filePreview");
  const { artifacts, selectedArtifactId } = panels;
  const active =
    artifacts.find((item) => item.id === selectedArtifactId) ??
    artifacts.at(-1) ??
    null;
  const unavailable = previewT("unavailable");
  const load = useCallback(
    (signal: AbortSignal) =>
      active
        ? loadConversationArtifactBlob({
            url: active.url,
            textContent: active.textContent,
            mimeType: active.mimeType,
            unavailableMessage: unavailable,
            signal,
          })
        : Promise.reject(new Error(unavailable)),
    [active, unavailable],
  );
  if (!active) {
    return (
      <div className="flex h-full items-center justify-center px-6 text-sm text-muted-foreground">
        <FileText className="mr-2 size-4 shrink-0" />
        {t("noArtifacts")}
      </div>
    );
  }
  return (
    <div
      data-ui="workspace-artifacts-panel"
      className="flex h-full min-h-0 flex-col overflow-hidden"
    >
      {showFileTabs && artifacts.length > 1 ? (
        <ArtifactSelectorStrip
          panels={panels}
          className="shrink-0 border-b border-border/70 bg-muted/10 px-2.5 py-1.5"
        />
      ) : null}
      <div className="min-h-0 flex-1 overflow-hidden">
        <FilePreviewBody
          sourceKey={active.id}
          compactHeader
          hideTitle={hideTitle}
          name={active.name}
          mimeType={active.mimeType}
          size={
            active.size !== undefined ? formatByteSize(active.size) : undefined
          }
          load={load}
          error={
            !active.url && active.textContent === undefined
              ? unavailable
              : undefined
          }
        />
      </div>
    </div>
  );
}

function PanelBody({
  panel,
  panels,
  workspace,
  showFileTabs = true,
  hideArtifactTitle = false,
  screenControlling,
  onScreenControlChange,
}: {
  panel: WorkPanel;
  panels: WorkspacePanelsState;
  workspace: PanelWorkspace;
  showFileTabs?: boolean;
  hideArtifactTitle?: boolean;
  /** The user is driving the screen viewer. */
  screenControlling: boolean;
  onScreenControlChange: (controlling: boolean) => void;
}) {
  const t = useTranslations("console.work");
  const tAgents = useTranslations("console.agents");
  const { sandbox } = workspace;
  if (panel === "artifacts")
    return (
      <ArtifactsPanelBody
        panels={panels}
        showFileTabs={showFileTabs}
        hideTitle={hideArtifactTitle}
      />
    );
  if (panel === "computer")
    return (
      <ComputerPanelBody slug={workspace.slug} control={panels.computer} />
    );
  const screen =
    panel === "screen" && sandbox && panels.hasScreen ? (
      <SandboxScreen
        key={sandbox.id}
        workspace={workspace.slug}
        sandboxId={sandbox.id}
        displays={panels.displays}
        running={sandbox.running}
        compact
        controlRequest={panels.controlRequest}
        releaseRequest={panels.screenReleaseRequest}
        onControlChange={onScreenControlChange}
      />
    ) : null;
  if (panel === "screen" && panels.desktop.visible) {
    const aiWatching = panels.aiActive && !screenControlling;
    return (
      <div className="flex h-full min-h-0 flex-col">
        {screen && (panels.aiActive || screenControlling) ? (
          <div
            role="status"
            className="flex shrink-0 items-center justify-between gap-3 border-b border-border/60 bg-primary/5 px-4 py-2"
          >
            <span className="flex min-w-0 items-center gap-2 text-xs font-medium text-foreground">
              {aiWatching ? <AiActivityDot className="shrink-0" /> : null}
              <span className="truncate">
                {tAgents(
                  !screenControlling
                    ? "desktop.aiActive"
                    : panels.aiActive
                      ? "desktop.aiPaused"
                      : "desktop.youControl",
                )}
              </span>
            </span>
            <Button
              type="button"
              size="sm"
              variant={screenControlling ? "outline" : "primary"}
              className="h-7 shrink-0 rounded-md px-2.5 text-xs"
              onClick={
                screenControlling
                  ? panels.releaseScreenControl
                  : panels.openScreen
              }
            >
              {tAgents(
                !screenControlling
                  ? "desktop.takeOver"
                  : panels.aiActive
                    ? "desktop.handBack"
                    : "desktop.handBackShort",
              )}
            </Button>
          </div>
        ) : null}
        {screen ? (
          <div className="relative min-h-0 flex-1 overflow-hidden">
            {screen}
            {aiWatching ? (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 animate-pulse ring-2 ring-inset ring-primary"
              />
            ) : null}
          </div>
        ) : (
          <p className="px-4 py-3 text-xs text-muted-foreground">
            {panels.sandboxWake
              ? t(
                  panels.sandboxWake === "failed"
                    ? "sandboxWakeFailed"
                    : "sandboxWaking",
                )
              : tAgents(
                  !panels.desktop.checked
                    ? "desktop.off"
                    : panels.desktopRestarting
                      ? "desktop.restarting"
                      : "desktop.starting",
                )}
          </p>
        )}
      </div>
    );
  }
  if (screen) return screen;
  if (sandbox && !workspace.pending)
    return (
      <SandboxConsole
        // Remount once the woken sandbox runs so the terminal and tree connect.
        key={`${workspace.sessionKey}:${sandbox.id}:${sandbox.running}`}
        compact
        filesOnly={panel === "files"}
        readOnly={workspace.readOnly}
        terminalOnly={panel === "terminal"}
        deploymentId={sandbox.deploymentId}
        running={sandbox.running}
        initialPath={workspace.initialPath}
        initialEntries={[]}
        terminalLabel={sandbox.name}
        terminalSubtitle={t("sandboxSubtitle")}
        workspaceRoot="/workspace"
        rpcApiBase={workspace.rpcApiBase}
        terminalApiBase={workspace.terminalApiBase}
        offlineHint={
          panels.sandboxWake === "starting"
            ? t("sandboxWaking")
            : panels.sandboxWake === "failed"
              ? t("sandboxWakeFailed")
              : undefined
        }
      />
    );
  return (
    <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
      <Boxes className="mr-2 size-4" />
      {workspace.unavailableLabel}
    </div>
  );
}

const PANEL_WIDTH_STORAGE_KEY = "toolplane:work-panel-width";
const DEFAULT_PANEL_WIDTH = 520;
const EXPANDED_PANEL_WIDTH = 720;
const MIN_PANEL_WIDTH = 360;
const MAX_PANEL_WIDTH = 860;

function clampPanelWidth(width: number): number {
  return Math.min(MAX_PANEL_WIDTH, Math.max(MIN_PANEL_WIDTH, width));
}

function savePanelWidth(width: number) {
  try {
    localStorage.setItem(PANEL_WIDTH_STORAGE_KEY, String(width));
  } catch {
    /* Ignore restricted browser storage. */
  }
}

/** The open panel: a resizable side column on wide screens, a dialog otherwise. */
export function WorkspacePanels({
  panels,
  workspace,
  hidden,
}: {
  panels: WorkspacePanelsState;
  workspace: PanelWorkspace;
  hidden: boolean;
}) {
  const t = useTranslations("console.work");
  const tSandboxes = useTranslations("console.sandboxes");
  const tAgents = useTranslations("console.agents");
  const { desktopPanel, mobilePanel } = panels;
  const hasSandbox = workspace.hasSandbox ?? true;
  const showArtifactsTab =
    panels.artifacts.length > 0 || desktopPanel === "artifacts";
  const screenOpenable =
    (hasSandbox && panels.hasScreen) || panels.desktop.visible;
  const effectiveDesktopPanel =
    desktopPanel === "computer"
      ? panels.computer.visible
        ? "computer"
        : null
      : desktopPanel === "screen" && screenOpenable
        ? "screen"
        : desktopPanel !== null && !hasSandbox && desktopPanel !== "artifacts"
          ? showArtifactsTab
            ? "artifacts"
            : null
          : desktopPanel;
  const effectiveMobilePanel =
    mobilePanel === "computer"
      ? panels.computer.visible
        ? "computer"
        : null
      : mobilePanel === "screen" && screenOpenable
        ? "screen"
        : mobilePanel !== null && !hasSandbox && mobilePanel !== "artifacts"
          ? panels.artifacts.length > 0
            ? "artifacts"
            : null
          : mobilePanel;
  const desktopOpen =
    !hidden &&
    effectiveDesktopPanel !== null &&
    (effectiveDesktopPanel !== "screen" || screenOpenable);
  const mobileOpen =
    !hidden &&
    effectiveMobilePanel !== null &&
    (effectiveMobilePanel !== "screen" || screenOpenable);
  const panelTitle = (panel: WorkPanel | null) =>
    panel === "artifacts"
      ? t("artifacts")
      : panel === "files"
        ? t("sandboxFiles")
        : panel === "screen"
          ? panels.desktop.visible
            ? tAgents("builtinFeatures.desktop.name")
            : tSandboxes("screen")
          : panel === "computer"
            ? tAgents("computerTitle")
            : tSandboxes("terminal");
  const ScreenIcon = panels.desktop.visible ? AppWindow : ScreenShare;
  const activeArtifact =
    panels.artifacts.find((item) => item.id === panels.selectedArtifactId) ??
    panels.artifacts.at(-1) ??
    null;
  const computerStatus =
    panels.computer.transition ?? panels.computer.state?.computer?.status;
  const computerEnabled = Boolean(panels.computer.state?.computer?.enabled);
  const showComputerBadge = Boolean(
    computerStatus && (computerEnabled || computerStatus === "stopping"),
  );
  const mobileTitle =
    effectiveMobilePanel === "artifacts" &&
    panels.artifacts.length === 1 &&
    activeArtifact
      ? activeArtifact.name
      : panelTitle(effectiveMobilePanel);
  const [screenControlling, setScreenControlling] = useState(false);
  const [panelWidth, setPanelWidth] = useState(DEFAULT_PANEL_WIDTH);
  const widthRef = useRef(DEFAULT_PANEL_WIDTH);
  widthRef.current = panelWidth;

  useEffect(() => {
    try {
      const saved = Number(localStorage.getItem(PANEL_WIDTH_STORAGE_KEY));
      if (Number.isFinite(saved) && saved > 0) {
        setPanelWidth(clampPanelWidth(saved));
      }
    } catch {
      /* Ignore restricted browser storage. */
    }
  }, []);

  const startResize = useCallback((event: ReactPointerEvent<HTMLHRElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = widthRef.current;
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const onMove = (moveEvent: PointerEvent) => {
      const nextWidth = clampPanelWidth(
        startWidth + (startX - moveEvent.clientX),
      );
      setPanelWidth(nextWidth);
    };
    const stop = () => {
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
      savePanelWidth(widthRef.current);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
  }, []);

  const updateAndSaveWidth = useCallback((nextWidth: number) => {
    const clamped = clampPanelWidth(nextWidth);
    setPanelWidth(clamped);
    savePanelWidth(clamped);
  }, []);

  return (
    <>
      {desktopOpen ? (
        <aside
          style={{ width: `${panelWidth}px` }}
          className="relative hidden shrink-0 min-h-0 flex-col overflow-hidden border-l border-border bg-background xl:flex"
        >
          <hr
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={t("resizeInspector")}
            aria-valuenow={panelWidth}
            aria-valuemin={MIN_PANEL_WIDTH}
            aria-valuemax={MAX_PANEL_WIDTH}
            title={t("resizeInspector")}
            onPointerDown={startResize}
            onDoubleClick={() => updateAndSaveWidth(DEFAULT_PANEL_WIDTH)}
            onKeyDown={(event) => {
              if (event.key === "ArrowLeft") {
                event.preventDefault();
                updateAndSaveWidth(panelWidth + 24);
              } else if (event.key === "ArrowRight") {
                event.preventDefault();
                updateAndSaveWidth(panelWidth - 24);
              } else if (event.key === "Home") {
                event.preventDefault();
                updateAndSaveWidth(DEFAULT_PANEL_WIDTH);
              }
            }}
            className="absolute inset-y-0 left-0 z-20 m-0 h-full w-1.5 cursor-col-resize border-0 bg-transparent transition-colors hover:bg-primary/40 focus-visible:bg-primary/50 focus-visible:outline-none"
          />
          <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border bg-muted/20 px-3">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              {effectiveDesktopPanel === "artifacts" &&
              panels.artifacts.length > 1 ? (
                <ArtifactSelectorStrip panels={panels} className="flex-1" />
              ) : effectiveDesktopPanel === "artifacts" &&
                panels.artifacts.length === 1 &&
                activeArtifact ? (
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <FileVisualTile
                    name={activeArtifact.name}
                    mimeType={activeArtifact.mimeType}
                    size="sm"
                    className="size-5 rounded-md"
                  />
                  <span
                    title={activeArtifact.name}
                    className="truncate text-xs font-medium text-foreground"
                  >
                    {activeArtifact.name}
                  </span>
                  <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground">
                    {
                      fileVisualMeta(
                        activeArtifact.name,
                        activeArtifact.mimeType,
                      ).badge
                    }
                  </span>
                </div>
              ) : (
                <div className="inline-flex min-w-0 shrink-0 items-center gap-2 text-xs font-medium text-foreground">
                  {effectiveDesktopPanel === "artifacts" ? (
                    <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : effectiveDesktopPanel === "files" ? (
                    <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : effectiveDesktopPanel === "screen" ? (
                    <ScreenIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : effectiveDesktopPanel === "computer" ? (
                    <Monitor className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <TerminalSquare className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="truncate">
                    {panelTitle(effectiveDesktopPanel)}
                  </span>
                  {effectiveDesktopPanel === "computer" &&
                  showComputerBadge &&
                  computerStatus ? (
                    <StatusBadge status={computerStatus} />
                  ) : null}
                </div>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {effectiveDesktopPanel === "computer" &&
              panels.computer.state?.canManage ? (
                <>
                  <ComputerPowerSwitch control={panels.computer} />
                  <span
                    aria-hidden="true"
                    className="mx-0.5 h-3.5 w-px bg-border/80"
                  />
                </>
              ) : effectiveDesktopPanel === "screen" &&
                panels.desktop.visible &&
                panels.desktop.state?.canManage ? (
                <>
                  <DesktopPowerSwitch control={panels.desktop} />
                  <span
                    aria-hidden="true"
                    className="mx-0.5 h-3.5 w-px bg-border/80"
                  />
                </>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={
                  panelWidth >= 600
                    ? t("compactInspector")
                    : t("expandInspector")
                }
                title={
                  panelWidth >= 600
                    ? t("compactInspector")
                    : t("expandInspector")
                }
                onClick={() =>
                  updateAndSaveWidth(
                    panelWidth >= 600
                      ? DEFAULT_PANEL_WIDTH
                      : EXPANDED_PANEL_WIDTH,
                  )
                }
                className="size-7 rounded-md text-muted-foreground hover:text-foreground"
              >
                <ChevronsLeftRight className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t("closeWorkspace")}
                title={t("closeWorkspace")}
                onClick={panels.closeDesktopPanel}
                className="size-7 rounded-md text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" />
              </Button>
            </div>
          </header>
          <div className="min-h-0 flex-1 overflow-hidden">
            <PanelBody
              panel={effectiveDesktopPanel}
              panels={panels}
              workspace={workspace}
              showFileTabs={false}
              hideArtifactTitle={
                effectiveDesktopPanel === "artifacts" &&
                panels.artifacts.length > 0
              }
              screenControlling={screenControlling}
              onScreenControlChange={setScreenControlling}
            />
          </div>
        </aside>
      ) : null}
      {mobileOpen ? (
        <CenterMorphModal
          open
          onOpenChange={(open) => {
            if (!open) panels.closeMobilePanel();
          }}
        >
          <CenterMorphModalContent
            ariaLabel={mobileTitle}
            closeButtonLabel={t("closeWorkspace")}
            className={
              effectiveMobilePanel === "computer" ||
              (effectiveMobilePanel === "screen" && !panels.hasScreen)
                ? "flex max-h-[calc(100dvh-2rem)] w-full max-w-md flex-col"
                : "flex h-[calc(100dvh-2rem)] w-full max-w-5xl flex-col"
            }
          >
            <header className="flex h-13 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-5 pr-14">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                {effectiveMobilePanel === "artifacts" &&
                panels.artifacts.length === 1 &&
                activeArtifact ? (
                  <FileVisualTile
                    name={activeArtifact.name}
                    mimeType={activeArtifact.mimeType}
                    size="sm"
                  />
                ) : effectiveMobilePanel === "artifacts" ? (
                  <FileText className="size-4 shrink-0 text-muted-foreground" />
                ) : effectiveMobilePanel === "files" ? (
                  <Folder className="size-4 shrink-0 text-muted-foreground" />
                ) : effectiveMobilePanel === "screen" ? (
                  <ScreenIcon className="size-4 shrink-0 text-muted-foreground" />
                ) : effectiveMobilePanel === "computer" ? (
                  <Monitor className="size-4 shrink-0 text-muted-foreground" />
                ) : (
                  <TerminalSquare className="size-4 shrink-0 text-muted-foreground" />
                )}
                <h2 className="truncate text-sm font-semibold text-foreground">
                  {mobileTitle}
                </h2>
                {effectiveMobilePanel === "computer" &&
                showComputerBadge &&
                computerStatus ? (
                  <StatusBadge status={computerStatus} />
                ) : null}
              </div>
              {effectiveMobilePanel === "computer" &&
              panels.computer.state?.canManage ? (
                <ComputerPowerSwitch control={panels.computer} />
              ) : effectiveMobilePanel === "screen" &&
                panels.desktop.visible &&
                panels.desktop.state?.canManage ? (
                <DesktopPowerSwitch control={panels.desktop} />
              ) : null}
            </header>
            <div className="min-h-0 flex-1 overflow-hidden">
              <PanelBody
                panel={effectiveMobilePanel}
                panels={panels}
                workspace={workspace}
                hideArtifactTitle={
                  effectiveMobilePanel === "artifacts" &&
                  panels.artifacts.length === 1
                }
                screenControlling={screenControlling}
                onScreenControlChange={setScreenControlling}
              />
            </div>
          </CenterMorphModalContent>
        </CenterMorphModal>
      ) : null}
    </>
  );
}
