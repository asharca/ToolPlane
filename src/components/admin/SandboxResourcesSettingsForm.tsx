"use client";

import { useActionState } from "react";
import { useTranslations } from "next-intl";
import { Input } from "@/components/motion/input";
import { Button } from "@/components/motion/button";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { notify } from "@/components/dashboard/Toaster";
import { AdminBadge, AdminPanel } from "@/components/admin/AdminUI";
import {
  updateSandboxResourcesSettingsAction,
  type AdminSettingsActionState,
} from "@/lib/admin/settings-actions";

export function SandboxResourcesSettingsForm({
  cpus,
  memoryGiB,
  source,
  maxCpus,
  maxMemoryGiB,
  defaultCpus,
  defaultMemoryGiB,
}: {
  cpus: number;
  memoryGiB: number;
  source: "database" | "default";
  maxCpus: number;
  maxMemoryGiB: number;
  defaultCpus: number;
  defaultMemoryGiB: number;
}) {
  const t = useTranslations("admin");
  const [state, action, pending] = useActionState<
    AdminSettingsActionState,
    FormData
  >(async (prev, form) => {
    const result = await updateSandboxResourcesSettingsAction(prev, form);
    if (result.error) notify(result.error, { severity: "error" });
    else if (result.ok) notify(t("saved"));
    return result;
  }, {});

  return (
    <AdminPanel
      title={t("sandboxResources")}
      description={t("sandboxResourcesDescription")}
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
        <div className="grid gap-4 sm:grid-cols-2">
          {[
            { name: "sandboxCpus", value: cpus, max: maxCpus },
            { name: "sandboxMemoryGiB", value: memoryGiB, max: maxMemoryGiB },
          ].map(({ name, value, max }) => (
            <div key={name} className="space-y-1.5">
              <label htmlFor={name} className="block text-sm font-medium">
                {t(name)}
              </label>
              <Input
                id={name}
                name={name}
                type="number"
                min={1}
                max={max}
                step={1}
                required
                defaultValue={String(value)}
              />
            </div>
          ))}
        </div>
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
              {t("restoreSandboxResourcesDefault", {
                cpus: defaultCpus,
                memory: defaultMemoryGiB,
              })}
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
