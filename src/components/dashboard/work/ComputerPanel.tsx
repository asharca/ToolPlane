"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Switch } from "@/components/motion/switch";
import { notify } from "@/components/dashboard/Toaster";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import {
  SandboxScreen,
  type SandboxDisplay,
} from "@/components/dashboard/sandboxes/SandboxScreen";
import { VM_FAILURE_MESSAGES } from "@/components/dashboard/sandboxes/vm";
import { apiRequest } from "@/lib/client/api";
import {
  AGENT_COMPUTER_ERRORS,
  type AgentComputerState,
} from "@/lib/agents/computer-types";

const POLL_MS = 3000;
/** How long a requested boot or shutdown may leave the status unchanged. */
const POWER_WAIT_MS = 120_000;
type AgentComputerError = (typeof AGENT_COMPUTER_ERRORS)[number];

function isAgentComputerError(code: string | null): code is AgentComputerError {
  return (
    code !== null && (AGENT_COMPUTER_ERRORS as readonly string[]).includes(code)
  );
}

export type AgentComputerControl = {
  state: AgentComputerState | null;
  /** A KVM host exists and the viewer can switch the computer or it is on. */
  visible: boolean;
  pending: boolean;
  /** A requested boot or shutdown the computer's status does not show yet. */
  transition: "starting" | "stopping" | null;
  setEnabled: (enabled: boolean) => void;
};

/**
 * The Agent's live "start dedicated computer" switch: on attaches and boots
 * the computer, off detaches and shuts it down. Changes apply to every session
 * of the Agent at once; a computer changing power state is polled until it
 * settles.
 */
export function useAgentComputer(
  slug: string,
  agentId: string | null,
): AgentComputerControl {
  const t = useTranslations("console.agents");
  const key = agentId ? `${slug}:${agentId}` : "";
  const [loaded, setLoaded] = useState<{
    key: string;
    state: AgentComputerState;
    at: number;
  } | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [power, setPower] = useState<{
    key: string;
    until: number;
    from: string;
  } | null>(null);
  const inFlight = useRef(false);
  const current = key !== "" && loaded?.key === key ? loaded : null;
  const state = current?.state ?? null;
  const fetchedAt = current?.at ?? 0;
  const status = state?.computer?.status;
  const enabled = Boolean(state?.computer?.enabled);
  // Until the lifecycle changes the status, show the requested power change.
  const waiting =
    power?.key === key && power.from === status && fetchedAt < power.until;
  const transition =
    waiting && enabled && (status === "stopped" || status === "error")
      ? "starting"
      : waiting && !enabled && status === "running"
        ? "stopping"
        : null;
  // A new, restarting, booting or stopping computer, or one still running its
  // setup scripts (the desktop may not exist yet), is polled until it settles.
  const settling =
    status === "provisioning" ||
    status === "starting" ||
    transition !== null ||
    (status === "running" && state?.computer?.setup.latestStatus === "running");

  useEffect(() => {
    if (!agentId || (fetchedAt && !settling)) return;
    const controller = new AbortController();
    const timer = window.setTimeout(
      () => {
        void apiRequest<AgentComputerState>(
          `/api/v1/agents/${encodeURIComponent(agentId)}/computer?workspace=${encodeURIComponent(slug)}`,
          { cache: "no-store", signal: controller.signal },
        ).then((result) => {
          if (controller.signal.aborted || inFlight.current) return;
          if (result.ok && result.data) {
            setLoaded({ key, state: result.data, at: Date.now() });
          } else if (fetchedAt) {
            // Keep the last state and try again on the next interval.
            setLoaded((prev) =>
              prev?.key === key ? { ...prev, at: Date.now() } : prev,
            );
          }
        });
      },
      fetchedAt ? POLL_MS : 0,
    );
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [agentId, slug, key, fetchedAt, settling]);

  const request = useCallback(
    async (on: boolean) => {
      if (!agentId || inFlight.current) return;
      inFlight.current = true;
      setPendingKey(key);
      const result = await apiRequest<AgentComputerState>(
        `/api/v1/agents/${encodeURIComponent(agentId)}/computer`,
        { method: "PUT", json: { workspace: slug, enabled: on } },
      );
      inFlight.current = false;
      setPendingKey(null);
      if (result.ok && result.data) {
        const at = Date.now();
        setLoaded({ key, state: result.data, at });
        const from = result.data.computer?.status;
        if (from) setPower({ key, until: at + POWER_WAIT_MS, from });
        notify(t(on ? "computerStarting" : "computerStopping"));
        return;
      }
      const code = result.ok ? null : result.message;
      notify(isAgentComputerError(code) ? t(code) : t("computerToggleFailed"), {
        severity: "error",
      });
    },
    [agentId, key, slug, t],
  );

  return {
    state,
    visible: Boolean(state?.available && (state.canManage || enabled)),
    pending: pendingKey !== null && pendingKey === key,
    transition,
    setEnabled: (on) => void request(on),
  };
}

/**
 * The computer panel: the power switch and, while the computer runs, its
 * screen; otherwise its status and what to do next.
 */
export function ComputerPanelBody({
  slug,
  control,
}: {
  slug: string;
  control: AgentComputerControl;
}) {
  const t = useTranslations("console.agents");
  const s = useTranslations("console.sandboxes");
  const desktopLabel = s("computerDesktop");
  const displays = useMemo<SandboxDisplay[]>(
    () => [{ id: "vm", label: desktopLabel, transport: "rfb", control: true }],
    [desktopLabel],
  );
  const { state, pending, transition } = control;
  if (!state) return null;
  const computer = state.computer;
  const enabled = computer?.enabled ?? false;
  const locked = !computer && !state.canCreate;
  const status = transition ?? computer?.status;
  const screen =
    computer && enabled && status === "running" && state.canViewScreen
      ? computer
      : null;
  const note = !enabled
    ? null
    : status === "error"
      ? t("computerRetryHint")
      : status === "stopped"
        ? t("computerSleeping")
        : null;
  return (
    <div
      data-ui="workspace-computer-panel"
      className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto p-4"
    >
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm font-medium text-foreground">
            {t("computer")}
          </span>
          <Switch
            checked={enabled}
            disabled={!state.canManage || locked || pending}
            ariaLabel={t("computer")}
            onCheckedChange={control.setEnabled}
          />
        </div>
        {locked ? (
          <p className="text-xs text-muted-foreground">{t("computerLocked")}</p>
        ) : (
          <p className="text-xs text-muted-foreground">{t("computerHint")}</p>
        )}
      </div>
      {computer && status && !screen ? (
        <div className="self-start">
          <StatusBadge status={status} />
        </div>
      ) : null}
      {status === "error" ? (
        <p role="alert" className="text-xs text-destructive">
          {computer?.failureCode
            ? s(VM_FAILURE_MESSAGES[computer.failureCode])
            : t("computerFailed")}
        </p>
      ) : null}
      {note ? <p className="text-xs text-muted-foreground">{note}</p> : null}
      {screen?.setup.latestStatus === "running" ? (
        <p className="text-xs text-muted-foreground">
          {t("computerSetupRunning")}
        </p>
      ) : screen ? (
        <div className="min-h-80 flex-1 overflow-hidden rounded-xl border border-border">
          <SandboxScreen
            key={screen.sandboxId}
            workspace={slug}
            sandboxId={screen.sandboxId}
            displays={displays}
            running
          />
        </div>
      ) : null}
    </div>
  );
}
