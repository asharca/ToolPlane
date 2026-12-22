import "server-only";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { mimeTypeForFilename } from "@/lib/file-preview";
import {
  type DocumentProblem,
  type DocumentText,
  documentText,
} from "./document-text";
import { isDocumentType, MAX_DOCUMENT_CHARACTERS } from "./document-types";
import { readWorkspaceAttachment } from "./storage";

export const MAX_MESSAGE_ATTACHMENTS = 5;
const MAX_HYDRATED_BYTES = 20 * 1024 * 1024;
const MAX_HYDRATED_TEXT_CHARACTERS = MAX_DOCUMENT_CHARACTERS;
const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
const DOCUMENT_WAIT_MS = 3 * 60_000;
const DOCUMENT_PROBLEMS = {
  encrypted: "it is password-protected",
  empty: "it contains no text and may be a scan",
  unreadable: "the file is damaged or not in the format its name says",
  interrupted: "it took too much time or memory",
  unsupported: "no document service is set up for this type",
  pending: "it is still being processed; its text will be there in a while",
  failed: "the document service could not process it",
} satisfies Record<DocumentProblem, string>;
const INTERNAL_ATTACHMENT_URL =
  /^\/api\/v1\/attachments\/([A-Za-z0-9_-]{1,128})$/;
const IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
const TEXT_MIME_TYPES = new Set([
  "text/plain",
  "text/csv",
  "text/markdown",
  "text/x-markdown",
  "application/csv",
  "application/json",
  "application/markdown",
]);

/** Clients often send a generic type, so the name decides then. */
export function attachmentMimeType(name: string, declared: string): string {
  const type = declared.split(";", 1)[0].trim().toLowerCase();
  return type && type !== "application/octet-stream"
    ? type.slice(0, 120)
    : mimeTypeForFilename(name);
}

/** What a model without a file system can be given: images, documents, text. */
export function modelReadsAttachment(mimeType: string): boolean {
  const type = mimeType.toLowerCase();
  return (
    IMAGE_MIME_TYPES.has(type) ||
    TEXT_MIME_TYPES.has(type) ||
    isDocumentType(type) ||
    type.endsWith("+json")
  );
}

type MessagePart = Record<string, unknown>;
type MessageLike = { role: string; parts: MessagePart[] };
type AttachmentScope = { chatThreadId: string } | { conversationId: string };

export class AttachmentMessageError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "AttachmentMessageError";
  }
}

function attachmentIdFromPart(part: unknown): string | null {
  if (
    !part ||
    typeof part !== "object" ||
    !("type" in part) ||
    part.type !== "file"
  )
    return null;
  const url = "url" in part ? part.url : undefined;
  const match =
    typeof url === "string" ? INTERNAL_ATTACHMENT_URL.exec(url) : null;
  if (!match) {
    throw new AttachmentMessageError(
      400,
      "Attachment URLs must use the internal attachment endpoint.",
    );
  }
  return match[1];
}

export function attachmentIdsFromParts(parts: readonly unknown[]): string[] {
  const ids: string[] = [];
  let fileParts = 0;
  for (const part of parts) {
    const id = attachmentIdFromPart(part);
    if (!id) continue;
    fileParts += 1;
    if (fileParts > MAX_MESSAGE_ATTACHMENTS) {
      throw new AttachmentMessageError(
        400,
        `A message can contain at most ${MAX_MESSAGE_ATTACHMENTS} attachments.`,
      );
    }
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

function scopeQuery(
  scope: AttachmentScope,
): Prisma.WorkspaceAttachmentWhereInput {
  return "chatThreadId" in scope
    ? { chatThreadId: scope.chatThreadId, conversationId: null }
    : { conversationId: scope.conversationId, chatThreadId: null };
}

export async function claimWorkspaceAttachments(
  tx: Prisma.TransactionClient,
  input: {
    ids: readonly string[];
    workspaceId: string;
    uploadedById: string;
    scope: AttachmentScope;
  },
): Promise<void> {
  for (const id of input.ids) {
    const claimed = await tx.workspaceAttachment.updateMany({
      where: {
        id,
        workspaceId: input.workspaceId,
        uploadedById: input.uploadedById,
        status: "ready",
        origin: "upload",
        OR: [
          { chatThreadId: null, conversationId: null },
          scopeQuery(input.scope),
        ],
      },
      data: input.scope,
    });
    if (claimed.count) continue;

    const attachment = await tx.workspaceAttachment.findUnique({
      where: { id, status: "ready", origin: "upload" },
      select: {
        workspaceId: true,
        uploadedById: true,
        chatThreadId: true,
        conversationId: true,
      },
    });
    if (
      !attachment ||
      attachment.workspaceId !== input.workspaceId ||
      attachment.uploadedById !== input.uploadedById
    ) {
      throw new AttachmentMessageError(
        400,
        "One or more attachments do not belong to this request.",
      );
    }
    const sameScope =
      "chatThreadId" in input.scope
        ? attachment.chatThreadId === input.scope.chatThreadId &&
          attachment.conversationId === null
        : attachment.conversationId === input.scope.conversationId &&
          attachment.chatThreadId === null;
    if (!sameScope) {
      throw new AttachmentMessageError(
        409,
        "One or more attachments already belong to another conversation.",
      );
    }
  }
}

function validImageMagic(mimeType: string, bytes: Buffer): boolean {
  if (mimeType === "image/png") {
    return bytes
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (mimeType === "image/jpeg")
    return (
      bytes.length >= 3 &&
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[2] === 0xff
    );
  if (mimeType === "image/gif")
    return (
      bytes.subarray(0, 6).toString("ascii") === "GIF87a" ||
      bytes.subarray(0, 6).toString("ascii") === "GIF89a"
    );
  return (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  );
}

type StoredAttachment = {
  id: string;
  workspaceId: string;
  name: string;
  storagePath: string;
  size: number;
  extractedText: string | null;
};

/** A document the model cannot read is explained to it, never a failed turn. */
function documentPart(
  attachment: StoredAttachment,
  document: DocumentText | null,
  available: number,
): { text: string; used: number } {
  const name = JSON.stringify(attachment.name);
  const unavailable = (reason: string) => ({
    text: `[Attachment ${name} could not be read: ${reason}.]`,
    used: 0,
  });
  if (!document) return unavailable("it is larger than 20 MB");
  if (available <= 0)
    return unavailable("the conversation's attachments are too long");
  if ("problem" in document)
    return unavailable(DOCUMENT_PROBLEMS[document.problem]);
  const text = document.text.slice(0, available);
  const cut = document.truncated || text.length < document.text.length;
  return {
    text: `[Begin attachment ${name}: extracted text, without images]\n${text}\n[End attachment ${name}${cut ? ": truncated, the rest was not read" : ""}]`,
    used: text.length,
  };
}

async function readAttachment(attachment: StoredAttachment): Promise<Buffer> {
  if (!Number.isSafeInteger(attachment.size) || attachment.size <= 0) {
    throw new AttachmentMessageError(500, "Attachment metadata is invalid.");
  }
  try {
    const bytes = Buffer.from(
      await new Response(
        readWorkspaceAttachment(
          attachment.workspaceId,
          attachment.storagePath,
          attachment.size,
        ),
      ).arrayBuffer(),
    );
    if (bytes.byteLength !== attachment.size) {
      throw new AttachmentMessageError(
        502,
        "Attachment storage returned incomplete data.",
      );
    }
    return bytes;
  } catch (error) {
    if (error instanceof AttachmentMessageError) throw error;
    throw new AttachmentMessageError(502, "Attachment storage is unavailable.");
  }
}

export async function hydrateWorkspaceAttachmentMessages(
  messages: readonly MessageLike[],
  input: {
    workspaceId: string;
    scope: AttachmentScope;
    signal?: AbortSignal;
  },
): Promise<MessageLike[]> {
  const ids = [
    ...new Set(
      messages.flatMap((message) => attachmentIdsFromParts(message.parts)),
    ),
  ];
  if (!ids.length)
    return messages.map((message) => ({
      ...message,
      parts: [...message.parts],
    }));

  const attachments = await db.workspaceAttachment.findMany({
    where: {
      id: { in: ids },
      workspaceId: input.workspaceId,
      status: "ready",
      ...scopeQuery(input.scope),
    },
    select: {
      id: true,
      workspaceId: true,
      name: true,
      mimeType: true,
      size: true,
      storagePath: true,
      extractedText: true,
    },
  });
  const byId = new Map(
    attachments.map((attachment) => [attachment.id, attachment]),
  );
  const reads = new Map<string, Promise<Buffer>>();
  let hydratedBytes = 0;
  let hydratedTextCharacters = 0;
  const documents: Array<{
    part: { type: "text"; text: string };
    attachment: StoredAttachment;
    mimeType: string;
  }> = [];

  const hydrated: MessageLike[] = [];
  for (const message of messages) {
    const parts: MessagePart[] = [];
    for (const part of message.parts) {
      const id = attachmentIdFromPart(part);
      if (!id) {
        parts.push({ ...part });
        continue;
      }
      const attachment = byId.get(id);
      if (!attachment) {
        // New file parts are validated when claimed. Historical parts can
        // outlive the attachment, but must never hydrate an out-of-scope file.
        parts.push({ type: "text", text: "[Attachment unavailable]" });
        continue;
      }
      const mimeType = attachmentMimeType(attachment.name, attachment.mimeType);
      if (!modelReadsAttachment(mimeType)) {
        throw new AttachmentMessageError(
          415,
          `Attachment type "${attachment.mimeType}" is not supported by this runtime.`,
        );
      }
      if (isDocumentType(mimeType)) {
        const pending = { type: "text" as const, text: "" };
        documents.push({ part: pending, attachment, mimeType });
        parts.push(pending);
        continue;
      }
      hydratedBytes += attachment.size;
      if (hydratedBytes > MAX_HYDRATED_BYTES) {
        throw new AttachmentMessageError(
          413,
          "Attachments exceed the 20 MB model input limit.",
        );
      }
      let read = reads.get(id);
      if (!read) {
        read = readAttachment(attachment);
        reads.set(id, read);
      }
      const bytes = await read;

      if (IMAGE_MIME_TYPES.has(mimeType)) {
        if (!validImageMagic(mimeType, bytes)) {
          throw new AttachmentMessageError(
            415,
            `Attachment "${attachment.name}" does not match its image type.`,
          );
        }
        parts.push(
          {
            type: "text",
            text: `[Attached image: ${JSON.stringify(attachment.name)}]`,
          },
          { type: "image", data: bytes.toString("base64"), mimeType },
        );
        continue;
      }

      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new AttachmentMessageError(
          415,
          `Attachment "${attachment.name}" is not valid UTF-8 text.`,
        );
      }
      hydratedTextCharacters += text.length;
      if (hydratedTextCharacters > MAX_HYDRATED_TEXT_CHARACTERS) {
        throw new AttachmentMessageError(
          413,
          "Text attachments exceed the 200,000 character model input limit.",
        );
      }
      parts.push({
        type: "text",
        text: `[Begin attachment ${JSON.stringify(attachment.name)}]\n${text}\n[End attachment ${JSON.stringify(attachment.name)}]`,
      });
    }
    hydrated.push({ ...message, parts });
  }
  // Documents share what text files left over, the latest ones first.
  let available = MAX_HYDRATED_TEXT_CHARACTERS - hydratedTextCharacters;
  const wait = AbortSignal.timeout(DOCUMENT_WAIT_MS);
  const signal = input.signal ? AbortSignal.any([wait, input.signal]) : wait;
  const read = await Promise.all(
    documents.reverse().map(async ({ part, attachment, mimeType }) => ({
      part,
      attachment,
      document:
        attachment.size > MAX_DOCUMENT_BYTES
          ? null
          : await documentText({
              attachment,
              mimeType,
              read: () => readAttachment(attachment),
              signal,
            }),
    })),
  );
  input.signal?.throwIfAborted();
  for (const { part, attachment, document } of read) {
    const { text, used } = documentPart(attachment, document, available);
    part.text = text;
    available -= used;
  }
  return hydrated;
}
