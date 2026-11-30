"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Switch } from "@/components/motion/switch";
import { notify } from "@/components/dashboard/Toaster";
import { apiRequest } from "@/lib/client/api";
import {
  AGENT_COMPUTER_ERRORS,
  type AgentComputerState,
} from "@/lib/agents/computer-types";
import { AgentComputerCard } from "../agents/AgentSandboxSettings";

const POLL_MS = 3000;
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
  setEnabled: (enabled: boolean) => void;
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
  const inFlight = useRef(false);
  const current = key !== "" && loaded?.key === key ? loaded : null;
  const state = current?.state ?? null;
  const fetchedAt = current?.at ?? 0;
  // A new or restarting computer is polled until it settles.
  const status = state?.computer?.status;
  const settling = status === "provisioning" || status === "starting";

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

  const setEnabled = useCallback(
    async (enabled: boolean) => {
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
        notify(t(enabled ? "computerTurnedOn" : "computerTurnedOff"));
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
    setEnabled: (enabled) => void setEnabled(enabled),
  };
}

/** The computer panel: the on/off switch and, once created, its status card. */
export function ComputerPanelBody({
  slug,
  control,
}: {
  slug: string;
  control: AgentComputerControl;
}) {
  const t = useTranslations("console.agents");
  const { state, pending } = control;
  if (!state) return null;
  const computer = state.computer;
  const enabled = computer?.enabled ?? false;
  const locked = !computer && !state.canCreate;
  return (
    <div
      data-ui="workspace-computer-panel"
      className="h-full space-y-4 overflow-y-auto p-4"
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
      {computer ? <AgentComputerCard slug={slug} computer={computer} /> : null}
    </div>
  );
}
