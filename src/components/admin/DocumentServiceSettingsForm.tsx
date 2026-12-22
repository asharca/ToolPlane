"use client";

import { Save, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useActionState, useState } from "react";
import { AdminPanel } from "@/components/admin/AdminUI";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { notify } from "@/components/dashboard/Toaster";
import { Button } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import { updateDocumentServiceAction } from "@/lib/admin/document-service-actions";
import type { AdminSettingsActionState } from "@/lib/admin/settings-actions";

export function DocumentServiceSettingsForm({
  url: savedUrl,
}: {
  url: string | null;
}) {
  const t = useTranslations("admin");
  const [url, setUrl] = useState(savedUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [state, action, pending] = useActionState<
    AdminSettingsActionState,
    FormData
  >(async (prev, form) => {
    const result = await updateDocumentServiceAction(prev, form);
    if (result.error) notify(result.error, { severity: "error" });
    else if (result.ok) {
      const removed = form.get("intent") === "remove";
      if (removed) setUrl("");
      setApiKey("");
      notify(t(removed ? "documentServiceRemoved" : "documentServiceSaved"));
    }
    return result;
  }, {});

  return (
    <AdminPanel
      title={t("documentService")}
      description={t("documentServiceDescription")}
    >
      <form action={action} className="space-y-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <Input
            name="url"
            type="url"
            label={t("documentServiceUrl")}
            value={url}
            onChange={setUrl}
            placeholder="https://modalplane.example.com"
            disabled={pending}
            required
            spellCheck={false}
          />
          <Input
            name="apiKey"
            type="password"
            label={t("documentServiceKey")}
            value={apiKey}
            onChange={setApiKey}
            placeholder={
              savedUrl ? t("oidcClientSecretKeepPlaceholder") : "mp_"
            }
            disabled={pending}
            required={!savedUrl}
            autoComplete="new-password"
            spellCheck={false}
          />
        </div>
        <div className="flex flex-wrap gap-2">
          <SubmitButton
            pendingLabel={t("saving")}
            savedLabel={t("saved")}
            error={state.error}
            variant="primary"
            size="md"
          >
            <Save className="size-4" />
            {t("saveChanges")}
          </SubmitButton>
          {savedUrl ? (
            <Button
              type="submit"
              name="intent"
              value="remove"
              formNoValidate
              disabled={pending}
              variant="secondary"
              size="md"
            >
              <Trash2 className="size-4" />
              {t("documentServiceRemove")}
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
