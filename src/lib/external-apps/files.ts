import "server-only";
import type { FileObject } from "openai/resources/files";
import { maxAgentAttachmentBytes } from "@/lib/agents/attachment-limits";
import {
  AttachmentStorageError,
  AttachmentTooLargeError,
  EmptyAttachmentError,
  readWorkspaceAttachment,
} from "@/lib/attachments/storage";
import {
  AttachmentWorkspaceUnavailableError,
  AttachmentWriteError,
  storeWorkspaceAttachment,
} from "@/lib/attachments/store";
import { modelReadsAttachment } from "@/lib/attachments/messages";
import { discardAttachments } from "@/lib/attachments/uploads";
import { db } from "@/lib/db";
import { mimeTypeForFilename } from "@/lib/file-preview";
import { StorageQuotaExceededError } from "@/lib/storage/user-quota";
import type { ExternalUserPrincipal } from "./auth";
import { ExternalAppError } from "./errors";
import type { InputFile } from "./input";
import { internalId, publicId, unixSeconds } from "./protocol";

/** Uploads are parsed in memory, unlike the console's streamed ones. */
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const ASSISTANT_FILE_BYTES = 20 * 1024 * 1024;
const PURPOSES = ["user_data", "assistants", "vision"] as const;

const attachmentFields = {
  id: true,
  workspaceId: true,
  name: true,
  mimeType: true,
  size: true,
  storagePath: true,
  createdAt: true,
  externalFile: { select: { purpose: true } },
} as const;

/** An upload of this end user, or a file in one of their conversations. */
async function ownedAttachment(principal: ExternalUserPrincipal, id: string) {
  const owner = {
    appId: principal.appId,
    subjectHash: principal.subjectHash,
  };
  const attachment = await db.workspaceAttachment.findFirst({
    where: {
      id: internalId("file", id) ?? "",
      workspaceId: principal.scope.id,
      status: "ready",
      OR: [
        { externalFile: { is: owner } },
        { conversation: { externalConversation: { is: owner } } },
        { chatThread: { externalConversation: { is: owner } } },
      ],
    },
    select: attachmentFields,
  });
  if (!attachment) throw new ExternalAppError("file_not_found");
  return attachment;
}
type OwnedAttachment = Awaited<ReturnType<typeof ownedAttachment>>;

function fileObject(file: OwnedAttachment): FileObject {
  return {
    id: publicId("file", file.id),
    object: "file",
    bytes: file.size,
    created_at: unixSeconds(file.createdAt),
    filename: file.name,
    purpose: (file.externalFile?.purpose ??
      "assistants_output") as FileObject["purpose"],
    status: "processed",
  };
}

function storageError(error: unknown): unknown {
  if (error instanceof StorageQuotaExceededError)
    return new ExternalAppError("storage_quota_exceeded");
  if (error instanceof AttachmentTooLargeError)
    return new ExternalAppError("request_too_large", { param: "file" });
  if (error instanceof EmptyAttachmentError)
    return new ExternalAppError("invalid_request", { param: "file" });
  if (error instanceof AttachmentWorkspaceUnavailableError)
    return new ExternalAppError("target_unavailable");
  if (
    error instanceof AttachmentStorageError ||
    error instanceof AttachmentWriteError
  )
    return new ExternalAppError("storage_unavailable");
  return error;
}

/** Clients often send a generic type, so the name decides then. */
function fileType(name: string, declared: string): string {
  const type = declared.split(";", 1)[0].trim().toLowerCase();
  return type && type !== "application/octet-stream"
    ? type.slice(0, 120)
    : mimeTypeForFilename(name);
}

async function uploadLimit() {
  return Math.min(MAX_UPLOAD_BYTES, await maxAgentAttachmentBytes());
}

export async function uploadExternalFile(
  principal: ExternalUserPrincipal,
  request: Request,
): Promise<FileObject> {
  const maxBytes = await uploadLimit();
  const form = await readForm(request, maxBytes + 64 * 1024);
  const file = form.get("file");
  const purpose = PURPOSES.find((value) => value === form.get("purpose"));
  if (!purpose)
    throw new ExternalAppError("invalid_request", { param: "purpose" });
  if (!(file instanceof File) || !file.name || file.name.length > 240)
    throw new ExternalAppError("invalid_request", { param: "file" });
  for (const name of form.keys())
    if (name !== "file" && name !== "purpose")
      throw new ExternalAppError("unsupported_parameter", { param: name });
  const attachment = await storeWorkspaceAttachment({
    workspaceId: principal.scope.id,
    uploaderId: principal.scope.actorUserId,
    accessUserId: principal.scope.actorUserId,
    uploaderOnly: true,
    filename: file.name,
    mimeType: fileType(file.name, file.type),
    body: file.stream(),
    announcedSize: file.size,
    maxBytes,
    signal: request.signal,
  }).catch((error: unknown) => {
    throw storageError(error);
  });
  try {
    await db.externalAppFile.create({
      data: {
        attachmentId: attachment.id,
        appId: principal.appId,
        subjectHash: principal.subjectHash,
        purpose,
      },
    });
  } catch (error) {
    await discardAttachments(principal.scope.id, principal.scope.actorUserId, [
      attachment.id,
    ]);
    throw error;
  }
  return fileObject({ ...attachment, externalFile: { purpose } });
}

async function readForm(request: Request, maxBytes: number) {
  let received = 0;
  const limited = request.body?.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > maxBytes) controller.error(new Error("too large"));
        else controller.enqueue(chunk);
      },
    }),
  );
  try {
    return await new Response(limited, {
      headers: { "content-type": request.headers.get("content-type") ?? "" },
    }).formData();
  } catch {
    throw received > maxBytes
      ? new ExternalAppError("request_too_large", { param: "file" })
      : new ExternalAppError("invalid_request", { param: "file" });
  }
}

export async function listExternalFiles(
  principal: ExternalUserPrincipal,
): Promise<FileObject[]> {
  const files = await db.externalAppFile.findMany({
    where: {
      appId: principal.appId,
      subjectHash: principal.subjectHash,
      attachment: { status: "ready" },
    },
    orderBy: [{ createdAt: "asc" }, { attachmentId: "asc" }],
    select: { attachment: { select: attachmentFields } },
  });
  return files.map((file) => fileObject(file.attachment));
}

export async function readExternalFile(
  principal: ExternalUserPrincipal,
  id: string,
): Promise<FileObject> {
  return fileObject(await ownedAttachment(principal, id));
}

export async function downloadExternalFile(
  principal: ExternalUserPrincipal,
  id: string,
): Promise<Response> {
  const file = await ownedAttachment(principal, id);
  return new Response(
    readWorkspaceAttachment(file.workspaceId, file.storagePath, file.size),
    {
      headers: {
        "cache-control": "private, no-store",
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
        "content-length": String(file.size),
        "content-type": file.mimeType,
        "x-content-type-options": "nosniff",
      },
    },
  );
}

export async function deleteExternalFile(
  principal: ExternalUserPrincipal,
  id: string,
) {
  const file = await ownedAttachment(principal, id);
  if (!file.externalFile) throw new ExternalAppError("file_in_use");
  await discardAttachments(principal.scope.id, principal.scope.actorUserId, [
    file.id,
  ]);
  return { id, object: "file" as const, deleted: true as const };
}

/**
 * Copies a turn's files into its conversation, so deleting an upload never
 * breaks a conversation and a file can be used in several of them.
 */
export async function storeTurnFiles(
  principal: ExternalUserPrincipal,
  files: readonly InputFile[],
  conversationId: string | undefined,
) {
  const assistant = principal.target.kind === "assistant";
  const maxBytes = Math.min(
    await maxAgentAttachmentBytes(),
    assistant ? ASSISTANT_FILE_BYTES : Number.POSITIVE_INFINITY,
  );
  const sources = [];
  for (const [index, file] of files.entries()) {
    if ("fileId" in file) {
      const owned = await ownedAttachment(principal, file.fileId);
      sources.push({
        name: owned.name,
        mimeType: owned.mimeType,
        size: owned.size,
        open: () =>
          readWorkspaceAttachment(
            owned.workspaceId,
            owned.storagePath,
            owned.size,
          ),
      });
    } else {
      const name =
        file.name ??
        `file-${index + 1}.${file.mimeType.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "bin"}`;
      sources.push({
        name,
        mimeType: fileType(name, file.mimeType),
        size: file.bytes.length,
        open: () => new Blob([new Uint8Array(file.bytes)]).stream(),
      });
    }
  }
  for (const source of sources) {
    if (assistant && !modelReadsAttachment(source.mimeType))
      throw new ExternalAppError("unsupported_file_type", { param: "input" });
    if (source.size > maxBytes)
      throw new ExternalAppError("request_too_large", { param: "input" });
  }
  const stored: Array<{ id: string; name: string; mimeType: string }> = [];
  try {
    for (const source of sources)
      stored.push(
        await storeWorkspaceAttachment({
          workspaceId: principal.scope.id,
          uploaderId: principal.scope.actorUserId,
          accessUserId: principal.scope.actorUserId,
          uploaderOnly: true,
          conversationId,
          filename: source.name,
          mimeType: source.mimeType,
          body: source.open(),
          announcedSize: source.size,
          maxBytes,
        }),
      );
    return stored;
  } catch (error) {
    await discardAttachments(
      principal.scope.id,
      principal.scope.actorUserId,
      stored.map((file) => file.id),
    );
    throw storageError(error);
  }
}

/** Removes every upload of an app before the app itself. */
export async function removeAppFiles(appId: string) {
  const files = await db.externalAppFile.findMany({
    where: { appId },
    select: {
      attachment: {
        select: { id: true, workspaceId: true, uploadedById: true },
      },
    },
  });
  for (const { attachment } of files)
    await discardAttachments(attachment.workspaceId, attachment.uploadedById, [
      attachment.id,
    ]);
  await db.externalAppFile.deleteMany({ where: { appId } });
}
