"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/motion/button";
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
/** How long a requested boot may leave a stopped or failed status unchanged. */
const BOOT_WAIT_MS = 120_000;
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
  /** Asked to boot and still waiting for the stopped or failed computer to change. */
  booting: boolean;
  setEnabled: (enabled: boolean) => void;
  /** Boot a switched-on computer that is stopped, or retry one that failed. */
  start: () => void;
};

/**
 * The Agent's live dedicated-computer switch. Changes apply to every session
 * of the Agent at once; a computer still booting is polled until it settles.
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
  const [bootUntil, setBootUntil] = useState<{
    key: string;
    until: number;
    from: string;
  } | null>(null);
  const inFlight = useRef(false);
  const current = key !== "" && loaded?.key === key ? loaded : null;
  const state = current?.state ?? null;
  const fetchedAt = current?.at ?? 0;
  const status = state?.computer?.status;
  // Until the boot changes the status, keep showing it as starting.
  const booting =
    (status === "stopped" || status === "error") &&
    Boolean(state?.computer?.enabled) &&
    bootUntil?.key === key &&
    bootUntil.from === status &&
    fetchedAt < bootUntil.until;
  // A new, restarting or just switched-on computer, or one still running its
  // setup scripts (the desktop may not exist yet), is polled until it settles.
  const settling =
    status === "provisioning" ||
    status === "starting" ||
    booting ||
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
    async (
      enabled: boolean,
      success: "computerTurnedOn" | "computerTurnedOff" | "computerStarting",
      from: string | undefined,
    ) => {
      if (!agentId || inFlight.current) return;
      inFlight.current = true;
      setPendingKey(key);
      const result = await apiRequest<AgentComputerState>(
        `/api/v1/agents/${encodeURIComponent(agentId)}/computer`,
        { method: "PUT", json: { workspace: slug, enabled } },
      );
      inFlight.current = false;
      setPendingKey(null);
      if (result.ok && result.data) {
        setLoaded({ key, state: result.data, at: Date.now() });
        if (enabled && from)
          setBootUntil({ key, until: Date.now() + BOOT_WAIT_MS, from });
        notify(t(success));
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
    visible: Boolean(
      state?.available && (state.canManage || state.computer?.enabled),
    ),
    pending: pendingKey !== null && pendingKey === key,
    booting,
    setEnabled: (enabled) =>
      void request(
        enabled,
        enabled ? "computerTurnedOn" : "computerTurnedOff",
        status,
      ),
    start: () => void request(true, "computerStarting", status),
  };
}

/**
 * The computer panel: the on/off switch and, while it runs, its screen;
 * otherwise its status. A switched-on computer that is stopped or failed can
 * be started or retried here.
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
  const { state, pending, booting } = control;
  if (!state) return null;
  const computer = state.computer;
  const enabled = computer?.enabled ?? false;
  const locked = !computer && !state.canCreate;
  // Show the requested boot before the lifecycle changes the status.
  const shown =
    computer && booting ? { ...computer, status: "starting" } : computer;
  const screen = computer?.status === "running" && state.canViewScreen;
  const failed = computer?.status === "error" && !booting;
  const startable =
    enabled &&
    state.canManage &&
    (computer?.status === "stopped" || computer?.status === "error");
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
        ) : enabled ? (
          <p className="text-xs text-muted-foreground">{t("computerHint")}</p>
        ) : null}
      </div>
      {shown && !screen ? (
        <div className="self-start">
          <StatusBadge status={shown.status} />
        </div>
      ) : null}
      {failed ? (
        <p role="alert" className="text-xs text-destructive">
          {computer.failureCode
            ? s(VM_FAILURE_MESSAGES[computer.failureCode])
            : t("computerFailed")}
        </p>
      ) : null}
      {screen && computer.setup.latestStatus === "running" ? (
        <p className="text-xs text-muted-foreground">
          {t("computerSetupRunning")}
        </p>
      ) : screen ? (
        <div className="min-h-80 flex-1 overflow-hidden rounded-xl border border-border">
          <SandboxScreen
            key={computer.sandboxId}
            workspace={slug}
            sandboxId={computer.sandboxId}
            displays={displays}
            running
          />
        </div>
      ) : startable && !booting ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="self-start"
          disabled={pending}
          onClick={control.start}
        >
          {failed ? t("computerRetry") : s("start")}
        </Button>
      ) : null}
    </div>
  );
}
