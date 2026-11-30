"use client";

import { useTranslations } from "next-intl";
import { AnimatedBadge } from "@/components/motion/animated-badge";
import type { ComputerSetupView } from "@/lib/sandboxes/vm/computer-contract";
import { setupRunProgress, useComputerSetup } from "./computer-client";

/** Header badge for an active setup run; renders nothing otherwise. */
export function ComputerSetupStatus({
  workspace,
  sandboxId,
  setup,
}: {
  workspace: string;
  sandboxId: string;
  setup: ComputerSetupView;
}) {
  const t = useTranslations("console.sandboxes");
  const { view } = useComputerSetup(workspace, sandboxId, setup);
  const progress = setupRunProgress(view.latestRun);
  if (!progress) return null;
  return (
    <AnimatedBadge status="loading" size="sm" role="status">
      {progress.name
        ? t("setupProgressNamed", {
            current: progress.current,
            total: progress.total,
            name: progress.name,
          })
        : t("setupProgress", {
            current: progress.current,
            total: progress.total,
          })}
    </AnimatedBadge>
  );
}
