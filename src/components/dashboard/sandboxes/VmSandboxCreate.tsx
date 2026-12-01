"use client";

import { apiRequest } from "@/lib/client/api";
import { useId, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Plus } from "lucide-react";
import { StatefulButton } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import { notify } from "@/components/dashboard/Toaster";
import {
  DialogBody,
  DialogCancel,
  DialogFooter,
} from "@/components/dashboard/dialog";
import type { SetupTemplateId } from "@/lib/sandboxes/vm/computer-contract";
import { SetupTemplatePicker } from "./SetupTemplatePicker";

const VM_ERROR_MESSAGES = {
  VM_INVALID_INPUT: "vmErrorInvalidInput",
  VM_HOST_UNAVAILABLE: "vmErrorHostUnavailable",
} as const;

export const VM_LIMITS = {
  cpus: { min: 1, max: 16, initial: "4" },
  memoryGiB: { min: 1, max: 64, initial: "8" },
  diskGiB: { min: 10, max: 500, initial: "50" },
} as const;

export function VmSandboxCreate({ workspace }: { workspace: string }) {
  const t = useTranslations("console.sandboxes");
  const router = useRouter();
  const formId = useId();
  const [name, setName] = useState("");
  const [cpus, setCpus] = useState<string>(VM_LIMITS.cpus.initial);
  const [memoryGiB, setMemoryGiB] = useState<string>(
    VM_LIMITS.memoryGiB.initial,
  );
  const [diskGiB, setDiskGiB] = useState<string>(VM_LIMITS.diskGiB.initial);
  const [templates, setTemplates] = useState<SetupTemplateId[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function errorMessage(code: string, message: string | null) {
    const known = [code, message].find(
      (value): value is keyof typeof VM_ERROR_MESSAGES =>
        typeof value === "string" && Object.hasOwn(VM_ERROR_MESSAGES, value),
    );
    return t(known ? VM_ERROR_MESSAGES[known] : "vmOperationFailed");
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    const response = await apiRequest<{ sandboxId: string }>(
      `/api/v1/workspaces/${encodeURIComponent(workspace)}/sandboxes/vm`,
      {
        method: "POST",
        json: {
          name: name.trim(),
          cpus: Number(cpus),
          memoryGiB: Number(memoryGiB),
          diskGiB: Number(diskGiB),
          templates,
        },
      },
    );
    if (!response.ok || typeof response.data?.sandboxId !== "string") {
      setError(
        response.ok
          ? t("vmOperationFailed")
          : errorMessage(response.code, response.message),
      );
      setBusy(false);
      return;
    }
    notify(t("vmCreated"));
    router.push(`/app/${workspace}/sandboxes/${response.data.sandboxId}`);
    router.refresh();
  }

  return (
    <>
      <DialogBody>
        <form
          id={formId}
          onSubmit={create}
          autoComplete="off"
          aria-busy={busy}
          className="w-full max-w-lg space-y-4"
        >
          <fieldset disabled={busy} className="space-y-4 disabled:opacity-60">
            <Input
              label={t("sandboxName")}
              name="name"
              required
              maxLength={80}
              value={name}
              onChange={setName}
            />
            <div className="grid gap-3 sm:grid-cols-3">
              <Input
                label={t("vmCpus")}
                name="cpus"
                type="number"
                required
                min={VM_LIMITS.cpus.min}
                max={VM_LIMITS.cpus.max}
                step={1}
                value={cpus}
                onChange={setCpus}
              />
              <Input
                label={t("vmMemoryGiB")}
                name="memoryGiB"
                type="number"
                required
                min={VM_LIMITS.memoryGiB.min}
                max={VM_LIMITS.memoryGiB.max}
                step={1}
                value={memoryGiB}
                onChange={setMemoryGiB}
              />
              <Input
                label={t("vmDiskGiB")}
                name="diskGiB"
                type="number"
                required
                min={VM_LIMITS.diskGiB.min}
                max={VM_LIMITS.diskGiB.max}
                step={1}
                value={diskGiB}
                onChange={setDiskGiB}
              />
            </div>
            <SetupTemplatePicker
              value={templates}
              onChange={setTemplates}
              disabled={busy}
            />
          </fieldset>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
        </form>
      </DialogBody>
      <DialogFooter cancel={<DialogCancel disabled={busy} />}>
        <StatefulButton
          type="submit"
          form={formId}
          disabled={busy}
          aria-busy={busy || undefined}
          state={busy ? "loading" : "idle"}
          loadingText={t("vmCreating")}
          variant="primary"
          size="md"
        >
          <Plus className="size-4" />
          {t("vmCreate")}
        </StatefulButton>
      </DialogFooter>
    </>
  );
}
