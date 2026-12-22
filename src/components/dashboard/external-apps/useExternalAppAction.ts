"use client";

import { useTransition } from "react";
import { useTranslations } from "next-intl";
import { notify } from "@/components/dashboard/Toaster";
import type { ExternalAppActionResult } from "@/lib/external-apps/actions";

/** Runs one management action and reports its failure the same way everywhere. */
export function useExternalAppAction() {
  const t = useTranslations("console.externalApps.errors");
  const [pending, startTransition] = useTransition();
  const run = <T>(
    action: () => Promise<ExternalAppActionResult<T>>,
    onDone?: (value: T) => void,
  ) =>
    startTransition(async () => {
      try {
        const result = await action();
        if (result.ok) onDone?.(result.value);
        else notify(t(result.error), { severity: "error" });
      } catch {
        notify(t("failed"), { severity: "error" });
      }
    });
  return { pending, run };
}
