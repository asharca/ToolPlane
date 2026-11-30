"use client";

import { useId, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Save } from "lucide-react";
import { apiRequest } from "@/lib/client/api";
import { StatefulButton } from "@/components/motion/button";
import {
  EGRESS_LIMITS,
  type ComputerEgressView,
  type EgressMode,
} from "@/lib/sandboxes/vm/computer-contract";
import { cn } from "@/lib/utils";
import { notify } from "@/components/dashboard/Toaster";
import { computerApiBase, useComputerErrorMessage } from "./computer-client";

const MODES = ["all", "allowlist", "blocklist"] as const;

function parseHosts(text: string) {
  return [
    ...new Set(
      text
        .split(/\r?\n/)
        .map((line) => line.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

/** Per-computer outbound network policy; changes apply to the running VM. */
export function ComputerEgressPanel({
  workspace,
  sandboxId,
  initial,
}: {
  workspace: string;
  sandboxId: string;
  initial: ComputerEgressView;
}) {
  const t = useTranslations("console.sandboxes");
  const errorMessage = useComputerErrorMessage();
  const formId = useId();
  const [saved, setSaved] = useState(initial);
  const [mode, setMode] = useState<EgressMode>(initial.mode);
  const [hostsText, setHostsText] = useState(initial.hosts.join("\n"));
  const [busy, setBusy] = useState(false);
  const hosts = parseHosts(hostsText);
  const restricted = mode !== "all";
  const tooMany = hosts.length > EGRESS_LIMITS.hosts;
  const tooLong = hosts.some((host) => host.length > EGRESS_LIMITS.hostLength);
  const dirty =
    mode !== saved.mode ||
    (restricted && hosts.join("\n") !== saved.hosts.join("\n"));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || tooMany || tooLong) return;
    setBusy(true);
    const response = await apiRequest<ComputerEgressView>(
      `${computerApiBase(workspace, sandboxId)}/egress`,
      {
        method: "PUT",
        json: { mode, hosts: restricted ? hosts : saved.hosts },
      },
    );
    setBusy(false);
    if (!response.ok || !response.data) {
      notify(
        errorMessage(response.ok ? "" : response.code, "egressSaveFailed"),
        { severity: "error" },
      );
      return;
    }
    setSaved(response.data);
    setMode(response.data.mode);
    setHostsText(response.data.hosts.join("\n"));
    notify(t("egressSaved"));
  }

  return (
    <div className="h-full overflow-y-auto">
      <form
        onSubmit={submit}
        aria-busy={busy}
        className="mx-auto max-w-3xl space-y-5 px-1 py-4"
      >
        <div>
          <h2
            id={`${formId}-title`}
            className="text-base font-semibold text-foreground"
          >
            {t("egressTitle")}
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t("egressAppliesImmediately")}
          </p>
        </div>
        <fieldset
          aria-label={t("egressModeLabel")}
          className="inline-flex flex-wrap items-center rounded-lg border border-border bg-muted/40 p-0.5"
        >
          {MODES.map((option) => {
            const unavailable = option !== "all" && !saved.proxyAvailable;
            return (
              <button
                key={option}
                type="button"
                aria-pressed={mode === option}
                disabled={unavailable || busy}
                onClick={() => setMode(option)}
                className={cn(
                  "h-8 rounded-md px-3 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                  mode === option
                    ? "bg-background font-medium text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t(`egressMode.${option}`)}
              </button>
            );
          })}
        </fieldset>
        {saved.proxyAvailable ? null : (
          <p className="text-xs text-muted-foreground">
            {t("egressProxyUnavailable")}
          </p>
        )}
        {restricted ? (
          <div className="space-y-1.5">
            <label
              htmlFor={`${formId}-hosts`}
              className="block text-xs font-medium text-muted-foreground"
            >
              {t(
                mode === "allowlist" ? "egressAllowHosts" : "egressBlockHosts",
              )}
            </label>
            <textarea
              id={`${formId}-hosts`}
              value={hostsText}
              rows={10}
              spellCheck={false}
              autoCapitalize="off"
              aria-invalid={tooMany || tooLong || undefined}
              aria-describedby={`${formId}-hosts-hint`}
              placeholder={"github.com\n*.npmjs.org"}
              onChange={(event) => setHostsText(event.target.value)}
              className="block min-h-40 w-full resize-y rounded-lg border border-border bg-background px-3 py-2 font-mono text-xs leading-5 text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <p
              id={`${formId}-hosts-hint`}
              role={tooMany || tooLong ? "alert" : undefined}
              className={cn(
                "text-xs",
                tooMany || tooLong
                  ? "text-destructive"
                  : "text-muted-foreground",
              )}
            >
              {tooMany
                ? t("egressTooManyHosts", { count: EGRESS_LIMITS.hosts })
                : tooLong
                  ? t("egressHostTooLong")
                  : t(
                      mode === "blocklist"
                        ? "egressBlockHostsHint"
                        : "egressHostsHint",
                    )}
            </p>
          </div>
        ) : null}
        <div className="flex justify-end">
          <StatefulButton
            type="submit"
            variant="primary"
            size="sm"
            disabled={!dirty || busy || tooMany || tooLong}
            state={busy ? "loading" : "idle"}
            loadingText={t("saving")}
          >
            <Save className="size-4" />
            {t("egressSave")}
          </StatefulButton>
        </div>
      </form>
    </div>
  );
}
