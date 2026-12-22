import "server-only";
import { execFile } from "node:child_process";
import path from "node:path";
import { z } from "zod";
import { getDocumentService, recognizeDocument } from "./document-service";
import { DOCUMENT_TYPES, MAX_DOCUMENT_CHARACTERS } from "./document-types";

const EXTRACTOR = path.join(process.cwd(), "scripts", "document-text.mjs");
const TIMEOUT_MS = 20_000;
const MAX_HEAP_MIB = 256;
const MAX_RUNNING = 2;
const MAX_CACHED = 16;

const resultSchema = z.union([
  z.object({ text: z.string(), truncated: z.boolean(), scanned: z.boolean() }),
  z.object({ problem: z.enum(["encrypted", "empty", "unreadable"]) }),
]);
type LocalText = z.infer<typeof resultSchema> | { problem: "interrupted" };
export type DocumentProblem =
  | Extract<LocalText, { problem: string }>["problem"]
  | "unsupported"
  | "pending"
  | "failed";
export type DocumentText =
  | { text: string; truncated: boolean }
  | { problem: DocumentProblem };

const running = new Set<Promise<LocalText>>();
// Every turn rereads the whole conversation; stored files never change.
const cache = new Map<string, LocalText>();

function runExtractor(kind: string, bytes: Buffer): Promise<LocalText> {
  const { promise, resolve } = Promise.withResolvers<LocalText>();
  const child = execFile(
    process.execPath,
    [
      "--permission",
      `--allow-fs-read=${EXTRACTOR}`,
      `--allow-fs-read=${path.join(process.cwd(), "node_modules")}`,
      `--max-old-space-size=${MAX_HEAP_MIB}`,
      EXTRACTOR,
      kind,
      String(MAX_DOCUMENT_CHARACTERS),
    ],
    {
      env: { NODE_ENV: "production" },
      timeout: TIMEOUT_MS,
      killSignal: "SIGKILL",
      // JSON escapes a character into six bytes at most.
      maxBuffer: MAX_DOCUMENT_CHARACTERS * 6 + 1024,
    },
    (error, stdout) =>
      resolve(
        error
          ? { problem: "interrupted" }
          : resultSchema.parse(JSON.parse(stdout)),
      ),
  );
  // The process can end before it has read everything; its exit is the result.
  child.stdin?.on("error", () => {});
  child.stdin?.end(bytes);
  return promise;
}

async function extractLocally(
  key: string,
  kind: string,
  read: () => Promise<Buffer>,
): Promise<LocalText> {
  const cached = cache.get(key);
  if (cached) return cached;
  while (running.size >= MAX_RUNNING)
    await Promise.allSettled([Promise.race(running)]);
  const run = read().then((bytes) => runExtractor(kind, bytes));
  running.add(run);
  try {
    const result = await run;
    if (!("problem" in result) || result.problem !== "interrupted") {
      cache.set(key, result);
      if (cache.size > MAX_CACHED)
        cache.delete(cache.keys().next().value as string);
    }
    return result;
  } finally {
    running.delete(run);
  }
}

/** Text of a stored document; `signal` only ends the wait for the service. */
export async function documentText(input: {
  attachment: {
    id: string;
    workspaceId: string;
    storagePath: string;
    extractedText: string | null;
  };
  mimeType: string;
  read: () => Promise<Buffer>;
  signal: AbortSignal;
}): Promise<DocumentText> {
  const { attachment, mimeType, read, signal } = input;
  const { local: parser, service: recognizable } = DOCUMENT_TYPES[mimeType];
  if (attachment.extractedText !== null)
    return recognized(attachment.extractedText);

  const local = parser
    ? await extractLocally(
        `${attachment.workspaceId}/${attachment.storagePath}`,
        parser,
        read,
      )
    : null;
  const readable = local && "text" in local ? local : null;
  if (readable && !readable.scanned) return readable;
  if (
    local &&
    "problem" in local &&
    (local.problem === "encrypted" || local.problem === "unreadable")
  )
    return local;

  const service = recognizable ? await getDocumentService() : null;
  if (!service) return local ?? { problem: "unsupported" };
  const result = await recognizeDocument(service, {
    attachment,
    mimeType,
    read,
    signal,
  });
  if ("text" in result) return recognized(result.text);
  // The few pages of a scan that do have text are better than nothing.
  return readable ?? result;
}

function recognized(text: string): DocumentText {
  return text
    ? { text, truncated: text.length >= MAX_DOCUMENT_CHARACTERS }
    : { problem: "empty" };
}
