// @vitest-environment node
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const execFileAsync = promisify(execFile);

const mocks = vi.hoisted(() => ({
  sandbox: vi.fn(),
  resolveGrant: vi.fn(),
  dispatchFileTransfer: vi.fn(),
  maxAttachmentBytes: vi.fn(),
  logRequest: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    sandbox: { findFirst: mocks.sandbox },
  },
}));

vi.mock("@/lib/agents/runtime-grant", () => ({
  resolveAgentRuntimeGrant: mocks.resolveGrant,
}));

vi.mock("@/lib/sandboxes/tool-dispatch", () => ({
  dispatchSandboxFileTransfer: mocks.dispatchFileTransfer,
}));

vi.mock("@/lib/agents/attachment-limits", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/agents/attachment-limits")>();
  return {
    ...actual,
    maxAgentAttachmentBytes: mocks.maxAttachmentBytes,
  };
});

vi.mock("@/lib/observability/log", () => ({
  logRequest: mocks.logRequest,
}));

import { createAgentRuntimeToken } from "@/lib/agents/runtime-access";
import { piMcpExtensionSource } from "@/lib/agents/sandbox-runtime/mcp-extension";
import { SANDBOX_FILE_TRANSFER_TOOL } from "@/lib/agents/native-tools";
import {
  GET as sandboxFilesGet,
  PUT as sandboxFilesPut,
} from "@/app/api/v1/agent-runtime/sandboxes/[sandboxId]/files/route";

describe("sandbox binary file transfer route and Pi extension", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("AUTH_SECRET", "sandbox-file-transfer-test-secret");
    vi.stubEnv("TOOLPLANE_RUNTIME_TOKEN", "runtime-token-fixture");
    mocks.maxAttachmentBytes.mockResolvedValue(1_000_000_000);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("enforces token scope, safe paths, and attachment limits on /files GET and PUT", async () => {
    const token = await createAgentRuntimeToken({
      workspaceId: "ws-1",
      agentId: "agent-1",
      agentRevisionId: "rev-1",
      sandboxId: "sbx-session",
      conversationId: "conv-1",
      providerId: "prov-1",
      deploymentIds: [],
      externalSandboxIds: ["vm-1"],
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    mocks.resolveGrant.mockResolvedValue({
      externalSandboxTools: {
        "vm-1": [
          "sandbox_info",
          "list_dir",
          "read_file",
          "download_file",
          "write_file",
        ],
      },
    });
    mocks.sandbox.mockResolvedValue({
      id: "vm-1",
      kind: "vm",
      workspaceId: "ws-1",
      deploymentId: "dep-vm-1",
      deployment: {
        status: "running",
        mcpToolExposure: "all",
        mcpAllowedTools: [],
      },
    });
    mocks.dispatchFileTransfer.mockResolvedValue(
      Response.json({ path: "ok.bin", size: 4 }, { status: 201 }),
    );

    const unauth = await sandboxFilesGet(
      new NextRequest(
        "http://localhost/api/v1/agent-runtime/sandboxes/vm-1/files?path=a.bin",
      ),
      { params: Promise.resolve({ sandboxId: "vm-1" }) },
    );
    expect(unauth.status).toBe(401);

    const outOfScope = await sandboxFilesGet(
      new NextRequest(
        "http://localhost/api/v1/agent-runtime/sandboxes/vm-other/files?path=a.bin",
        { headers: { authorization: `Bearer ${token}` } },
      ),
      { params: Promise.resolve({ sandboxId: "vm-other" }) },
    );
    expect(outOfScope.status).toBe(403);

    for (const badPath of ["../secret", "/etc/passwd", "a/./b", "a\\b"]) {
      const bad = await sandboxFilesPut(
        new NextRequest(
          `http://localhost/api/v1/agent-runtime/sandboxes/vm-1/files?path=${encodeURIComponent(badPath)}`,
          {
            method: "PUT",
            headers: { authorization: `Bearer ${token}` },
            body: new Uint8Array([1, 2, 3]),
          },
        ),
        { params: Promise.resolve({ sandboxId: "vm-1" }) },
      );
      expect(bad.status).toBe(400);
    }

    mocks.maxAttachmentBytes.mockResolvedValue(100);
    const tooLarge = await sandboxFilesPut(
      new NextRequest(
        "http://localhost/api/v1/agent-runtime/sandboxes/vm-1/files?path=big.bin",
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${token}`,
            "x-toolplane-announced-size": "101",
          },
          body: new Uint8Array([1, 2, 3]),
        },
      ),
      { params: Promise.resolve({ sandboxId: "vm-1" }) },
    );
    expect(tooLarge.status).toBe(413);
    expect(mocks.dispatchFileTransfer).not.toHaveBeenCalled();

    const ok = await sandboxFilesPut(
      new NextRequest(
        "http://localhost/api/v1/agent-runtime/sandboxes/vm-1/files?path=sub/input.bin",
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${token}`,
            "x-toolplane-announced-size": "4",
          },
          body: new Uint8Array([1, 2, 3, 4]),
        },
      ),
      { params: Promise.resolve({ sandboxId: "vm-1" }) },
    );
    expect(ok.status).toBe(201);
    expect(mocks.dispatchFileTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: "push",
        path: "sub/input.bin",
        maxBytes: 100,
      }),
    );
  });

  it("streams 6 MiB and 0-byte files via sandbox_file_transfer without hitting the old 2 MB limit", async () => {
    const temp = await mkdtemp(join(tmpdir(), "tp-transfer-"));
    const workspaceRoot = join(temp, "workspace");
    const hostDir = join(temp, "host");
    await mkdir(workspaceRoot, { recursive: true });
    await mkdir(hostDir, { recursive: true });
    await copyFile(
      join(process.cwd(), "scripts", "a2a-sandbox-files.mjs"),
      join(hostDir, "a2a-sandbox-files.mjs"),
    );
    const factoryPath = join(hostDir, "pi-mcp.mjs");
    await writeFile(
      factoryPath,
      piMcpExtensionSource({ eventFd: 1, workspaceRoot }),
      "utf8",
    );

    const remoteFiles = new Map<string, Buffer>();
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (url.pathname === "/rpc" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const rpcReq = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (rpcReq.method === "tools/list") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpcReq.id,
              result: {
                tools: [
                  { name: "write_file", inputSchema: { type: "object" } },
                  { name: "download_file", inputSchema: { type: "object" } },
                ],
              },
            }),
          );
          return;
        }
      }
      if (url.pathname === "/files") {
        const remotePath = url.searchParams.get("path") || "";
        if (req.method === "PUT") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const body = Buffer.concat(chunks);
          if (body.length > 8_000_000) {
            res.writeHead(413, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "File exceeds the 8 MB limit." }));
            return;
          }
          remoteFiles.set(remotePath, body);
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ path: remotePath, size: body.length }));
          return;
        }
        if (req.method === "GET") {
          const stored = remoteFiles.get(remotePath);
          if (!stored) {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "File not found." }));
            return;
          }
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": String(stored.length),
            "x-toolplane-file-size": String(stored.length),
          });
          res.end(stored);
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const addr = server.address();
    if (!addr || typeof addr === "string")
      throw new Error("Expected ephemeral port");
    const base = `http://127.0.0.1:${addr.port}`;

    const runInNode = async (script: string) => {
      const driverPath = join(hostDir, "driver.mjs");
      await writeFile(driverPath, script, "utf8");
      const { stdout } = await execFileAsync(process.execPath, [driverPath], {
        cwd: workspaceRoot,
        env: {
          ...process.env,
          TOOLPLANE_RUNTIME_TOKEN: "runtime-token-fixture",
        },
      });
      return JSON.parse(stdout.trim().split("\n").at(-1) ?? "null");
    };

    try {
      // 6 MiB binary push + pull roundtrip + 0-byte roundtrip + negative checks in real Node.
      const large = randomBytes(6 * 1024 * 1024);
      const expectedHash = createHash("sha256").update(large).digest("hex");
      await writeFile(join(workspaceRoot, "photo.bin"), large);
      await writeFile(join(workspaceRoot, "empty.bin"), Buffer.alloc(0));
      await symlink("/etc/passwd", join(workspaceRoot, "escape-link"));
      await mkdir(join(workspaceRoot, ".toolplane"), { recursive: true });
      await writeFile(join(workspaceRoot, ".toolplane/secret"), "x");

      const report = await runInNode(`
import assert from 'node:assert/strict';
import { createPiMcpTools } from './pi-mcp.mjs';

const tools = await createPiMcpTools({
  servers: [
    {
      name: 'computer',
      deploymentId: 'dep-1',
      sandboxId: 'vm-1',
      url: ${JSON.stringify(`${base}/rpc`)},
      filesUrl: ${JSON.stringify(`${base}/files`)},
    },
  ],
  resultFileBytes: 8_000_000,
});
const transfer = tools.find((tool) => tool.name === ${JSON.stringify(SANDBOX_FILE_TRANSFER_TOOL)});
assert.ok(transfer);

const pushed = await transfer.execute('call-1', {
  sandbox: 'vm-1',
  direction: 'push',
  localPath: 'photo.bin',
  remotePath: 'inputs/photo.bin',
});
const pulled = await transfer.execute('call-2', {
  sandbox: 'vm-1',
  direction: 'pull',
  remotePath: 'inputs/photo.bin',
  localPath: 'outputs/photo-back.bin',
});
const pushedEmpty = await transfer.execute('call-3', {
  sandbox: 'vm-1',
  direction: 'push',
  localPath: 'empty.bin',
  remotePath: 'inputs/empty.bin',
});
const pulledEmpty = await transfer.execute('call-4', {
  sandbox: 'vm-1',
  direction: 'pull',
  remotePath: 'inputs/empty.bin',
  localPath: 'outputs/empty.bin',
});
let missingErr = '';
try {
  await transfer.execute('call-5', {
    sandbox: 'vm-1',
    direction: 'pull',
    remotePath: 'missing.bin',
    localPath: 'outputs/missing.bin',
  });
} catch (error) {
  missingErr = String(error?.message ?? error);
}
let symlinkErr = '';
try {
  await transfer.execute('call-6', {
    sandbox: 'vm-1',
    direction: 'push',
    localPath: 'escape-link',
    remotePath: 'bad.bin',
  });
} catch (error) {
  symlinkErr = String(error?.message ?? error);
}
let privateErr = '';
try {
  await transfer.execute('call-7', {
    sandbox: 'vm-1',
    direction: 'push',
    localPath: '.toolplane/secret',
    remotePath: 'bad.bin',
  });
} catch (error) {
  privateErr = String(error?.message ?? error);
}
process.stdout.write('\\n' + JSON.stringify({
  pushed: pushed.details,
  pulled: pulled.details,
  pushedEmpty: pushedEmpty.details,
  pulledEmpty: pulledEmpty.details,
  missingErr,
  symlinkErr,
  privateErr,
}) + '\\n');
`);

      expect(report.pushed).toMatchObject({
        path: "inputs/photo.bin",
        size: large.length,
        sha256: expectedHash,
      });
      expect(remoteFiles.get("inputs/photo.bin")?.equals(large)).toBe(true);
      expect(report.pulled).toMatchObject({
        size: large.length,
        sha256: expectedHash,
      });
      expect(
        (await readFile(join(workspaceRoot, "outputs/photo-back.bin"))).equals(
          large,
        ),
      ).toBe(true);
      expect(report.pushedEmpty).toMatchObject({ size: 0 });
      expect(report.pulledEmpty).toMatchObject({ size: 0 });
      expect(report.missingErr).toMatch(/File not found\./);
      expect(report.missingErr).not.toMatch(/compress or split/);
      expect(report.symlinkErr).toBeTruthy();
      expect(report.privateErr).toMatch(/runtime state/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(temp, { recursive: true, force: true });
    }
  });
});
