"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Loader2, MonitorDown } from "lucide-react";
import { Button, StatefulButton } from "@/components/motion/button";
import { notify } from "@/components/dashboard/Toaster";
import type { ComputerSetupView } from "@/lib/sandboxes/vm/computer-contract";
import { hasTemplateEntry } from "./ComputerSetupPanel";
import {
  setupRunProgress,
  useComputerErrorMessage,
  useComputerSetup,
} from "./computer-client";
import { SandboxScreen, type SandboxDisplay } from "./SandboxScreen";

/** VM desktop viewer; offers to install the desktop template when none is listening. */
export function ComputerScreen({
  workspace,
  sandboxId,
  displays,
  running,
  setup,
  onOpenSetup,
}: {
  workspace: string;
  sandboxId: string;
  displays: SandboxDisplay[];
  running: boolean;
  setup: ComputerSetupView;
  onOpenSetup: () => void;
}) {
  const t = useTranslations("console.sandboxes");
  const errorMessage = useComputerErrorMessage();
  const { view, save, run } = useComputerSetup(workspace, sandboxId, setup);
  const [busy, setBusy] = useState(false);
  const [installRunId, setInstallRunId] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [handledRunId, setHandledRunId] = useState<string | null>(null);
  const latestRun = view.latestRun;
  const progress = setupRunProgress(latestRun);
  const installFinished =
    installRunId !== null &&
    latestRun?.id === installRunId &&
    latestRun.status !== "running";
  if (installFinished && handledRunId !== installRunId) {
    // Reconnect once the desktop install succeeds; a failure stays on the CTA.
    setHandledRunId(installRunId);
    if (latestRun?.status === "succeeded") setAttempt((value) => value + 1);
  }
  const installFailed = installFinished && latestRun?.status !== "succeeded";

  async function install() {
    if (busy) return;
    setBusy(true);
    const desktop = view.templates.find(
      (template) => template.id === "desktop",
    );
    if (desktop && !hasTemplateEntry(view.entries, desktop)) {
      const saved = await save([
        ...view.entries,
        {
          name: t(`setupTemplate.${desktop.id}`),
          setup: desktop.setup,
          check: desktop.check || null,
        },
      ]);
      if (!saved.ok) {
        notify(errorMessage(saved.code, "setupSaveFailed"), {
          severity: "error",
        });
        setBusy(false);
        return;
      }
    }
    const started = await run();
    setBusy(false);
    if (!started.ok) {
      notify(errorMessage(started.code, "setupRunFailed"), {
        severity: "error",
      });
      return;
    }
    setInstallRunId(started.data.runId);
  }

  return (
    <SandboxScreen
      key={attempt}
      workspace={workspace}
      sandboxId={sandboxId}
      displays={displays}
      running={running}
      sessionErrorFallback={(code) =>
        code === "VM_DESKTOP_UNAVAILABLE" ? (
          <div className="absolute flex max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-background px-5 py-4 text-center text-sm">
            {progress || (installRunId && !installFinished) ? (
              <p
                role="status"
                className="flex items-center gap-2 text-muted-foreground"
              >
                <Loader2 className="size-4 animate-spin" />
                {progress
                  ? t("desktopInstalling", {
                      current: progress.current,
                      total: progress.total,
                      name: progress.name,
                    })
                  : t("desktopInstallQueued")}
              </p>
            ) : installFailed ? (
              <>
                <p role="alert" className="text-destructive">
                  {t("desktopInstallFailed")}
                </p>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={onOpenSetup}
                >
                  {t("desktopOpenSetup")}
                </Button>
              </>
            ) : (
              <>
                <p className="text-muted-foreground">{t("desktopMissing")}</p>
                <StatefulButton
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={busy}
                  state={busy ? "loading" : "idle"}
                  loadingText={t("desktopInstall")}
                  onClick={install}
                >
                  <MonitorDown className="size-4" />
                  {t("desktopInstall")}
                </StatefulButton>
              </>
            )}
          </div>
        ) : null
      }
    />
  );
}
