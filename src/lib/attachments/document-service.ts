import "server-only";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { getTransportSettings } from "@/lib/admin/transport-settings";
import { db } from "@/lib/db";
import { writeAudit } from "@/lib/observability/audit";
import { logSystemEvent } from "@/lib/observability/system";
import {
  decryptSecretText,
  encryptSecretText,
  type SecretEnvelope,
} from "@/lib/security/secrets";
import { DOCUMENT_TYPES, MAX_DOCUMENT_CHARACTERS } from "./document-types";

// A ModalPlane server: it recognizes scans and reads Office files that
// scripts/document-text.mjs cannot.
export const DOCUMENT_SERVICE_SETTING_KEY = "documents.service";
const REQUEST_TIMEOUT_MS = 60_000;
const POLL_MS = 2_000;
const MAX_POLL_FAILURES = 10;
const JOB_TIMEOUT_MS = 30 * 60_000;
const RETRY_AFTER_MS = 10 * 60_000;
const MAX_JOBS = 2;

type DocumentService = { url: string; apiKey: string };

const storedSchema = z.object({
  v: z.literal(1),
  url: z.string(),
  encryptedApiKey: z.unknown(),
});

export async function getDocumentService(): Promise<DocumentService | null> {
  const row = await db.systemSetting.findUnique({
    where: { key: DOCUMENT_SERVICE_SETTING_KEY },
    select: { value: true },
  });
  if (!row) return null;
  try {
    const { url, encryptedApiKey } = storedSchema.parse(JSON.parse(row.value));
    return { url, apiKey: decryptSecretText(encryptedApiKey) };
  } catch (error) {
    // Conversations go on without it until an administrator enters it again.
    logSystemEvent("attachments.document_service.unreadable_setting", {
      error,
      level: "warn",
    });
    return null;
  }
}

export type DocumentServiceErrorCode =
  | "invalidUrl"
  | "keyRequired"
  | "connectionFailed"
  | "noParser";
export class DocumentServiceError extends Error {
  constructor(readonly code: DocumentServiceErrorCode) {
    super(code);
    this.name = "DocumentServiceError";
  }
}

async function serviceOrigin(raw: string): Promise<string> {
  const url = URL.parse(raw.trim());
  const { allowHttp } = await getTransportSettings();
  if (
    !url ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    !(url.protocol === "https:" || (allowHttp && url.protocol === "http:"))
  )
    throw new DocumentServiceError("invalidUrl");
  return url.origin;
}

/** Saves the service only once it answers and offers document parsing. */
export async function saveDocumentService(
  input: { url: string; apiKey: string },
  actorId: string,
) {
  const url = await serviceOrigin(input.url);
  const current = await getDocumentService();
  // A stored key is never sent to a different server.
  const apiKey =
    input.apiKey.trim() || (current?.url === url ? current.apiKey : "");
  if (!apiKey) throw new DocumentServiceError("keyRequired");
  let parsers: Parser[];
  try {
    parsers = await documentParsers({ url, apiKey });
  } catch {
    throw new DocumentServiceError("connectionFailed");
  }
  if (!parsers.length) throw new DocumentServiceError("noParser");
  await writeSetting(
    { url, encryptedApiKey: encryptSecretText(apiKey) },
    actorId,
  );
}

export async function removeDocumentService(actorId: string) {
  await writeSetting(null, actorId);
}

async function writeSetting(
  value: { url: string; encryptedApiKey: SecretEnvelope } | null,
  actorId: string,
) {
  const key = DOCUMENT_SERVICE_SETTING_KEY;
  const serialized = value && JSON.stringify({ v: 1, ...value });
  await db.$transaction(async (tx) => {
    if (serialized)
      await tx.systemSetting.upsert({
        where: { key },
        create: { key, value: serialized },
        update: { value: serialized },
      });
    else await tx.systemSetting.deleteMany({ where: { key } });
    await writeAudit(tx, {
      actorId,
      action: value ? "setting.changed" : "setting.reset",
      targetType: "systemSetting",
      targetId: key,
      changes: { after: value && { url: value.url } },
    });
  });
}

async function request(
  service: DocumentService,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const response = await fetch(`${service.url}/api/v1${path}`, {
    ...init,
    headers: { ...init.headers, authorization: `Bearer ${service.apiKey}` },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.ok) return response;
  await response.body?.cancel();
  throw new Error(`Document service answered ${response.status}`);
}

const modelsSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      operation: z.string(),
      inputs: z.array(
        z.object({
          name: z.string(),
          mimeTypes: z.array(z.string()).optional(),
        }),
      ),
    }),
  ),
});
type Parser = z.infer<typeof modelsSchema>["items"][number];

async function documentParsers(service: DocumentService): Promise<Parser[]> {
  const response = await request(service, "/models");
  const { items } = modelsSchema.parse(await response.json());
  return items.filter((item) => item.operation === "document.parse");
}

const uploadSchema = z.object({ asset: z.object({ id: z.uuid() }) });
const taskSchema = z.object({
  id: z.uuid(),
  status: z.string(),
  errorCode: z.string().nullable(),
  result: z
    .object({
      outputs: z.array(z.object({ assetId: z.uuid(), mimeType: z.string() })),
    })
    .nullable(),
});
type Task = z.infer<typeof taskSchema>;
const submittedSchema = z.object({ task: taskSchema });

async function parseRemotely(
  service: DocumentService,
  mimeType: string,
  bytes: Buffer,
): Promise<string> {
  const parser = (await documentParsers(service)).find((item) =>
    item.inputs.some((input) => input.mimeTypes?.includes(mimeType)),
  );
  const slot = parser?.inputs.find((input) =>
    input.mimeTypes?.includes(mimeType),
  );
  if (!parser || !slot) throw new Error("Document service has no parser");
  const json = { "content-type": "application/json" };
  // The name stays here: only the type matters to the service.
  const upload = await request(service, "/uploads", {
    method: "POST",
    headers: json,
    body: JSON.stringify({
      filename: `document.${DOCUMENT_TYPES[mimeType].extension}`,
      byteSize: bytes.length,
    }),
  });
  const { asset } = uploadSchema.parse(await upload.json());
  let task: Task | undefined;
  try {
    await request(service, `/uploads/${asset.id}/content`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array(bytes),
    });
    const submitted = await request(service, "/tasks", {
      method: "POST",
      headers: { ...json, "idempotency-key": `toolplane-${randomUUID()}` },
      body: JSON.stringify({
        operation: "document.parse",
        deploymentId: parser.id,
        inputs: [{ slot: slot.name, type: "asset", assetId: asset.id }],
        parameters: {},
      }),
    });
    task = submittedSchema.parse(await submitted.json()).task;
    const deadline = Date.now() + JOB_TIMEOUT_MS;
    let pollFailures = 0;
    while (["queued", "running"].includes(task.status)) {
      if (Date.now() > deadline) throw new Error("Document service timed out");
      await sleep(POLL_MS);
      try {
        const polled = await request(service, `/tasks/${task.id}`);
        task = taskSchema.parse(await polled.json());
        pollFailures = 0;
      } catch (error) {
        pollFailures += 1;
        if (pollFailures >= MAX_POLL_FAILURES) throw error;
      }
    }
    const output = task.result?.outputs.find(
      (item) => item.mimeType === "text/markdown",
    );
    if (task.status !== "succeeded" || !output)
      throw new Error(
        `Document parsing ended as ${task.status} (${task.errorCode})`,
      );
    const markdown = await request(
      service,
      `/assets/${output.assetId}/download`,
      { headers: { range: `bytes=0-${MAX_DOCUMENT_CHARACTERS * 4 - 1}` } },
    );
    return (
      (await markdown.text())
        // Extracted pictures live on the service and are about to be deleted.
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replaceAll("\0", "")
        .trim()
        .slice(0, MAX_DOCUMENT_CHARACTERS)
    );
  } finally {
    await discard(service, asset.id, task);
  }
}

/** The service must not keep a copy of the workspace's document. */
async function discard(
  service: DocumentService,
  assetId: string,
  task: Task | undefined,
) {
  const outputs = task?.result?.outputs.map((output) => output.assetId) ?? [];
  // Assets can only go once no task refers to them.
  for (const path of [
    ...(task ? [`/tasks/${task.id}`] : []),
    ...[assetId, ...outputs].map((id) => `/assets/${id}`),
  ])
    try {
      await request(service, path, { method: "DELETE" });
    } catch (error) {
      logSystemEvent("attachments.document_service.cleanup_failed", {
        error,
        level: "warn",
        attributes: { path },
      });
    }
}

export type RecognizedText =
  | { text: string }
  | { problem: "pending" | "failed" };
const jobs = new Map<string, Promise<RecognizedText>>();
const running = new Set<Promise<string>>();
const failures = new Map<string, number>();

async function runJob(
  service: DocumentService,
  attachment: { id: string; workspaceId: string },
  mimeType: string,
  read: () => Promise<Buffer>,
): Promise<RecognizedText> {
  try {
    while (running.size >= MAX_JOBS)
      await Promise.allSettled([Promise.race(running)]);
    const parsing = read().then((bytes) =>
      parseRemotely(service, mimeType, bytes),
    );
    running.add(parsing);
    const text = await parsing.finally(() => running.delete(parsing));
    await db.workspaceAttachment.updateMany({
      where: { id: attachment.id },
      data: { extractedText: text },
    });
    return { text };
  } catch (error) {
    failures.set(attachment.id, Date.now());
    logSystemEvent("attachments.document_service.failed", {
      error,
      level: "warn",
      workspaceId: attachment.workspaceId,
      attributes: { attachmentId: attachment.id },
    });
    return { problem: "failed" };
  } finally {
    jobs.delete(attachment.id);
  }
}

/**
 * Has the service read a stored document and keeps the text with it. The work
 * outlives `signal`, so a later turn finds the text of a slow document.
 */
export async function recognizeDocument(
  service: DocumentService,
  input: {
    attachment: { id: string; workspaceId: string };
    mimeType: string;
    read: () => Promise<Buffer>;
    signal: AbortSignal;
  },
): Promise<RecognizedText> {
  const { id } = input.attachment;
  let job = jobs.get(id);
  if (!job) {
    if (Date.now() - (failures.get(id) ?? 0) < RETRY_AFTER_MS)
      return { problem: "failed" };
    failures.delete(id);
    job = runJob(service, input.attachment, input.mimeType, input.read);
    jobs.set(id, job);
  }
  const { promise: stopped, resolve } = Promise.withResolvers<RecognizedText>();
  const stop = () => resolve({ problem: "pending" });
  if (input.signal.aborted) stop();
  input.signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([job, stopped]);
  } finally {
    input.signal.removeEventListener("abort", stop);
  }
}
