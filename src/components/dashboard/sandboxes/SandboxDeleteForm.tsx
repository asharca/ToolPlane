"use client";

import { useRouter } from "next/navigation";
import { deleteSandboxAction } from "@/lib/sandboxes/actions";
import { ConfirmSubmitButton } from "@/components/dashboard/ConfirmSubmitButton";
import { useSandboxMutation } from "./SandboxLifecycleForm";

/**
 * Confirmed sandbox deletion. Closes this page's console terminal first and
 * reports refusals; a successful delete redirects to the sandbox list.
 */
export function SandboxDeleteForm({
  workspace,
  sandboxId,
  deploymentId,
  triggerLabel,
  confirmLabel,
  cancelLabel,
  prompt,
  pendingLabel,
  promptClassName,
}: {
  workspace: string;
  sandboxId: string;
  deploymentId: string;
  triggerLabel: string;
  confirmLabel: string;
  cancelLabel: string;
  prompt: string;
  pendingLabel: string;
  promptClassName: string;
}) {
  const router = useRouter();
  const mutate = useSandboxMutation(deploymentId);
  return (
    <form
      action={(formData) =>
        mutate(deleteSandboxAction, formData, {
          release: true,
          onSuccess: () => router.push(`/app/${workspace}/sandboxes`),
        })
      }
    >
      <input type="hidden" name="workspace" value={workspace} />
      <input type="hidden" name="sandboxId" value={sandboxId} />
      <ConfirmSubmitButton
        triggerLabel={triggerLabel}
        confirmLabel={confirmLabel}
        cancelLabel={cancelLabel}
        prompt={prompt}
        pendingLabel={pendingLabel}
        promptClassName={promptClassName}
      />
    </form>
  );
}
