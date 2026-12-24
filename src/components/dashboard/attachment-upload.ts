import type { useTranslations } from "next-intl";
import { DisplayError } from "@/components/dashboard/display-error";
import { STORAGE_QUOTA_EXCEEDED } from "@/components/dashboard/ManageFilesButton";
import { apiRequest } from "@/lib/client/api";

const FAILURE_KEYS: Record<string, string> = {
  ATTACHMENT_EMPTY: "attachmentEmpty",
  ATTACHMENT_NAME_INVALID: "attachmentNameInvalid",
  ATTACHMENT_TOO_LARGE: "attachmentOverLimit",
};

export type UploadedAttachment = {
  id: string;
  url: string;
  name: string;
  mimeType: string;
};

/** The one upload call of every composer; rejections become translated text. */
export async function uploadAttachment(
  attachmentUploadUrl: string,
  file: File,
  t: ReturnType<typeof useTranslations<"console.agents">>,
): Promise<UploadedAttachment> {
  const query = new URLSearchParams({ filename: file.name });
  const result = await apiRequest<Partial<UploadedAttachment>>(
    `${attachmentUploadUrl}?${query}`,
    {
      method: "POST",
      headers: { "content-type": file.type || "application/octet-stream" },
      body: file,
    },
  );
  if (result.ok && result.data?.id && result.data.url) {
    return {
      id: result.data.id,
      url: result.data.url,
      name: result.data.name || file.name,
      mimeType: result.data.mimeType || file.type || "application/octet-stream",
    };
  }
  const code = result.ok ? "" : result.code;
  if (code === STORAGE_QUOTA_EXCEEDED)
    throw new DisplayError(STORAGE_QUOTA_EXCEEDED);
  throw new DisplayError(
    t(FAILURE_KEYS[code] ?? "attachmentFileFailed", { name: file.name }),
  );
}
