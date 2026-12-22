// @vitest-environment node
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { buffer, json } from "node:stream/consumers";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { pdfWithPages } from "../fixtures/pdf";

const settings = vi.hoisted(() => new Map<string, string>());
const saved = vi.hoisted(() => new Map<string, string>());
vi.mock("@/lib/db", () => {
  const systemSetting = {
    findUnique: async ({ where }: { where: { key: string } }) => {
      const value = settings.get(where.key);
      return value === undefined ? null : { value };
    },
    upsert: async ({ create }: { create: { key: string; value: string } }) => {
      settings.set(create.key, create.value);
    },
  };
  return {
    db: {
      systemSetting,
      workspaceAttachment: {
        updateMany: async (input: {
          where: { id: string };
          data: { extractedText: string };
        }) => saved.set(input.where.id, input.data.extractedText),
      },
      $transaction: async (run: (tx: object) => Promise<void>) =>
        run({ systemSetting }),
    },
  };
});
vi.mock("@/lib/observability/audit", () => ({ writeAudit: vi.fn() }));
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

import { writeAudit } from "@/lib/observability/audit";
import {
  DOCUMENT_SERVICE_SETTING_KEY,
  saveDocumentService,
} from "@/lib/attachments/document-service";
import { documentText } from "@/lib/attachments/document-text";

const PDF = "application/pdf";
const XLSX =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const KEY = "mp_secret";

/** A ModalPlane server that keeps what it is given until told to delete it. */
const assets = new Map<string, Buffer>();
const tasks = new Map<string, object>();
const authorizations: Array<string | undefined> = [];
let uploadNames: string[] = [];
let submitted = 0;
let outcome = "succeeded";
let gate: Promise<void> | null = null;

async function answer(req: IncomingMessage): Promise<[number, unknown?]> {
  authorizations.push(req.headers.authorization);
  if (req.headers.authorization !== `Bearer ${KEY}`) return [401];
  const [, , , kind, id] = (req.url ?? "").split("/");
  if (kind === "models")
    return [
      200,
      {
        items: [
          {
            id: "parser",
            operation: "document.parse",
            inputs: [{ name: "document", mimeTypes: [PDF, XLSX] }],
          },
        ],
      },
    ];
  if (kind === "uploads" && req.method === "POST") {
    const { filename } = (await json(req)) as { filename: string };
    const asset = { id: randomUUID() };
    uploadNames.push(filename);
    assets.set(asset.id, Buffer.alloc(0));
    return [201, { asset }];
  }
  if (kind === "uploads") {
    assets.set(id, await buffer(req));
    await gate;
    return [200, {}];
  }
  if (kind === "tasks" && req.method === "POST") {
    submitted += 1;
    const output = randomUUID();
    assets.set(
      output,
      Buffer.from("| Region | 1200 |\n\n![chart](/api/v1/assets/x/download)"),
    );
    const task = {
      id: randomUUID(),
      status: outcome,
      errorCode: null,
      result: { outputs: [{ assetId: output, mimeType: "text/markdown" }] },
    };
    tasks.set(task.id, task);
    const queued = { ...task, status: "queued", result: null };
    return [202, { task: queued, reused: false }];
  }
  const store = kind === "tasks" ? tasks : assets;
  if (req.method === "DELETE") return [store.delete(id) ? 204 : 404];
  return [200, store.get(id)];
}

const server = createServer((req, res) => {
  void answer(req).then(([status, body]) => {
    res.writeHead(status);
    res.end(Buffer.isBuffer(body) ? body : body && JSON.stringify(body));
  });
});
let url = "";

function read(mimeType: string, id: string, signal?: AbortSignal) {
  return documentText({
    attachment: {
      id,
      workspaceId: "workspace",
      storagePath: id,
      extractedText: saved.get(id) ?? null,
    },
    mimeType,
    read: async () =>
      mimeType === PDF ? pdfWithPages([""]) : Buffer.from("x"),
    signal: signal ?? new AbortController().signal,
  });
}

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", "test-auth-secret");
  settings.set(
    "transport.policy",
    JSON.stringify({ allowHttp: true, a2aInlineBytes: 1_048_576 }),
  );
  const { promise, resolve } = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", resolve);
  await promise;
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  outcome = "succeeded";
  gate = null;
  submitted = 0;
  uploadNames = [];
  await saveDocumentService({ url, apiKey: KEY }, "admin");
});

it("keeps its key encrypted and never sends it to another server", async () => {
  expect(settings.get(DOCUMENT_SERVICE_SETTING_KEY)).not.toContain(KEY);
  expect(JSON.stringify(vi.mocked(writeAudit).mock.calls)).not.toContain(KEY);
  await saveDocumentService({ url, apiKey: "" }, "admin");
  const before = authorizations.length;
  await expect(
    saveDocumentService(
      { url: url.replace("127.0.0.1", "localhost"), apiKey: "" },
      "admin",
    ),
  ).rejects.toMatchObject({ code: "keyRequired" });
  expect(authorizations).toHaveLength(before);
  await expect(
    saveDocumentService({ url, apiKey: "wrong" }, "admin"),
  ).rejects.toMatchObject({ code: "connectionFailed" });
  await expect(
    saveDocumentService({ url: `${url}/mcp`, apiKey: KEY }, "admin"),
  ).rejects.toMatchObject({ code: "invalidUrl" });
});

it("reads spreadsheets and scans once and leaves no copy behind", async () => {
  for (const [type, name] of [
    [XLSX, "document.xlsx"],
    [PDF, "document.pdf"],
  ]) {
    const id = randomUUID();
    const expected = { text: "| Region | 1200 |\n\nchart", truncated: false };
    expect(await read(type, id)).toEqual(expected);
    expect(await read(type, id)).toEqual(expected);
    expect(uploadNames.at(-1)).toBe(name);
  }
  expect(submitted).toBe(2);
  expect([assets.size, tasks.size]).toEqual([0, 0]);
});

it("does not hold a turn for a slow document and finishes it for the next", async () => {
  const release = Promise.withResolvers<void>();
  gate = release.promise;
  const id = randomUUID();
  const turn = new AbortController();
  const waiting = read(XLSX, id, turn.signal);
  turn.abort();
  expect(await waiting).toEqual({ problem: "pending" });
  const next = read(XLSX, id);
  release.resolve();
  expect(await next).toMatchObject({ text: expect.stringContaining("1200") });
  expect(submitted).toBe(1);
});

it("reports a failed document without retrying it on every turn", async () => {
  outcome = "failed";
  const id = randomUUID();
  expect(await read(XLSX, id)).toEqual({ problem: "failed" });
  expect(await read(XLSX, id)).toEqual({ problem: "failed" });
  expect(submitted).toBe(1);
  expect([assets.size, tasks.size]).toEqual([0, 0]);
});
