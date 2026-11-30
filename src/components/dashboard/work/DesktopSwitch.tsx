"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Switch } from "@/components/motion/switch";
import { notify } from "@/components/dashboard/Toaster";
import { apiRequest } from "@/lib/client/api";
import {
  AGENT_DESKTOP_ERRORS,
  type AgentDesktopErrorCode,
  type AgentDesktopState,
} from "@/lib/agents/desktop-types";

function isAgentDesktopError(
  code: string | null,
): code is AgentDesktopErrorCode {
  return (
    code !== null && (AGENT_DESKTOP_ERRORS as readonly string[]).includes(code)
  );
}

export type AgentDesktopControl = {
  state: AgentDesktopState | null;
  /** The Agent can run the desktop image, so the switch is shown. */
  visible: boolean;
  /** What this session runs: its pinned revision, or the Agent before a conversation exists. */
  checked: boolean;
  pending: boolean;
  setEnabled: (enabled: boolean) => void;
};

/** Pi tools that drive the desktop image's screen. */
const DESKTOP_TOOL_NAMES: readonly string[] = [
  "desktop_browser",
  "desktop_computer",
];

export type DesktopActivity = {
  /** The running turn has used the desktop; stays on between tool calls. */
  aiActive: boolean;
  /** A desktop tool call is in progress. */
  aiActing: boolean;
};

/** Derives desktop use from the live turn's activities. */
export function desktopActivity(
  activities: ReadonlyArray<{
    type: string;
    status: string;
    toolName?: string;
  }>,
  turnRunning: boolean,
): DesktopActivity {
  const tools = activities.filter(
    (activity) =>
      activity.type === "tool" &&
      DESKTOP_TOOL_NAMES.includes(activity.toolName ?? ""),
  );
  return {
    aiActive: turnRunning && tools.length > 0,
    aiActing: tools.some((activity) => activity.status === "running"),
  };
}

/**
 * The Agent's desktop image switch as seen from one session. Switching publishes
 * an image-only revision and moves the conversation, when there is one, onto it.
 */
export function useAgentDesktop({
  slug,
  agentId,
  conversationId,
  revision,
  onChanged,
}: {
  slug: string;
  /** Executable Agent of the session; null hides the switch. */
  agentId: string | null;
  conversationId: string | null;
  /** Changes when the Agent or session revision moves, to reload the state. */
  revision?: string;
  onChanged?: () => void;
}): AgentDesktopControl {
  const t = useTranslations("console.agents");
  const key = agentId ? `${slug}:${agentId}:${conversationId ?? ""}` : "";
  const [loaded, setLoaded] = useState<{
    key: string;
    state: AgentDesktopState;
  } | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const inFlight = useRef(false);
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const state = key !== "" && loaded?.key === key ? loaded.state : null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: A new revision reloads the same identity.
  useEffect(() => {
    if (!agentId) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ workspace: slug });
    if (conversationId) query.set("conversation", conversationId);
    void apiRequest<AgentDesktopState>(
      `/api/v1/agents/${encodeURIComponent(agentId)}/desktop?${query}`,
      { cache: "no-store", signal: controller.signal },
    ).then((result) => {
      if (controller.signal.aborted || inFlight.current) return;
      if (result.ok && result.data) setLoaded({ key, state: result.data });
    });
    return () => controller.abort();
  }, [agentId, conversationId, slug, key, revision]);

  const setEnabled = useCallback(
    async (enabled: boolean) => {
      if (!agentId || inFlight.current) return;
      inFlight.current = true;
      setPendingKey(key);
      const result = await apiRequest<AgentDesktopState>(
        `/api/v1/agents/${encodeURIComponent(agentId)}/desktop`,
        {
          method: "PUT",
          json: {
            workspace: slug,
            enabled,
            ...(conversationId ? { conversationId } : {}),
          },
        },
      );
      inFlight.current = false;
      setPendingKey(null);
      if (result.ok && result.data) {
        setLoaded({ key, state: result.data });
        notify(t(enabled ? "desktop.turnedOn" : "desktop.turnedOff"));
        onChangedRef.current?.();
        return;
      }
      const code = result.ok ? null : result.message;
      const reason = isAgentDesktopError(code) ? code : "AGENT_DESKTOP_FAILED";
      notify(t(`desktop.errors.${reason}`), { severity: "error" });
    },
    [agentId, conversationId, key, slug, t],
  );

  return {
    state,
    visible: state?.available === true,
    checked: state ? (state.sessionEnabled ?? state.enabled) : false,
    pending: pendingKey !== null && pendingKey === key,
    setEnabled: (enabled) => void setEnabled(enabled),
  };
}

/** The compact switch row at the top of the screen panel. */
export function DesktopSwitchRow({
  control,
}: {
  control: AgentDesktopControl;
}) {
  const t = useTranslations("console.agents");
  if (!control.state) return null;
  const label = t("builtinFeatures.desktop.name");
  return (
    <div
      data-ui="workspace-desktop-switch"
      className="flex shrink-0 items-center justify-between gap-3 border-b border-border/60 px-4 py-2.5"
    >
      <span className="text-sm font-medium text-foreground">{label}</span>
      <Switch
        checked={control.checked}
        disabled={!control.state.canManage || control.pending}
        ariaLabel={label}
        onCheckedChange={control.setEnabled}
      />
    </div>
  );
}
