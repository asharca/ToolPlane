// @vitest-environment node
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { describe, expect, it } from "vitest";
import {
  getOfficialPluginPackDescriptor,
  listOfficialPluginPackDescriptors,
  OFFICIAL_PLUGIN_PACK_IDS,
  validateAllOfficialPluginPacks,
} from "@/lib/plugins/official-packs";

const CLI_BIN = resolve(process.cwd(), "packages/cli/bin/tp.mjs");
const CLI_PKG = resolve(process.cwd(), "packages/cli/package.json");

describe("@toolplane/cli packaging & commands", () => {
  it("declares complete npm publish metadata in packages/cli/package.json", () => {
    const pkg = JSON.parse(readFileSync(CLI_PKG, "utf8"));
    expect(pkg.name).toBe("@toolplane/cli");
    expect(pkg.license).toBe("MIT");
    expect(pkg.publishConfig).toEqual({ access: "public" });
    expect(pkg.bin).toEqual({ tp: "./bin/tp.mjs" });
    expect(pkg.exports).toMatchObject({
      ".": "./src/cli.mjs",
      "./client": "./src/client.mjs",
      "./mcp-server": "./src/mcp-server.mjs",
    });
    expect(pkg.files).toEqual(
      expect.arrayContaining(["bin", "src", "README.md", "SKILL.md"]),
    );
    expect(pkg.keywords).toEqual(
      expect.arrayContaining(["toolplane", "cli", "mcp"]),
    );
  });

  it("includes tp doctor and tp tokens in --help", () => {
    const out = execFileSync(process.execPath, [CLI_BIN, "--help"], {
      encoding: "utf8",
    });
    expect(out).toContain("tp doctor");
    expect(out).toContain("tp tokens list");
  });

  it("supports tp tokens list, create, revoke and tp doctor against the API", async () => {
    const requests: Array<{
      method: string;
      url: string;
      auth: string | undefined;
      body: unknown;
    }> = [];

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : null;
      requests.push({
        method: req.method ?? "",
        url: req.url ?? "",
        auth: req.headers.authorization,
        body,
      });

      res.setHeader("content-type", "application/json");
      if (req.url === "/api/v1/health") {
        res.end(JSON.stringify({ ok: true, service: "toolplane" }));
        return;
      }
      if (req.url === "/api/v1/readiness") {
        res.end(JSON.stringify({ ready: true, runtime: "ready" }));
        return;
      }
      if (req.url === "/api/v1/workspaces") {
        res.end(
          JSON.stringify({
            workspaces: [{ id: "ws_1", slug: "demo", name: "Demo" }],
          }),
        );
        return;
      }
      if (
        req.url === "/api/v1/workspaces/demo/control" &&
        req.method === "POST"
      ) {
        res.end(
          JSON.stringify({
            ok: true,
            action: "workspace.get",
            result: {
              id: "ws_1",
              slug: "demo",
              name: "Demo",
              _count: { agents: 1 },
            },
          }),
        );
        return;
      }
      if (
        req.url?.startsWith("/api/v1/workspaces/demo/tokens") &&
        req.method === "GET"
      ) {
        res.end(
          JSON.stringify({
            workspaceId: "ws_1",
            workspaceSlug: "demo",
            tokens: [
              {
                id: "tok_1",
                name: "CI Token",
                prefix: "sk_tp_1234",
                scopeKind: "scoped",
              },
            ],
          }),
        );
        return;
      }
      if (
        req.url === "/api/v1/workspaces/demo/tokens" &&
        req.method === "POST"
      ) {
        res.statusCode = 201;
        res.end(
          JSON.stringify({
            token: "sk_tp_fixture_plaintext",
            record: {
              id: "tok_2",
              name: body?.name ?? "deploy",
              scopeKind: body?.scopeKind ?? "scoped",
            },
          }),
        );
        return;
      }
      if (
        req.url === "/api/v1/workspaces/demo/tokens/tok_2" &&
        req.method === "DELETE"
      ) {
        res.end(JSON.stringify({ ok: true, id: "tok_2", revoked: true }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not_found" }));
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const env = {
      ...process.env,
      TOOLPLANE_URL: baseUrl,
      TOOLPLANE_TOKEN: "sk_user_fixture",
      TOOLPLANE_WORKSPACE: "demo",
    };

    try {
      const doctorRes = await execFileAsync(
        process.execPath,
        [CLI_BIN, "doctor"],
        { encoding: "utf8", env },
      );
      const doctorOut = JSON.parse(doctorRes.stdout);
      expect(doctorOut.ok).toBe(true);
      expect(doctorOut.checks.map((c: { name: string }) => c.name)).toEqual([
        "config",
        "health",
        "readiness",
        "auth",
        "workspace",
      ]);

      const listRes = await execFileAsync(
        process.execPath,
        [CLI_BIN, "tokens", "list", "--scope", "scoped"],
        { encoding: "utf8", env },
      );
      const listOut = JSON.parse(listRes.stdout);
      expect(listOut.tokens).toHaveLength(1);
      expect(requests.at(-1)?.url).toBe(
        "/api/v1/workspaces/demo/tokens?scopeKind=scoped",
      );

      const createRes = await execFileAsync(
        process.execPath,
        [
          CLI_BIN,
          "tokens",
          "create",
          "--name",
          "ci-runner",
          "--scope",
          "scoped",
          "--deployments",
          "dep_1,dep_2",
          "--tool-mode",
          "readonly",
          "--rpm",
          "60",
          "--expires-days",
          "30",
        ],
        { encoding: "utf8", env },
      );
      const createOut = JSON.parse(createRes.stdout);
      expect(createOut.token).toBe("sk_tp_fixture_plaintext");
      expect(requests.at(-1)).toMatchObject({
        method: "POST",
        url: "/api/v1/workspaces/demo/tokens",
        auth: "Bearer sk_user_fixture",
        body: {
          name: "ci-runner",
          scopeKind: "scoped",
          deploymentIds: ["dep_1", "dep_2"],
          toolMode: "readonly",
          rpmLimit: 60,
          expiresInDays: 30,
        },
      });

      const revokeRes = await execFileAsync(
        process.execPath,
        [CLI_BIN, "tokens", "revoke", "tok_2"],
        { encoding: "utf8", env },
      );
      const revokeOut = JSON.parse(revokeRes.stdout);
      expect(revokeOut).toEqual({ ok: true, id: "tok_2", revoked: true });
      expect(requests.at(-1)).toMatchObject({
        method: "DELETE",
        url: "/api/v1/workspaces/demo/tokens/tok_2",
      });
    } finally {
      server.close();
    }
  });
});

describe("Curated official plugin packs", () => {
  it("validates all 4 official packs against PiPackageManifestV1 and secret scan", () => {
    const descriptors = listOfficialPluginPackDescriptors();
    expect(descriptors.map((d) => d.id)).toEqual([...OFFICIAL_PLUGIN_PACK_IDS]);

    const modalplane = getOfficialPluginPackDescriptor("modalplane-cli");
    expect(modalplane.supportsPlatformPreset).toBe(true);
    expect(modalplane.requiredEnv).toEqual([
      "MODALPLANE_URL",
      "MODALPLANE_API_KEY",
    ]);

    const githubOps = getOfficialPluginPackDescriptor("github-ops");
    expect(githubOps.supportsPlatformPreset).toBe(true);

    const validated = validateAllOfficialPluginPacks();
    expect(validated).toHaveLength(4);
    for (const pack of validated) {
      expect(pack.manifest.kind).toBe("pi-package");
      expect(pack.manifest.package.source.kind).toBe("git");
      expect(pack.scan.status).toBe("passed");
    }
  });
});
