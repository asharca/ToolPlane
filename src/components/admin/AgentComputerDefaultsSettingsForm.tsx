"use client";

import { useActionState, useState } from "react";
import { useTranslations } from "next-intl";
import { Input } from "@/components/motion/input";
import { Button } from "@/components/motion/button";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { notify } from "@/components/dashboard/Toaster";
import { AdminBadge, AdminPanel } from "@/components/admin/AdminUI";
import { SetupTemplatePicker } from "@/components/dashboard/sandboxes/SetupTemplatePicker";
import { VM_LIMITS } from "@/components/dashboard/sandboxes/VmSandboxCreate";
import {
  updateAgentComputerDefaultsSettingsAction,
  type AdminSettingsActionState,
} from "@/lib/admin/settings-actions";
import type { AgentComputerSpec } from "@/lib/agents/computer-types";

export function AgentComputerDefaultsSettingsForm({
  cpus,
  memoryGiB,
  diskGiB,
  templates: initialTemplates,
  source,
}: AgentComputerSpec & { source: "database" | "default" }) {
  const t = useTranslations("admin");
  const s = useTranslations("console.sandboxes");
  const [templates, setTemplates] = useState(initialTemplates);
  const [state, action, pending] = useActionState<
    AdminSettingsActionState,
    FormData
  >(async (prev, form) => {
    const result = await updateAgentComputerDefaultsSettingsAction(prev, form);
    if (result.error) notify(result.error, { severity: "error" });
    else if (result.ok) notify(t("saved"));
    return result;
  }, {});

  return (
    <AdminPanel
      title={t("agentComputerDefaults")}
      description={t("agentComputerDefaultsDescription")}
      actions={
        <AdminBadge tone={source === "database" ? "info" : "neutral"}>
          {t(
            source === "database"
              ? "settingsSourceAdmin"
              : "settingsSourceDefault",
          )}
        </AdminBadge>
      }
    >
      <form action={action} className="space-y-5">
        <div className="grid gap-4 sm:grid-cols-3">
          {(
            [
              { name: "cpus", label: s("vmCpus"), value: cpus },
              { name: "memoryGiB", label: s("vmMemoryGiB"), value: memoryGiB },
              { name: "diskGiB", label: s("vmDiskGiB"), value: diskGiB },
            ] as const
          ).map(({ name, label, value }) => (
            <div key={name} className="space-y-1.5">
              <label
                htmlFor={`agentComputer-${name}`}
                className="block text-sm font-medium"
              >
                {label}
              </label>
              <Input
                id={`agentComputer-${name}`}
                name={name}
                type="number"
                min={VM_LIMITS[name].min}
                max={VM_LIMITS[name].max}
                step={1}
                required
                defaultValue={String(value)}
              />
            </div>
          ))}
        </div>
        <SetupTemplatePicker value={templates} onChange={setTemplates} />
        {templates.map((id) => (
          <input key={id} type="hidden" name="template" value={id} />
        ))}
        <div className="flex flex-wrap gap-2">
          <SubmitButton
            pendingLabel={t("saving")}
            savedLabel={t("saved")}
            error={state.error}
            variant="primary"
            size="md"
          >
            {t("saveChanges")}
          </SubmitButton>
          {source === "database" ? (
            <Button
              type="submit"
              name="intent"
              value="reset"
              formNoValidate
              disabled={pending}
              variant="secondary"
              size="md"
            >
              {t("restoreAgentComputerDefaults")}
            </Button>
          ) : null}
        </div>
        {state.error ? (
          <p role="alert" className="text-sm text-destructive">
            {state.error}
          </p>
        ) : null}
      </form>
    </AdminPanel>
  );
}
