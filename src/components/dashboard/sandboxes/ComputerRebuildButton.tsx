"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { RotateCcw } from "lucide-react";
import { apiRequest } from "@/lib/client/api";
import { Button, StatefulButton } from "@/components/motion/button";
import {
  CenterMorphModal,
  CenterMorphModalContent,
  CenterMorphModalTrigger,
} from "@/components/motion/center-morph-modal";
import { Tooltip } from "@/components/motion/tooltip";
import {
  DialogBody,
  DialogCancel,
  DialogFooter,
  DialogHeader,
} from "@/components/dashboard/dialog";
import { notify } from "@/components/dashboard/Toaster";
import {
  releaseSandboxConsoles,
  restoreSandboxConsoles,
} from "./console-release";
import { computerApiBase, useComputerErrorMessage } from "./computer-client";

/** Replaces the system disk from the base image; keeps /home and the SSH identity. */
export function ComputerRebuildButton({
  workspace,
  sandboxId,
  deploymentId,
  sandboxName,
  rebuildable,
  disabled,
}: {
  workspace: string;
  sandboxId: string;
  deploymentId: string;
  sandboxName: string;
  rebuildable: boolean;
  disabled: boolean;
}) {
  const t = useTranslations("console.sandboxes");
  const errorMessage = useComputerErrorMessage();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  // aria-disabled keeps the reason reachable by keyboard; a disabled button cannot take focus.
  if (!rebuildable)
    return (
      <Tooltip content={t("rebuildUnsupported")}>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          aria-disabled="true"
          className="cursor-not-allowed opacity-60"
        >
          <RotateCcw className="size-4" />
          {t("rebuild")}
        </Button>
      </Tooltip>
    );

  async function rebuild() {
    if (busy) return;
    setBusy(true);
    await releaseSandboxConsoles(deploymentId);
    const response = await apiRequest(
      `${computerApiBase(workspace, sandboxId)}/rebuild`,
      { method: "POST" },
    );
    setBusy(false);
    if (!response.ok) {
      restoreSandboxConsoles(deploymentId);
      notify(errorMessage(response.code, "rebuildFailed"), {
        severity: "error",
      });
      return;
    }
    setOpen(false);
    notify(t("rebuildStarted"));
    restoreSandboxConsoles(deploymentId);
    router.refresh();
  }

  return (
    <CenterMorphModal
      open={open}
      onOpenChange={(next) => !busy && setOpen(next)}
    >
      <CenterMorphModalTrigger>
        <Button type="button" variant="secondary" size="sm" disabled={disabled}>
          <RotateCcw className="size-4" />
          {t("rebuild")}
        </Button>
      </CenterMorphModalTrigger>
      <CenterMorphModalContent
        ariaLabel={t("rebuildTitle", { name: sandboxName })}
        closeButtonLabel={t("close")}
        className="flex w-full max-w-md flex-col"
      >
        <DialogHeader title={t("rebuildTitle", { name: sandboxName })} />
        <DialogBody className="border-t border-border">
          <ul className="list-disc space-y-1.5 pl-5 text-sm text-foreground">
            <li>{t("rebuildKeeps")}</li>
            <li>{t("rebuildRemoves")}</li>
            <li>{t("rebuildReruns")}</li>
          </ul>
        </DialogBody>
        <DialogFooter cancel={<DialogCancel disabled={busy} />}>
          <StatefulButton
            type="button"
            variant="destructive"
            size="md"
            disabled={busy}
            state={busy ? "loading" : "idle"}
            loadingText={t("rebuilding")}
            onClick={rebuild}
          >
            {t("rebuildConfirm")}
          </StatefulButton>
        </DialogFooter>
      </CenterMorphModalContent>
    </CenterMorphModal>
  );
}
