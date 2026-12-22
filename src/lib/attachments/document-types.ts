/** The most text of attachments that one conversation gives a model. */
export const MAX_DOCUMENT_CHARACTERS = 200_000;

const OFFICE = "application/vnd.openxmlformats-officedocument";

/**
 * Files whose text a model can be given. `local` is the parser in
 * scripts/document-text.mjs, `service` whether a document service reads them.
 */
export const DOCUMENT_TYPES: Record<
  string,
  { extension: string; local?: "pdf" | "word"; service: boolean }
> = {
  "application/pdf": { extension: "pdf", local: "pdf", service: true },
  "application/msword": { extension: "doc", local: "word", service: false },
  [`${OFFICE}.wordprocessingml.document`]: {
    extension: "docx",
    local: "word",
    service: true,
  },
  [`${OFFICE}.spreadsheetml.sheet`]: { extension: "xlsx", service: true },
  [`${OFFICE}.presentationml.presentation`]: {
    extension: "pptx",
    service: true,
  },
};

export const isDocumentType = (mimeType: string) =>
  Object.hasOwn(DOCUMENT_TYPES, mimeType);

export const needsDocumentService = (mimeType: string) =>
  isDocumentType(mimeType) && !DOCUMENT_TYPES[mimeType].local;
