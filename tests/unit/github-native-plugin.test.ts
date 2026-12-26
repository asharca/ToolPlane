// @vitest-environment node
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { materializePiPackageSnapshots } from "../../scripts/pi-sdk-package-files.mjs";
import { describe, expect, it } from "vitest";
import { marketReleaseChecksum } from "@/lib/pi-packages/artifact";
import {
  parsePiPackageReleaseManifest,
  scanPiPackageReleaseManifest,
} from "@/lib/pi-packages/manifest";
import { computePluginCapabilities } from "@/lib/plugins/capabilities";
import { GithubRegistryTransport } from "@/lib/plugins/github";
import {
  inspectGithubPlugin,
  nativeGithubSnapshot,
} from "@/lib/plugins/github-import";
import { previewPluginResource } from "@/lib/plugins/resource-preview";

function files(contents: Record<string, string>) {
  return Object.entries(contents).map(([path, text]) => ({
    path,
    data: Buffer.from(text),
  }));
}
const source = {
  repository: "acme/plugins",
  commit: "a".repeat(40),
  path: "plugins/sample",
};
const digest = "d".repeat(64);
function convert(
  input: typeof source & { files: { path: string; data: Buffer }[] },
) {
  const parsed = inspectGithubPlugin(input.files, digest);
  if (!parsed.native) throw new Error("Expected a native plugin");
  const snapshot = nativeGithubSnapshot(
    input,
    parsed.metadata,
    parsed.native,
    parsed.engines,
  );
  return parsePiPackageReleaseManifest({
    schemaVersion: 1,
    kind: "pi-package",
    listing: {
      slug: "sample",
      name: snapshot.name,
      author: input.repository.split("/")[0],
      summary: null,
      iconUrl: null,
      tags: [],
    },
    package: snapshot,
  });
}

describe("native GitHub plugin import", () => {
  it.runIf(process.platform === "linux")(
    "materializes the pinned Git resource with the sandbox verifier",
    () => {
      const manifest = convert({
        ...source,
        files: files({
          ".claude-plugin/plugin.json": '{"name":"review"}',
          "commands/review.md": "Review the change.",
        }),
      });
      const parent = mkdtempSync(join(tmpdir(), "native-github-"));
      const root = join(parent, "snapshot");
      const commands = join(root, "package", "commands");
      try {
        materializePiPackageSnapshots([
          {
            manifest,
            root,
            checksum: marketReleaseChecksum(manifest),
            manifestPath: join(parent, "manifest.json"),
          },
        ]);
        expect(readFileSync(join(commands, "review.md"), "utf8")).toBe(
          "Review the change.",
        );
      } finally {
        for (const path of [
          root,
          join(root, "package"),
          join(root, "package", ".claude-plugin"),
          commands,
        ])
          if (existsSync(path)) chmodSync(path, 0o700);
        rmSync(parent, { recursive: true, force: true });
      }
    },
  );
  it("keeps OMP entrypoints out of the Pi loader and binds the exact module to review", () => {
    const build = (module: string) =>
      convert({
        ...source,
        files: files({
          "package.json": JSON.stringify({
            name: "review",
            version: "1.0.0",
            scripts: { postinstall: "exit 1" },
            omp: { extensions: ["./src"] },
          }),
          "src/index.ts": module,
          "src/helper.ts": "export const enabled = false;",
        }),
      });
    const initial = build('throw Error("never execute on import")');
    expect(initial.package).toMatchObject({
      runtime: { kind: "pi-sdk" },
      resources: { extensions: [] },
      toolplane: {
        engines: { omp: { extensions: ["package/src/index.ts"] } },
        mcp: [],
      },
    });
    expect(
      previewPluginResource(initial.package, "package/src/index.ts"),
    ).toMatchObject({ status: "ready", kind: "extensions" });
    expect(
      previewPluginResource(initial.package, "package/src/helper.ts").status,
    ).toBe("notAllowed");
    const changed = build("export default function load() {} ");
    expect(computePluginCapabilities(changed).codeDigest).not.toBe(
      computePluginCapabilities(initial).codeDigest,
    );
    expect(() =>
      parsePiPackageReleaseManifest(changed, marketReleaseChecksum(initial)),
    ).toThrow("checksum_mismatch");
  });
  it("keeps ordinary Pi and synthetic skill packages on the Pi capture path", () => {
    for (const pi of [
      { skills: ["./skills/review"] },
      { extensions: ["./index.js"] },
    ]) {
      const plugin = { name: "review", version: "1.0.0", pi };
      const inspected = inspectGithubPlugin(
        files({ "package.json": JSON.stringify(plugin) }),
        digest,
      );
      expect(inspected.metadata).toEqual(plugin);
      expect(inspected.native).toBeUndefined();
    }
  });
  it("retains the OMP host version requirement and declines other unmet runtime dependencies", () => {
    const input = (peers: Record<string, string>) =>
      files({
        "package.json": JSON.stringify({
          name: "review",
          omp: { skills: ["./tasks"] },
          peerDependencies: peers,
          engines: { node: ">=22" },
        }),
        "tasks/review/SKILL.md": "Review",
      });
    const manifest = convert({
      ...source,
      files: input({ "@oh-my-pi/pi-coding-agent": "^19.1.0" }),
    });
    expect(manifest.package.toolplane?.engines?.omp?.version).toBe("^19.1.0");
    expect(() => inspectGithubPlugin(input({ other: "*" }), digest)).toThrow(
      "plugin_dependency_unsupported",
    );
  });
  it("projects only declared Claude Code commands, templates and additive skill roots", () => {
    const manifest = convert({
      ...source,
      files: files({
        ".claude-plugin/plugin.json": JSON.stringify({
          name: "review",
          skills: ["./extra/"],
          commands: "./custom/report.md",
          engines: { "claude-code": ">=2.1.0" },
        }),
        "commands/ignored.md": "ignored",
        "agents/helper.md": "---\nname: helper\n---\nAssist.",
        "skills/main/SKILL.md": "main",
        "extra/second/SKILL.md": "second",
        "custom/report.md": "Report.",
        "other/SKILL.md": "other",
      }),
    });
    expect(manifest.package.resources).toMatchObject({
      skills: ["package/extra/second/SKILL.md", "package/skills/main/SKILL.md"],
      prompts: ["package/custom/report.md"],
      templates: ["package/agents/helper.md"],
    });
    expect(manifest.package.toolplane?.engines?.["claude-code"]).toEqual({
      version: ">=2.1.0",
    });
    expect(manifest.package.version).toBe(
      `0.0.0-native-${digest.slice(0, 16)}`,
    );
  });
  it.each([
    ".antigravity-plugin/plugin.json",
    "plugin.json",
    ".codex-plugin/plugin.json",
  ])(
    "uses the frozen SKILL.md for %s while retaining scripts in the release",
    (path) => {
      const manifest = convert({
        ...source,
        files: files({
          [path]: JSON.stringify({ name: "sample", skills: "./modules/" }),
          "modules/task/SKILL.md": "Do the task.",
          "modules/task/scripts/run.sh": "exit 1",
        }),
      });
      expect(manifest.package.resources.skills).toEqual([
        "package/modules/task/SKILL.md",
      ]);
      expect(
        manifest.package.entries.some((entry) =>
          entry.path.endsWith("scripts/run.sh"),
        ),
      ).toBe(true);
      expect(
        previewPluginResource(
          manifest.package,
          "package/modules/task/SKILL.md",
        ),
      ).toMatchObject({ status: "ready", text: "Do the task." });
    },
  );
  it.each([
    [{ name: "sample", hooks: "./events.json" }, "plugin_hooks_unsupported"],
    [{ name: "sample", mcpServers: {} }, "plugin_mcp_unsupported"],
    [
      { name: "sample", dependencies: ["other"] },
      "plugin_dependency_unsupported",
    ],
    [{ name: "sample", skills: "../escape" }, "github_path_invalid"],
    [{ name: "sample", skills: "./missing" }, "plugin_resource_missing"],
    [
      { name: "sample", unknownExecutor: "code" },
      "plugin_capability_unsupported",
    ],
  ] as const)(
    "rejects unsupported declarations even when a skill is usable: %j",
    (raw, error) => {
      expect(() =>
        inspectGithubPlugin(
          files({
            ".claude-plugin/plugin.json": JSON.stringify(raw),
            "skills/main/SKILL.md": "main",
          }),
          digest,
        ),
      ).toThrow(error);
    },
  );
  it("scans original companion files and rejects ambiguous or implicit authorities", () => {
    const plugin = {
      "plugin.json": '{"name":"sample"}',
      "skills/task/SKILL.md": "Task",
    };
    for (const extra of [
      "hooks.json",
      "hooks/hooks.json",
      "mcp_config.json",
      ".app.json",
    ]) {
      expect(() =>
        inspectGithubPlugin(files({ ...plugin, [extra]: "{}" }), digest),
      ).toThrow(/plugin_(hooks|mcp)_unsupported/);
    }
    expect(() =>
      inspectGithubPlugin(
        files({
          ...plugin,
          ".codex-plugin/plugin.json": plugin["plugin.json"],
        }),
        digest,
      ),
    ).toThrow("plugin_native_conflict");
    expect(() =>
      inspectGithubPlugin(
        files({ ...plugin, "hidden.txt": "registry-token" }),
        digest,
        "registry-token",
      ),
    ).toThrow("resource_secrets_detected");
    expect(() =>
      inspectGithubPlugin(
        files({ ...plugin, "hidden.txt": `ghp_${"z".repeat(36)}` }),
        digest,
      ),
    ).toThrow("resource_secrets_detected");
    expect(() =>
      inspectGithubPlugin(
        files({ "package.json": '{"name":"ordinary-app"}' }),
        digest,
      ),
    ).toThrow("plugin_format_unknown");
  });
});

// Opt in to actual pinned public GitHub trees. Regular CI stays offline.
const pinned = [
  {
    repository: "Orvix-id/omp-plugin",
    commit: "ad7dd2168360ac8e6a2e6e4b0b885ead89e5a544",
    path: "",
    engine: "omp",
    resource: "src/index.ts",
    sha256: "116724526ef64adb36e17062441be9c066fea27befd12d691f916a773200bde6",
  },
  {
    repository: "anthropics/claude-plugins-official",
    commit: "c9308d8f85c0dd11919e9c9620743e5246980241",
    path: "plugins/frontend-design",
    engine: "claude-code",
    resource: "skills/frontend-design/SKILL.md",
    sha256: "d91970639e9f5c37682ac7ab60094d35f1c7c1f38d731bd56396563aee10c1d3",
  },
  {
    repository: "openai/plugins",
    commit: "e9ae26d8afef9899c8e7cf6b3d50b1755d337cf3",
    path: "plugins/coderabbit",
    engine: "codex",
    resource: "skills/coderabbit-review/SKILL.md",
    sha256: "515ef4f096ff4ee9cd034e6bf110bbb002f15abefcac3da7d9ff9db526d8e40f",
  },
  {
    repository: "craigm26/agy-plugin-demo",
    commit: "96a845ada66a5e48f976bc06fdce43ebebc391bc",
    path: "",
    engine: "antigravity",
    resource: "skills/hello-world/SKILL.md",
    sha256: "2b25358fa1074d14c391ed94feff693f3107b3ab8cac35216a6a2681474eaf3c",
  },
];
it.runIf(process.env.TOOLPLANE_TEST_PINNED_PLUGINS === "1").each(pinned)(
  "imports $engine from $repository@$commit",
  async ({ repository, commit, path, engine, resource, sha256 }) => {
    const transport = new GithubRegistryTransport(
      repository,
      undefined,
      "public",
    );
    const files = await transport.directory(repository, commit, path);
    const manifest = convert({ repository, commit, path, files });
    const snapshot = manifest.package;
    expect(snapshot.source).toMatchObject({
      kind: "git",
      requested: `https://github.com/${repository}.git#${commit}`,
      commit,
      ...(path ? { path } : {}),
    });
    expect(Object.keys(snapshot.toolplane?.engines ?? {})).toEqual([engine]);
    expect(scanPiPackageReleaseManifest(manifest).status).toBe("passed");
    expect(computePluginCapabilities(manifest).mcp).toEqual([]);
    const preview = previewPluginResource(snapshot, `package/${resource}`);
    if (preview.status !== "ready") throw new Error(preview.status);
    expect(createHash("sha256").update(preview.text).digest("hex")).toBe(
      sha256,
    );
  },
  30000,
);
