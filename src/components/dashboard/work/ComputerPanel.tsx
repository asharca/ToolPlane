"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/motion/button";
import { Switch } from "@/components/motion/switch";
import { notify } from "@/components/dashboard/Toaster";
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
  /** Silently wakes an idle-sleeping computer or retries an errored boot. */
  wake: () => void;
};

/**
 * The Agent's live "start dedicated computer" switch: on attaches and boots
 * the computer (auto-sleeping after 15m idle, auto-waking on panel open or
 * next use), off detaches and shuts it down while keeping data.
 */
export function useAgentComputer(
  slug: string,
  agentId: string | null,
  panelOpen = false,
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
  const wasOpen = useRef(false);
  const autoWakeAttemptedKey = useRef<string | null>(null);
  const current = key !== "" && loaded?.key === key ? loaded : null;
  const state = current?.state ?? null;
  const fetchedAt = current?.at ?? 0;
  const status = state?.computer?.status;
  const enabled = Boolean(state?.computer?.enabled);
  // Until the lifecycle changes the status, show the requested power change.
  const waiting =
    power?.key === key && power.from === status && fetchedAt < power.until;
  const transition =
    waiting &&
    enabled &&
    (status === "stopped" || status === "sleeping" || status === "error")
      ? "starting"
      : waiting && !enabled && (status === "running" || status === "starting")
        ? "stopping"
        : null;
  // A new, restarting, booting or stopping computer, or one still running its
  // setup scripts (the desktop may not exist yet), is polled until it settles.
  const settling =
    status === "provisioning" ||
    status === "starting" ||
    status === "stopping" ||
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

  // Refresh state whenever the computer panel opens so idle-hibernation is caught immediately.
  useEffect(() => {
    const opening = panelOpen && !wasOpen.current;
    wasOpen.current = panelOpen;
    if (!opening || !agentId || inFlight.current) return;
    const controller = new AbortController();
    void apiRequest<AgentComputerState>(
      `/api/v1/agents/${encodeURIComponent(agentId)}/computer?workspace=${encodeURIComponent(slug)}`,
      { cache: "no-store", signal: controller.signal },
    ).then((result) => {
      if (controller.signal.aborted || inFlight.current) return;
      if (result.ok && result.data) {
        setLoaded({ key, state: result.data, at: Date.now() });
      }
    });
    return () => controller.abort();
  }, [panelOpen, agentId, slug, key]);

  const request = useCallback(
    async (
      payload: { enabled: boolean } | { action: "wake" },
      { silent = false }: { silent?: boolean } = {},
    ) => {
      if (!agentId || inFlight.current) return;
      inFlight.current = true;
      setPendingKey(key);
      const result = await apiRequest<AgentComputerState>(
        `/api/v1/agents/${encodeURIComponent(agentId)}/computer`,
        { method: "PUT", json: { workspace: slug, ...payload } },
      );
      inFlight.current = false;
      setPendingKey(null);
      if (result.ok && result.data) {
        const at = Date.now();
        setLoaded({ key, state: result.data, at });
        const from = result.data.computer?.status;
        if (from) setPower({ key, until: at + POWER_WAIT_MS, from });
        const on = "action" in payload ? true : payload.enabled;
        if (!silent) notify(t(on ? "computerStarting" : "computerStopping"));
        return;
      }
      const code = result.ok ? null : result.message;
      notify(isAgentComputerError(code) ? t(code) : t("computerToggleFailed"), {
        severity: "error",
      });
    },
    [agentId, key, slug, t],
  );

  useEffect(() => {
    if (!panelOpen || status === "running") {
      autoWakeAttemptedKey.current = null;
      return;
    }
    if (
      state?.canWake &&
      enabled &&
      status === "sleeping" &&
      !inFlight.current &&
      autoWakeAttemptedKey.current !== key
    ) {
      autoWakeAttemptedKey.current = key;
      void request({ action: "wake" }, { silent: true });
    }
  }, [panelOpen, key, state?.canWake, enabled, status, request]);

  return {
    state,
    visible: Boolean(state?.available && (state.canManage || enabled)),
    pending: pendingKey !== null && pendingKey === key,
    transition,
    setEnabled: (on) => void request({ enabled: on }),
    wake: () => void request({ action: "wake" }, { silent: true }),
  };
}

/** Compact power switch rendered in the Computer panel header. */
export function ComputerPowerSwitch({
  control,
}: {
  control: AgentComputerControl;
}) {
  const t = useTranslations("console.agents");
  const { state, pending } = control;
  if (!state) return null;
  const computer = state.computer;
  const enabled = computer?.enabled ?? false;
  const locked = !computer && !state.canCreate;
  return (
    <Switch
      checked={enabled}
      disabled={!state.canManage || locked || pending}
      ariaLabel={t("computerTitle")}
      onCheckedChange={control.setEnabled}
    />
  );
}

/**
 * The computer panel body: the desktop screen while running, otherwise a
 * single concise status view without duplicating header controls.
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
  const screenReady =
    Boolean(computer) &&
    enabled &&
    status === "running" &&
    state.canViewScreen &&
    computer?.setup.latestStatus !== "running";

  if (screenReady && computer) {
    return (
      <div
        data-ui="workspace-computer-panel"
        className="flex h-full min-h-0 flex-col overflow-hidden"
      >
        <SandboxScreen
          key={computer.sandboxId}
          workspace={slug}
          sandboxId={computer.sandboxId}
          displays={displays}
          running
          compact
        />
      </div>
    );
  }

  return (
    <div
      data-ui="workspace-computer-panel"
      className="flex h-full min-h-0 flex-col items-start gap-3 overflow-y-auto p-4"
    >
      {status === "stopping" ? (
        <p
          role="status"
          className="flex items-center gap-2 text-xs text-muted-foreground"
        >
          <Loader2 className="size-3.5 shrink-0 animate-spin" />
          <span>{t("computerStopping")}</span>
        </p>
      ) : !enabled ? (
        <p className="text-xs text-muted-foreground">
          {t(locked ? "computerLocked" : "computerHint")}
        </p>
      ) : status === "error" ? (
        <>
          <p role="alert" className="text-xs text-destructive">
            {computer?.failureCode
              ? s(VM_FAILURE_MESSAGES[computer.failureCode])
              : t("computerFailed")}
          </p>
          {state.canWake ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={pending}
              onClick={control.wake}
            >
              {t("computerRetry")}
            </Button>
          ) : null}
        </>
      ) : status === "sleeping" ? (
        <>
          <p className="text-xs text-muted-foreground">
            {t("computerSleeping")}
          </p>
          {state.canWake ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={pending}
              onClick={control.wake}
            >
              {t("computerWake")}
            </Button>
          ) : null}
        </>
      ) : status === "starting" || status === "provisioning" ? (
        <p
          role="status"
          className="flex items-center gap-2 text-xs text-muted-foreground"
        >
          <Loader2 className="size-3.5 shrink-0 animate-spin" />
          <span>
            {status === "provisioning"
              ? s("statusProvisioning")
              : t("computerStarting")}
          </span>
        </p>
      ) : status === "running" && computer?.setup.latestStatus === "running" ? (
        <p
          role="status"
          className="flex items-center gap-2 text-xs text-muted-foreground"
        >
          <Loader2 className="size-3.5 shrink-0 animate-spin" />
          <span>{t("computerSetupRunning")}</span>
        </p>
      ) : status === "running" && !state.canViewScreen ? (
        <p className="text-xs text-muted-foreground">
          {t("computerNoScreenAccess")}
        </p>
      ) : null}
    </div>
  );
}
