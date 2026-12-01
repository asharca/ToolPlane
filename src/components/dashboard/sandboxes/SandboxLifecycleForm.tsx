"use client";

import { unstable_rethrow, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  restartSandboxAction,
  startSandboxAction,
  stopSandboxAction,
  type SandboxLifecycleBatchResult,
} from "@/lib/sandboxes/actions";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { notify } from "@/components/dashboard/Toaster";
import {
  releaseSandboxConsoles,
  restoreSandboxConsoles,
} from "./console-release";

type Operation = "start" | "stop" | "restart";

/** Sandbox server action that reports expected refusals as a result. */
export type SandboxMutationAction = (
  formData: FormData,
) => Promise<SandboxLifecycleBatchResult | undefined> | Promise<void>;

const ACTIONS = {
  start: startSandboxAction,
  stop: stopSandboxAction,
  restart: restartSandboxAction,
} as const;

const LABELS = {
  start: { label: "start", pending: "starting" },
  stop: { label: "stop", pending: "stopping" },
  restart: { label: "restart", pending: "restarting" },
} as const;

/** Translates lifecycle result message codes from the sandbox actions. */
export function useLifecycleResultMessage(): (message: string) => string {
  const t = useTranslations("console.sandboxes");
  return (message) =>
    t.has(`batchMessage.${message}`)
      ? t(`batchMessage.${message}`)
      : t("batchMessage.operation_failed");
}

/**
 * Runs a sandbox action from this page: optionally closes the page's console
 * terminal first (the server refuses while terminal access is active), shows
 * skipped/failed outcomes, and reopens the terminal when nothing changed.
 * `onSuccess` replaces the default route refresh.
 */
export function useSandboxMutation(
  deploymentId: string,
): (
  action: SandboxMutationAction,
  formData: FormData,
  options: { release: boolean; onSuccess?: () => void },
) => Promise<void> {
  const router = useRouter();
  const resultMessage = useLifecycleResultMessage();
  return async (action, formData, { release, onSuccess }) => {
    if (release) await releaseSandboxConsoles(deploymentId);
    let result: Awaited<ReturnType<SandboxMutationAction>>;
    try {
      result = await action(formData);
    } catch (error) {
      // A successful Delete redirects; let the framework navigate.
      unstable_rethrow(error);
      result = {
        sandboxId: String(formData.get("sandboxId") ?? ""),
        outcome: "error",
        message: "request_failed",
      };
    }
    if (result && result.outcome !== "success") {
      notify(resultMessage(result.message), {
        severity: result.outcome === "error" ? "error" : "warning",
      });
      if (release) restoreSandboxConsoles(deploymentId);
      router.refresh();
      return;
    }
    if (onSuccess) onSuccess();
    else router.refresh();
  };
}

/** Start/stop/restart one sandbox and report skipped or failed outcomes. */
export function SandboxLifecycleForm({
  workspace,
  sandboxId,
  deploymentId,
  operation,
  variant,
}: {
  workspace: string;
  sandboxId: string;
  deploymentId: string;
  operation: Operation;
  variant: "primary" | "secondary" | "ghost";
}) {
  const t = useTranslations("console.sandboxes");
  const router = useRouter();
  const mutate = useSandboxMutation(deploymentId);

  return (
    <form
      action={(formData) =>
        mutate(ACTIONS[operation], formData, {
          release: operation !== "start",
          onSuccess:
            operation === "restart"
              ? () => {
                  restoreSandboxConsoles(deploymentId);
                  router.refresh();
                }
              : undefined,
        })
      }
    >
      <input type="hidden" name="workspace" value={workspace} />
      <input type="hidden" name="sandboxId" value={sandboxId} />
      <SubmitButton
        flash={false}
        pendingLabel={t(LABELS[operation].pending)}
        variant={variant}
        size="sm"
      >
        {t(LABELS[operation].label)}
      </SubmitButton>
    </form>
  );
}
