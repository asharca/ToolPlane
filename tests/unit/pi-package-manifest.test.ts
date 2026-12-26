import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { marketReleaseChecksum } from "@/lib/pi-packages/artifact";
import {
  parsePiPackageReleaseManifest,
  scanPiPackageReleaseManifest,
  type PiPackageEntryV1,
  type PiPackageManifestV1,
} from "@/lib/pi-packages/manifest";
import { readPluginChangelog } from "@/lib/plugins/changelog";
import {
  pluginEngines,
  pluginHostResources,
  pluginTarget,
  resolvePluginResources,
} from "@/lib/plugins/compatibility";
import { templateDraftConfig } from "@/lib/plugins/template-draft";
import {
  missingPluginMcpTools,
  resolvePiPackageMcpPolicy,
} from "@/lib/agents/pi-package-mcp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

function file(
  path: string,
  content: string | Buffer = "export default function () {}",
): PiPackageEntryV1 {
  const bytes = typeof content === "string" ? Buffer.from(content) : content;
  return {
    type: "file",
    path,
    contentEncoding: "base64",
    content: bytes.toString("base64"),
    executable: false,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function fixture(): PiPackageManifestV1 {
  return {
    schemaVersion: 1,
    kind: "pi-package",
    listing: {
      slug: "example",
      name: "Example",
      summary: null,
      iconUrl: null,
      tags: [],
      author: "Publisher",
    },
    package: {
      source: {
        kind: "npm",
        requested: "npm:example@^1.0.0",
        name: "example",
        version: "1.2.3",
        integrity: `sha512-${Buffer.alloc(64, 1).toString("base64")}`,
      },
      name: "example",
      version: "1.2.3",
      runtime: {
        kind: "pi-sdk",
        piVersion: "1.5.2",
        nodeMajor: 26,
        platform: "linux",
        arch: "arm64",
      },
      root: "package",
      resources: {
        extensions: ["package/index.ts"],
        skills: [],
        prompts: [],
        themes: [],
      },
      entries: [
        { type: "directory", path: "package" },
        file("package/index.ts"),
      ],
    },
  };
}

function withEntries(entries: PiPackageEntryV1[]): PiPackageManifestV1 {
  const manifest = fixture();
  manifest.package.entries.push(...entries);
  return manifest;
}

describe("targeted plugin resources", () => {
  it("rejects unknown engines, unrecognized entry points and conflicting declarations", () => {
    const manifest = withEntries([file("package/native.mjs")]);
    for (const engines of [
      { unknown: { extensions: ["package/native.mjs"] } },
      { codex: { hooks: ["package/native.mjs"] } },
      { omp: { extensions: ["package/index.ts"] } },
      { omp: { requiredTools: ["bash"], optionalTools: ["bash"] } },
      { omp: { version: "latest" } },
      {
        omp: { extensions: ["package/native.mjs"] },
        codex: { extensions: ["package/native.mjs"] },
      },
    ]) {
      expect(() =>
        parsePiPackageReleaseManifest({
          ...manifest,
          package: {
            ...manifest.package,
            toolplane: { schemaVersion: 1, mcp: [], engines },
          },
        }),
      ).toThrow(/pi_package_invalid/);
    }
  });

  it("omits unavailable optional native entries and blocks required dependencies or a retired runtime", () => {
    const manifest = withEntries([
      file("package/native.mjs"),
      file("package/guide/SKILL.md", "Guide"),
    ]);
    manifest.package.resources.skills = ["package/guide"];
    manifest.package.toolplane = {
      schemaVersion: 1,
      mcp: [],
      engines: {
        "pi-sdk": {
          version: "^1.5.0",
          arch: "arm64",
          requiredTools: ["bash"],
          extensions: ["package/native.mjs"],
          optional: true,
        },
      },
    };
    const snapshot = parsePiPackageReleaseManifest(manifest).package;
    const target = {
      ...pluginTarget({ runtimeKind: "pi-sdk" }),
      arch: "arm64",
    };
    expect(pluginHostResources(snapshot, target).extensions).toEqual([
      "package/index.ts",
      "package/native.mjs",
    ]);
    const partial = resolvePluginResources(snapshot, {
      ...target,
      version: "1.3.0",
    });
    expect(partial.compatibility.status).toBe("partial");
    expect(partial.resources.extensions).toEqual(["package/index.ts"]);
    expect(() =>
      pluginHostResources(snapshot, { ...target, arch: "x64" }),
    ).toThrow("PI_PACKAGE_UNAVAILABLE");
    const rule = snapshot.toolplane?.engines?.["pi-sdk"];
    if (!rule) throw new Error("Missing Pi requirements");
    rule.optional = false;
    expect(() =>
      pluginHostResources(snapshot, { ...target, tools: [] }),
    ).toThrow("PI_PACKAGE_UNAVAILABLE");
    snapshot.runtime = {
      kind: "omp",
      ompVersion: "18.14.0",
      nodeMajor: 26,
      platform: "any",
      arch: "any",
    };
    expect(() =>
      pluginHostResources(
        snapshot,
        pluginTarget({ runtimeKind: "pi-sdk", acpEngine: "omp" }),
      ),
    ).toThrow("PI_PACKAGE_UNAVAILABLE");
  });

  it("keeps template metadata, tool grants and credentials out of new drafts", () => {
    const path = "package/agents/search.md";
    const manifest = withEntries([
      file(
        path,
        "---\nname: Search\nmodel: forbidden\ntools: bash\nenv: TOKEN\n---\nFind articles.",
      ),
    ]);
    manifest.package.resources.templates = [path];
    const snapshot = parsePiPackageReleaseManifest(manifest).package;
    const draft = templateDraftConfig(snapshot, path);
    expect(draft).toMatchObject({
      name: "Search",
      systemPrompt: "Find articles.",
      providerId: null,
      model: null,
      optionalBuiltinTools: [],
      contextFiles: false,
    });
    expect(draft.disabledBuiltinTools).toContain("bash");
    expect(() => templateDraftConfig(snapshot, "package/index.ts")).toThrow();
  });

  it("resolves one immutable release across engines and calls only the bound MCP tool", async () => {
    const manifest = withEntries([
      file("package/skills/guide/SKILL.md", "Guide"),
      file("package/prompts/review.md", "Review"),
    ]);
    manifest.package.resources.skills = ["package/skills/guide"];
    manifest.package.resources.prompts = ["package/prompts/review.md"];
    manifest.package.toolplane = {
      schemaVersion: 1,
      mcp: [{ key: "docs", name: "Docs", tools: ["lookup"] }],
    };
    const snapshot = parsePiPackageReleaseManifest(
      manifest,
      marketReleaseChecksum(manifest),
    ).package;
    const server = new McpServer({ name: "docs", version: "1.0.0" });
    server.registerTool("lookup", {}, async () => ({
      content: [{ type: "text", text: "article" }],
    }));
    const client = new Client({ name: "reader", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      const resourceMap = {
        mcpBindings: {
          docs: { deploymentId: "library", tools: ["lookup", "delete"] },
        },
      };
      for (const acpEngine of pluginEngines) {
        const target = {
          ...pluginTarget({ runtimeKind: "pi-sdk", acpEngine }),
          arch: "arm64",
        };
        const { resources, mcp } = resolvePluginResources(snapshot, target);
        expect(resources.skills).toEqual(["package/skills/guide"]);
        expect(resources.prompts).toEqual(["package/prompts/review.md"]);
        expect(resources.extensions).toEqual(
          acpEngine === "pi-sdk" ? ["package/index.ts"] : [],
        );
        const { library } = resolvePiPackageMcpPolicy(mcp, resourceMap);
        expect(library).toEqual(["lookup"]);
        expect((await client.callTool({ name: library[0] })).content).toEqual([
          { type: "text", text: "article" },
        ]);
        const missingMcp = missingPluginMcpTools(mcp, resourceMap, [
          { deploymentId: "library", allowedToolNames: ["delete"] },
        ]);
        expect(() =>
          pluginHostResources(snapshot, { ...target, missingMcp }),
        ).toThrow("PI_PACKAGE_UNAVAILABLE");
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("immutable Pi package manifests", () => {
  it("accepts upload digest provenance and rejects mismatched requested identity", () => {
    const manifest = fixture();
    const sha256 = "a".repeat(64);
    manifest.package.source = {
      kind: "zip",
      requested: `zip:sha256:${sha256}`,
      sha256,
    };
    expect(parsePiPackageReleaseManifest(manifest)).toEqual(manifest);
    manifest.package.source.requested = `zip:sha256:${"b".repeat(64)}`;
    expect(() => parsePiPackageReleaseManifest(manifest)).toThrow(
      "pi_package_invalid_source",
    );
  });

  it("preserves pinned GitHub directory provenance without changing historical Git sources", () => {
    const manifest = fixture();
    const url = "https://github.com/team/registry.git";
    const commit = "a".repeat(40);
    manifest.package.source = {
      kind: "git",
      requested: `${url}#${commit}`,
      url,
      commit,
      path: "packages/review",
    };
    expect(parsePiPackageReleaseManifest(manifest).package.source).toEqual(
      manifest.package.source,
    );
    const checksum = marketReleaseChecksum(manifest);
    manifest.package.source.path = "packages/another";
    expect(() => parsePiPackageReleaseManifest(manifest, checksum)).toThrow();
    delete manifest.package.source.path;
    manifest.package.source.url = "https://git.example.com/team/review.git";
    manifest.package.source.requested = `${manifest.package.source.url}#main`;
    expect(parsePiPackageReleaseManifest(manifest).package.source).toEqual(
      manifest.package.source,
    );
  });

  it.each([
    "../review",
    "/review",
    "packages//review",
    "packages/./review",
    "packages\\review",
  ])("rejects unsafe captured directory provenance %s", (path) => {
    const manifest = fixture();
    const url = "https://github.com/team/registry.git";
    const commit = "a".repeat(40);
    manifest.package.source = {
      kind: "git",
      requested: `${url}#${commit}`,
      url,
      commit,
      path,
    };
    expect(() => parsePiPackageReleaseManifest(manifest)).toThrow();
  });
  it("accepts resource-only portable ToolPlane packages without executable placeholders", () => {
    const manifest = fixture();
    manifest.package.source = {
      kind: "toolplane",
      requested: "toolplane:example@1.2.3",
      name: "example",
      version: "1.2.3",
    };
    manifest.package.runtime = {
      kind: "pi-sdk",
      piVersion: "1.5.2",
      nodeMajor: 26,
      platform: "any",
      arch: "any",
    };
    manifest.package.resources = {
      extensions: [],
      skills: ["package/skills/review/SKILL.md"],
      prompts: [],
      themes: [],
    };
    manifest.package.entries = [
      file(
        "package/skills/review/SKILL.md",
        "---\nname: review\ndescription: Review changes\n---\nReview the changes.",
      ),
    ];
    expect(
      parsePiPackageReleaseManifest(manifest, marketReleaseChecksum(manifest)),
    ).toEqual(manifest);
    manifest.package.toolplane = {
      schemaVersion: 1,
      mcp: [{ key: "search", name: "Search", tools: ["find"] }],
    };
    expect(
      parsePiPackageReleaseManifest(manifest).package.toolplane?.mcp[0].tools,
    ).toEqual(["find"]);
    expect(() =>
      parsePiPackageReleaseManifest({
        ...manifest,
        package: {
          ...manifest.package,
          toolplane: {
            schemaVersion: 1,
            mcp: [
              {
                key: "search",
                name: "Search",
                tools: ["find"],
                deploymentId: "private-id",
              },
            ],
          },
        },
      }),
    ).toThrow("pi_package_invalid");
  });

  it("records a private registry without allowing credentials in provenance", () => {
    const manifest = fixture();
    if (manifest.package.source.kind !== "npm") throw new Error("fixture");
    manifest.package.source.registry = "https://registry.example.com/team/";
    expect(parsePiPackageReleaseManifest(manifest).package.source).toEqual(
      manifest.package.source,
    );
    manifest.package.source.registry =
      "https://user:secret@registry.example.com/team/";
    expect(() => parsePiPackageReleaseManifest(manifest)).toThrow(
      "pi_package_invalid_source",
    );
  });
  it("validates the complete artifact digest independent of object key order", () => {
    const manifest = fixture();
    const checksum = marketReleaseChecksum(manifest);
    expect(parsePiPackageReleaseManifest(manifest, checksum)).toEqual(manifest);
    expect(
      parsePiPackageReleaseManifest(
        {
          package: manifest.package,
          listing: manifest.listing,
          kind: manifest.kind,
          schemaVersion: 1,
        },
        checksum,
      ),
    ).toEqual(manifest);
  });

  it.each([
    "content",
    "sha256",
    "executable",
    "listing",
    "source",
    "resources",
    "symlink",
  ] as const)("rejects tampering in %s", (channel) => {
    const manifest = withEntries([
      file("package/other.ts", "export default () => 1"),
      { type: "symlink", path: "package/alias.ts", target: "index.ts" },
    ]);
    const checksum = marketReleaseChecksum(manifest);
    const entry = manifest.package.entries[1];
    if (entry.type !== "file") throw new Error("fixture");
    if (channel === "content")
      Object.assign(entry, file(entry.path, "export default () => 2"));
    if (channel === "sha256") entry.sha256 = "0".repeat(64);
    if (channel === "executable") entry.executable = true;
    if (channel === "listing") manifest.listing.name = "Changed";
    if (channel === "source")
      manifest.package.source.requested = "npm:example@latest";
    if (channel === "resources")
      manifest.package.resources.extensions = ["package/other.ts"];
    if (channel === "symlink")
      manifest.package.entries[3] = {
        type: "symlink",
        path: "package/alias.ts",
        target: "other.ts",
      };
    expect(() => parsePiPackageReleaseManifest(manifest, checksum)).toThrow(
      /checksum_mismatch/,
    );
  });

  it.each([
    "../outside",
    "/package/x",
    "package/../x",
    "package/./x",
    "package//x",
    "package\\x",
    "package/x\0",
    "other/x",
  ])("rejects unsafe path %j", (path) => {
    expect(() =>
      parsePiPackageReleaseManifest(withEntries([file(path)])),
    ).toThrow("pi_package_invalid_path");
  });

  it.each(["file", "directory", "symlink"] as const)(
    "rejects duplicate %s paths",
    (type) => {
      const entry: PiPackageEntryV1 =
        type === "file"
          ? file("package/index.ts")
          : type === "directory"
            ? { type, path: "package/index.ts" }
            : { type, path: "package/index.ts", target: "index.ts" };
      expect(() => parsePiPackageReleaseManifest(withEntries([entry]))).toThrow(
        "pi_package_invalid_path",
      );
    },
  );

  it.each([false, true])(
    "rejects descendants beneath files and links in either ordering (%s)",
    (reverse) => {
      for (const parent of [
        file("package/parent"),
        {
          type: "symlink",
          path: "package/parent",
          target: "index.ts",
        } as const,
      ]) {
        const entries = [parent, file("package/parent/child.ts")];
        expect(() =>
          parsePiPackageReleaseManifest(
            withEntries(reverse ? entries.reverse() : entries),
          ),
        ).toThrow("pi_package_parent_conflict");
      }
    },
  );

  it("resolves internal directory links and multi-hop relative links", () => {
    const manifest = withEntries([
      { type: "directory", path: "package/lib" },
      file("package/lib/extension.ts"),
      { type: "symlink", path: "package/lib/next.ts", target: "extension.ts" },
      { type: "symlink", path: "package/alias.ts", target: "lib/next.ts" },
      { type: "symlink", path: "package/linked", target: "lib" },
      { type: "symlink", path: "package/lib/back.ts", target: "../index.ts" },
    ]);
    manifest.package.resources.extensions = [
      "package/alias.ts",
      "package/linked/extension.ts",
      "package/lib/back.ts",
    ];
    expect(parsePiPackageReleaseManifest(manifest)).toEqual(manifest);
  });

  it.each(
    (
      [
        [{ type: "symlink", path: "package/a", target: "a" }],
        [
          { type: "symlink", path: "package/a", target: "b" },
          { type: "symlink", path: "package/b", target: "a" },
        ],
        [{ type: "symlink", path: "package/a", target: "../outside" }],
        [{ type: "symlink", path: "package/a", target: "/package/index.ts" }],
        [{ type: "symlink", path: "package/a", target: "missing" }],
        [{ type: "symlink", path: "package/a", target: "lib\\index.ts" }],
      ] as PiPackageEntryV1[][]
    ).map((entries) => ({ entries })),
  )(
    "rejects escaping, cyclic, dangling and malformed links %#",
    ({ entries }) => {
      expect(() => parsePiPackageReleaseManifest(withEntries(entries))).toThrow(
        /pi_package_(symlink|invalid_symlink)/,
      );
    },
  );

  it("handles long symlink chains without recursive stack exhaustion", () => {
    const manifest = withEntries(
      Array.from({ length: 1_000 }, (_, i) => ({
        type: "symlink" as const,
        path: `package/link${i}.ts`,
        target: i === 999 ? "index.ts" : `link${i + 1}.ts`,
      })),
    );
    manifest.package.resources.extensions = ["package/link0.ts"];
    expect(parsePiPackageReleaseManifest(manifest)).toEqual(manifest);
  });

  it("resolves links before .. rather than lexical path normalization", () => {
    const manifest = withEntries([
      { type: "directory", path: "package/deep" },
      { type: "directory", path: "package/deep/nested" },
      { type: "symlink", path: "package/link", target: "deep/nested" },
      file("package/deep/target.ts"),
      {
        type: "symlink",
        path: "package/alias.ts",
        target: "link/../target.ts",
      },
    ]);
    manifest.package.resources.extensions = ["package/alias.ts"];
    expect(parsePiPackageReleaseManifest(manifest)).toEqual(manifest);
  });

  it.each(["Zg", "Z g==", "Zg===", "Zg==\n", "Zh==", "Zm9=", "====", "_w=="])(
    "rejects noncanonical base64 %j",
    (content) => {
      const manifest = fixture();
      const entry = manifest.package.entries[1];
      if (entry.type !== "file") throw new Error("fixture");
      entry.content = content;
      entry.sha256 = createHash("sha256")
        .update(Buffer.from(content, "base64"))
        .digest("hex");
      expect(() => parsePiPackageReleaseManifest(manifest)).toThrow(
        "pi_package_invalid_base64",
      );
    },
  );

  it("accepts zero-byte files and exact single-file byte limit", () => {
    const manifest = withEntries([
      file("package/empty"),
      file("package/large", "x".repeat(16 * 1024 * 1024)),
    ]);
    expect(parsePiPackageReleaseManifest(manifest)).toEqual(manifest);
  });

  // Real 16–96 MiB fixtures take over 10s with V8 coverage on CI runners.
  it("rejects file, entry, decoded total and serialized JSON limits", () => {
    expect(() =>
      parsePiPackageReleaseManifest(
        withEntries([file("package/large", "x".repeat(16 * 1024 * 1024 + 1))]),
      ),
    ).toThrow("pi_package_file_too_large");
    const entries = Array.from({ length: 19_999 }, (_, i) => ({
      type: "directory" as const,
      path: `package/d${i}`,
    }));
    expect(() => parsePiPackageReleaseManifest(withEntries(entries))).toThrow(
      "pi_package_entries_limit",
    );
    const large = file("package/large", "x".repeat(13 * 1024 * 1024));
    expect(() =>
      parsePiPackageReleaseManifest(
        withEntries(
          Array.from({ length: 5 }, (_, i) => ({
            ...large,
            path: `package/large${i}`,
          })),
        ),
      ),
    ).toThrow("pi_package_snapshot_too_large");
    const manifest = fixture();
    manifest.listing.summary = "x".repeat(96 * 1024 * 1024);
    expect(() => parsePiPackageReleaseManifest(manifest)).toThrow(
      "pi_package_manifest_too_large",
    );
  }, 30_000);

  it("accepts exactly 20,000 entries", () => {
    const manifest = withEntries(
      Array.from({ length: 19_998 }, (_, i) => ({
        type: "directory" as const,
        path: `package/d${i}`,
      })),
    );
    expect(parsePiPackageReleaseManifest(manifest)).toEqual(manifest);
  });

  it.each(["fifo", "device", "hardlink", "sparse"])(
    "rejects unsupported entry type %s",
    (type) => {
      const manifest = fixture();
      (manifest.package.entries as unknown[]).push({
        type,
        path: "package/unsafe",
        target: "package/index.ts",
      });
      expect(() => parsePiPackageReleaseManifest(manifest)).toThrow(
        "pi_package_invalid",
      );
    },
  );

  it("rejects unknown fields and unsafe or absent resources", () => {
    expect(() =>
      parsePiPackageReleaseManifest({ ...fixture(), unexpected: true }),
    ).toThrow("pi_package_invalid");
    for (const extensions of [
      [],
      ["../index.ts"],
      ["package/missing.ts"],
      ["package/index.ts", "package/index.ts"],
      ["package"],
    ]) {
      const manifest = fixture();
      manifest.package.resources.extensions = extensions;
      expect(() => parsePiPackageReleaseManifest(manifest)).toThrow(
        /pi_package_(resources_missing|invalid_resource|symlink_missing)/,
      );
    }
  });

  it("requires actual extension files and validates every resource class", () => {
    const manifest = withEntries([file("package/readme.txt")]);
    manifest.package.resources.extensions = ["package/readme.txt"];
    expect(() => parsePiPackageReleaseManifest(manifest)).toThrow(
      "pi_package_invalid_resource",
    );
    for (const kind of ["skills", "prompts", "themes"] as const) {
      const invalidManifest = fixture();
      invalidManifest.package.resources[kind] = ["../outside"];
      expect(() => parsePiPackageReleaseManifest(invalidManifest)).toThrow(
        "pi_package_invalid_resource",
      );
    }
  });

  it.each([
    { name: "different" },
    { version: "latest" },
    { version: "1.2.3-01" },
    { requested: "npm:example@https://private.invalid/archive" },
    { requested: "npm:other@latest" },
    { integrity: "sha512-Zg==" },
  ])("rejects imprecise npm provenance %#", (change) => {
    const manifest = fixture();
    Object.assign(manifest.package.source, change);
    expect(() => parsePiPackageReleaseManifest(manifest)).toThrow(
      "pi_package_invalid_source",
    );
  });
  it("accepts scoped npm names and semver ranges with spaces", () => {
    const manifest = fixture();
    manifest.package.name = "@scope/example";
    if (manifest.package.source.kind !== "npm") throw new Error("fixture");
    manifest.package.source.name = "@scope/example";
    manifest.package.source.requested = "npm:@scope/example@>=1.0.0 <2.0.0";
    expect(parsePiPackageReleaseManifest(manifest)).toEqual(manifest);
  });

  it.each([
    "git@code.example:owner/repo.git@main",
    "git:code.example/owner/repo.git@main",
    "git:https://code.example/owner/repo.git@main",
    "https://code.example/owner/repo.git#main",
  ])(
    "accepts public Git provenance %s with pinned SHA and absent package version",
    (requested) => {
      const manifest = fixture();
      manifest.package.version = null;
      manifest.package.source = {
        kind: "git",
        requested,
        url: "https://code.example/owner/repo.git",
        commit: "a".repeat(40),
      };
      expect(parsePiPackageReleaseManifest(manifest)).toEqual(manifest);
    },
  );

  it.each([
    "https://user:password@code.example/repo.git",
    "https://code.example/repo.git?token=secret",
    "file:///tmp/repo",
  ])("rejects credentialed or nonpublic Git provenance %s", (url) => {
    const manifest = fixture();
    manifest.package.source = {
      kind: "git",
      requested: url,
      url,
      commit: "a".repeat(40),
    };
    expect(() => parsePiPackageReleaseManifest(manifest)).toThrow(
      "pi_package_invalid_source",
    );
  });

  it("rejects unpinned Git refs and wrong runtime identity", () => {
    const manifest = fixture();
    manifest.package.source = {
      kind: "git",
      requested: "https://code.example/repo.git",
      url: "https://code.example/repo.git",
      commit: "main",
    };
    expect(() => parsePiPackageReleaseManifest(manifest)).toThrow(
      "pi_package_invalid_source",
    );
    expect(() =>
      parsePiPackageReleaseManifest({
        ...fixture(),
        package: {
          ...fixture().package,
          runtime: { ...fixture().package.runtime, piVersion: "0.80.3" },
        },
      }),
    ).toThrow("pi_package_invalid");
  });

  it("scans decoded text even with NUL bytes, listing and notes without disclosing credentials", () => {
    const secret = "sk-proj-1234567890abcdefghijklmnop";
    const manifest = withEntries([file("package/config", `\0${secret}`)]);
    manifest.listing.summary = secret;
    const result = scanPiPackageReleaseManifest(manifest, `Notes ${secret}`);
    expect(result.status).toBe("blocked");
    expect(result.findings).toContainEqual({
      kind: "openai_key",
      path: "manifest.package.entries[2].content(decoded)",
    });
    expect(result.findings).toContainEqual({
      kind: "openai_key",
      path: "manifest.listing.summary",
    });
    expect(result.findings).toContainEqual({
      kind: "openai_key",
      path: "releaseNotes",
    });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("blocks GitHub token shapes but not documentation placeholders", () => {
    const scan = (text: string) =>
      scanPiPackageReleaseManifest(
        withEntries([file("package/README.md", text)]),
      ).status;
    expect(scan("export GH_TOKEN=ghp_your_new_github_token")).toBe("passed");
    expect(scan(`ghp_${"A1b2".repeat(9)}`)).toBe("blocked");
    expect(scan(`github_pat_${"A1".repeat(11)}_${"b2C3".repeat(15)}`)).toBe(
      "blocked",
    );
  });

  it("returns stable safe errors rather than untrusted paths or package content", () => {
    const secret = "sk-proj-1234567890abcdefghijklmnop";
    try {
      parsePiPackageReleaseManifest(
        withEntries([file(`../${secret}`, secret)]),
      );
      throw new Error("expected rejection");
    } catch (error) {
      expect((error as Error).message).toBe("pi_package_invalid_path");
    }
  });
});

describe("immutable plugin changelog attribution", () => {
  function changelog(text: string | Buffer, name = "CHANGELOG.md") {
    return parsePiPackageReleaseManifest(
      withEntries([file(`package/${name}`, text)]),
    ).package;
  }

  it.each([
    "## [1.2.3] - 2026-11-04",
    "## v1.2.3",
    "## [v1.2.3]",
    "## 1.2.3 ###",
    "## [1.2.3] - date",
    "## [1.2.3](https://example.com/compare) - 2026-11-04",
  ])(
    "extracts only the exact release section %s and retains nested content",
    (heading) => {
      const snapshot = changelog(
        `# Changelog\n\n## [Unreleased]\nFuture\n\n${heading}\nCurrent\n\n### Fixed\nDetail\n\n~~~md\n## 9.0.0\nExample\n~~~\n\n## 1.2.2\nOlder`,
      );
      expect(readPluginChangelog(snapshot)).toEqual({
        text: "Current\n\n### Fixed\nDetail\n\n~~~md\n## 9.0.0\nExample\n~~~",
        sourceUrl: null,
        kind: "release-notes",
      });
    },
  );

  it("does not attribute Unreleased, similar versions or code examples to the current version", () => {
    const text = [
      "# Changelog",
      "## Unreleased",
      "Future",
      "```md",
      "## 1.2.3",
      "Example only",
      "````",
      "    ## 1.2.3",
      "<pre>",
      "```",
      "## 1.2.3",
      "HTML code only",
      "</pre>",
      "<!--",
      "## 1.2.3",
      "Hidden example",
      "-->",
      "## 1.2.30",
      "Other patch",
      "## 1.2.3-beta.1",
      "Prerelease",
      "## 1.2.3+build",
      "Different build",
      "## [1.2.2] - 2026-10-01",
      "Older",
    ].join("\n");
    expect(readPluginChangelog(changelog(text))).toEqual({
      text,
      sourceUrl: null,
      kind: "changelog",
    });
  });

  it("uses stable root-file priority, ignores dependency docs, and prefers explicit release notes", () => {
    const snapshot = parsePiPackageReleaseManifest(
      withEntries([
        file("package/HISTORY.md", "History"),
        file("package/node_modules/other/CHANGELOG.md", "Dependency"),
        file("package/CHANGELOG.txt", "Plain text"),
        file("package/cHaNgElOg.MD", "## 1.2.3\nCurrent"),
      ]),
    ).package;
    expect(readPluginChangelog(snapshot)?.text).toBe("Current");
    expect(readPluginChangelog(snapshot, "Authored release notes")).toEqual({
      text: "Authored release notes",
      sourceUrl: null,
      kind: "release-notes",
    });
    expect(
      readPluginChangelog(parsePiPackageReleaseManifest(fixture()).package),
    ).toBeNull();
    expect(readPluginChangelog(changelog(" \n\t"), " \n")).toBeNull();
  });

  it.each(["HISTORY", "history.markdown", "Changelog.txt"])(
    "supports the documented alternate root filename %s",
    (name) =>
      expect(
        readPluginChangelog(changelog("History snapshot", name))?.kind,
      ).toBe("changelog"),
  );

  it.each([
    Buffer.from([0xc3, 0x28]),
    Buffer.from("Binary\0payload"),
    Buffer.from("Control\u001b[31m"),
    Buffer.from("x".repeat(256 * 1024 + 1)),
    Buffer.from("界".repeat(90_000)),
  ])("rejects oversized, binary or invalid UTF-8 documents", (bytes) => {
    expect(readPluginChangelog(changelog(bytes))).toBeNull();
  });

  it("accepts valid UTF-8 up to the exact byte boundary", () => {
    const text = `更新\n${"x".repeat(256 * 1024 - 7)}`;
    expect(readPluginChangelog(changelog(text))?.text).toBe(text);
  });

  it("pins source links to the frozen commit and encoded package path, including persisted extracted notes", () => {
    const manifest = withEntries([
      file("package/CHANGELOG.md", "## 1.2.3\nCurrent"),
    ]);
    const url = "https://github.com/team/registry.git";
    const commit = "a".repeat(40);
    manifest.package.source = {
      kind: "git",
      url,
      commit,
      requested: `${url}#${commit}`,
      path: "packages/review notes#1",
    };
    const snapshot = parsePiPackageReleaseManifest(manifest).package;
    const expected = `https://github.com/team/registry/blob/${commit}/packages/review%20notes%231/CHANGELOG.md`;
    expect(readPluginChangelog(snapshot)?.sourceUrl).toBe(expected);
    expect(readPluginChangelog(snapshot, "Current")?.sourceUrl).toBe(expected);
    expect(
      readPluginChangelog(snapshot, "Independent notes")?.sourceUrl,
    ).toBeNull();
    expect(
      readPluginChangelog(changelog("Full snapshot"))?.sourceUrl,
    ).toBeNull();
  });

  it.each([
    "https://github.com.evil.test/team/repo.git",
    "https://code.example/team/repo.git",
  ])("does not create GitHub links from an unrelated source %s", (url) => {
    const manifest = withEntries([
      file("package/CHANGELOG.md", "## 1.2.3\nCurrent"),
    ]);
    manifest.package.source = {
      kind: "git",
      url,
      requested: url,
      commit: "a".repeat(40),
    };
    expect(
      readPluginChangelog(parsePiPackageReleaseManifest(manifest).package)
        ?.sourceUrl,
    ).toBeNull();
  });

  it.each([
    "ssh://git@github.com/team/repo.git",
    "https://credential@github.com/team/repo.git",
    "https://github.com/team/repo.git?token=secret",
    "https://github.com/team/repo.git#main",
  ])(
    "rejects unsafe snapshot provenance before changelog derivation %s",
    (url) => {
      const manifest = withEntries([
        file("package/CHANGELOG.md", "## 1.2.3\nCurrent"),
      ]);
      manifest.package.source = {
        kind: "git",
        url,
        requested: url,
        commit: "a".repeat(40),
      };
      expect(() => parsePiPackageReleaseManifest(manifest)).toThrow(
        "pi_package_invalid_source",
      );
    },
  );

  it("keeps historical content checksum-bound rather than following newer changelog bytes", () => {
    const old = withEntries([
      file("package/CHANGELOG.md", "## 1.2.3\nOriginal"),
    ]);
    const checksum = marketReleaseChecksum(old);
    const latest = withEntries([
      file("package/CHANGELOG.md", "## 1.2.3\nChanged later"),
    ]);
    expect(
      readPluginChangelog(parsePiPackageReleaseManifest(old, checksum).package)
        ?.text,
    ).toBe("Original");
    expect(() => parsePiPackageReleaseManifest(latest, checksum)).toThrow(
      "pi_package_checksum_mismatch",
    );
  });

  it("scans both extracted notes and the entire file even when no matching version exists", () => {
    const secret = `sk-${"x".repeat(40)}`;
    const manifest = withEntries([
      file("package/CHANGELOG.md", `## 1.2.3\n${secret}`),
    ]);
    const notes = readPluginChangelog(
      parsePiPackageReleaseManifest(manifest).package,
    );
    const scan = scanPiPackageReleaseManifest(manifest, notes?.text);
    expect(scan.status).toBe("blocked");
    expect(scan.findings).toContainEqual({
      kind: "openai_key",
      path: "releaseNotes",
    });
    const unmatched = withEntries([
      file("package/HISTORY", `## Unreleased\n${secret}`),
    ]);
    expect(
      readPluginChangelog(parsePiPackageReleaseManifest(unmatched).package)
        ?.kind,
    ).toBe("changelog");
    expect(scanPiPackageReleaseManifest(unmatched).status).toBe("blocked");
  });
});
