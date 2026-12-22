"use server";

import { revalidatePath } from "next/cache";
import { getTranslations } from "next-intl/server";
import type { AdminSettingsActionState } from "@/lib/admin/settings-actions";
import {
  DocumentServiceError,
  removeDocumentService,
  saveDocumentService,
} from "@/lib/attachments/document-service";
import { logSystemEvent } from "@/lib/observability/system";
import { actionScope } from "@/lib/workspace/action-scope";

export async function updateDocumentServiceAction(
  _prev: AdminSettingsActionState,
  formData: FormData,
): Promise<AdminSettingsActionState> {
  const admin = await actionScope({ admin: true });
  const t = await getTranslations("admin");
  try {
    if (formData.get("intent") === "remove")
      await removeDocumentService(admin.id);
    else
      await saveDocumentService(
        {
          url: String(formData.get("url") ?? ""),
          apiKey: String(formData.get("apiKey") ?? ""),
        },
        admin.id,
      );
  } catch (error) {
    if (error instanceof DocumentServiceError)
      return { error: t(`documentServiceErrors.${error.code}`) };
    logSystemEvent("admin.settings.document_service_failed", {
      error,
      actorId: admin.id,
    });
    return { error: t("errorActionFailed") };
  }
  revalidatePath("/admin/settings");
  return { ok: true };
}
