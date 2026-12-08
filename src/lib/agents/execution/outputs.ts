import "server-only";
import { posix } from "node:path";
import type { A2ATask } from "@prisma/client";
import { publishLocalArtifact } from "@/lib/a2a/local-artifacts";
import {
  listSandboxFiles,
  type LocalTaskSandboxLease,
} from "@/lib/a2a/local-sandbox";
import { db } from "@/lib/db";
import { mimeTypeForFilename } from "@/lib/file-preview";
import { recordEvent } from "@/lib/observability/events";
import { publishedFileIds } from "./reply-artifacts";

const OUTPUTS_DIRECTORY = "outputs";
const MAX_OUTPUT_FILES = 8;
const MAX_DEDUP_HEADROOM = 20;
const MAX_FILENAME_LENGTH = 100;

export function outputsInstruction(workspaceRoot: string) {
  return `Deliverables: files you create or update under ${workspaceRoot}/${OUTPUTS_DIRECTORY}/ during this task are attached to your reply automatically when the turn completes (at most ${MAX_OUTPUT_FILES} files; do not also publish them with a2a_publish_artifact).`;
}

// The artifact schema counts UTF-16 units. Never split a surrogate pair at the cut.
function prefix(value: string, limit: number) {
  if (value.length <= limit) return value;
  const last = value.charCodeAt(limit - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

function outputFilename(path: string) {
  const name = posix.basename(path);
  if (name.length <= MAX_FILENAME_LENGTH) return name;
  const extension = posix.extname(name);
  const stemMinimum = (name.codePointAt(0) ?? 0) > 0xffff ? 2 : 1;
  const suffix = prefix(extension, MAX_FILENAME_LENGTH - stemMinimum);
  return (
    prefix(
      name.slice(0, name.length - extension.length),
      MAX_FILENAME_LENGTH - suffix.length,
    ) + suffix
  );
}

async function loadPublishedArtifactFiles(
  taskId: string,
): Promise<{ size: number; sha256: string }[]> {
  // Re-read the persisted snapshot because `row` predates turn-time tool calls.
  const latest = await db.a2ATask.findUnique({
    where: { id: taskId },
    select: { snapshot: true },
  });
  const fileIds = latest ? [...new Set(publishedFileIds(latest.snapshot))] : [];
  if (!fileIds.length) return [];
  const rows = await db.a2ATaskFile.findMany({
    where: {
      taskId,
      id: { in: fileIds },
      status: "ready",
      size: { not: null },
      sha256: { not: null },
    },
    select: { size: true, sha256: true },
  });
  return rows.filter(
    (file): file is { size: number; sha256: string } =>
      file.size !== null && file.sha256 !== null,
  );
}

export async function publishTurnOutputs(
  row: A2ATask,
  signal: AbortSignal,
  lease?: LocalTaskSandboxLease,
) {
  const published = await loadPublishedArtifactFiles(row.id);
  const publishedHashes = new Set(published.map((file) => file.sha256));
  const hashSizes = [
    ...new Set(
      published
        .map((file) => file.size)
        .filter((size) => Number.isSafeInteger(size) && size > 0),
    ),
  ];
  const listLimit =
    MAX_OUTPUT_FILES + Math.min(publishedHashes.size, MAX_DEDUP_HEADROOM);
  const { files, truncated } = await listSandboxFiles(
    row,
    OUTPUTS_DIRECTORY,
    {
      maxEntries: listLimit,
      newerThanMs: row.createdAt.getTime(),
      ...(hashSizes.length ? { hashSizes } : {}),
    },
    signal,
    lease,
  );
  if (!files.length) return;
  const unpublished = files.filter(
    (file) => !(file.sha256 && publishedHashes.has(file.sha256)),
  );
  if (!unpublished.length) return;
  const selected = unpublished.slice(0, MAX_OUTPUT_FILES);
  if (truncated || unpublished.length > MAX_OUTPUT_FILES) {
    await recordEvent({
      domain: "agent",
      eventName: "agent.outputs.truncated",
      level: "info",
      taskId: row.id,
    });
  }
  if (!row.leaseToken) throw new Error("Not a claimed local task.");
  await publishLocalArtifact(row.id, row.leaseToken, {
    artifactId: "toolplane-outputs",
    name: OUTPUTS_DIRECTORY,
    parts: selected.map(({ path }) => ({
      path: `${OUTPUTS_DIRECTORY}/${path}`,
      filename: outputFilename(path),
      mediaType: mimeTypeForFilename(path),
    })),
  });
}
