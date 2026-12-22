import "server-only";
import { execFile } from "node:child_process";
import path from "node:path";
import { z } from "zod";

const EXTRACTOR = path.join(process.cwd(), "scripts", "document-text.mjs");
const TIMEOUT_MS = 20_000;
const MAX_HEAP_MIB = 256;
const MAX_RUNNING = 2;
const MAX_CACHED = 16;

const KINDS = new Map([
  ["application/pdf", "pdf"],
  ["application/msword", "word"],
  [
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "word",
  ],
]);
export const isDocumentType = (mimeType: string) => KINDS.has(mimeType);

const resultSchema = z.union([
  z.object({ text: z.string(), truncated: z.boolean() }),
  z.object({ problem: z.enum(["encrypted", "empty", "unreadable"]) }),
]);
export type DocumentText =
  | z.infer<typeof resultSchema>
  | { problem: "interrupted" };

const running = new Set<Promise<DocumentText>>();
// Every turn rereads the whole conversation; stored files never change.
const cache = new Map<string, DocumentText>();

function runExtractor(
  kind: string,
  bytes: Buffer,
  limit: number,
): Promise<DocumentText> {
  const { promise, resolve } = Promise.withResolvers<DocumentText>();
  const child = execFile(
    process.execPath,
    [
      "--permission",
      `--allow-fs-read=${EXTRACTOR}`,
      `--allow-fs-read=${path.join(process.cwd(), "node_modules")}`,
      `--max-old-space-size=${MAX_HEAP_MIB}`,
      EXTRACTOR,
      kind,
      String(limit),
    ],
    {
      env: { NODE_ENV: "production" },
      timeout: TIMEOUT_MS,
      killSignal: "SIGKILL",
      // JSON escapes a character into six bytes at most.
      maxBuffer: limit * 6 + 1024,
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

/** Text of a stored PDF or Word file; `key` identifies its immutable content. */
export async function extractDocumentText(input: {
  key: string;
  mimeType: string;
  limit: number;
  read: () => Promise<Buffer>;
}): Promise<DocumentText> {
  const kind = KINDS.get(input.mimeType);
  if (!kind) throw new Error("Not a document type");
  const cached = cache.get(input.key);
  if (cached) return cached;
  const bytes = await input.read();
  while (running.size >= MAX_RUNNING) await Promise.race(running);
  const run = runExtractor(kind, bytes, input.limit);
  running.add(run);
  try {
    const result = await run;
    if (!("problem" in result) || result.problem !== "interrupted") {
      cache.set(input.key, result);
      if (cache.size > MAX_CACHED)
        cache.delete(cache.keys().next().value as string);
    }
    return result;
  } finally {
    running.delete(run);
  }
}
