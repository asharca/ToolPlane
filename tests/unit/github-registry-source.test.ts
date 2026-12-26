// @vitest-environment node
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GithubRegistryTransport,
  parseGithubRegistryIndex,
} from "@/lib/plugins/github";

const commit = "a".repeat(40);
const resource = {
  id: "review",
  path: "skills/review",
};
const data = Buffer.from("# Review");
const sha = createHash("sha1")
  .update(`blob ${data.length}\0`)
  .update(data)
  .digest("hex");
const file = {
  type: "blob",
  mode: "100644",
  path: "skills/review/SKILL.md",
  size: data.length,
  sha,
};
afterEach(() => vi.unstubAllGlobals());

/** Serves public repository trees and raw blobs keyed by pinned commit. */
function stubRepository(commits: Record<string, Record<string, string>>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.hostname === "api.github.com") {
        const pinned = url.pathname.match(/\/git\/trees\/([a-f0-9]{40})$/)?.[1];
        if (!pinned) return Response.json({ private: false });
        return Response.json({
          truncated: false,
          tree: Object.entries(commits[pinned]).map(([path, text]) => ({
            type: "blob",
            mode: "100644",
            path,
            size: Buffer.byteLength(text),
            sha: createHash("sha1")
              .update(`blob ${Buffer.byteLength(text)}\0`)
              .update(text)
              .digest("hex"),
          })),
        });
      }
      const [, , , pinned, ...path] = url.pathname.split("/");
      return new Response(
        commits[pinned][path.map(decodeURIComponent).join("/")],
      );
    }),
  );
}

describe("GitHub registry source boundaries", () => {
  it("accepts v3 plugin directories and rejects retired v2 explicitly", () => {
    expect(
      parseGithubRegistryIndex({ schemaVersion: 3, plugins: [resource] }),
    ).toEqual({ schemaVersion: 3, plugins: [resource] });
    expect(() =>
      parseGithubRegistryIndex({ schemaVersion: 2, packages: [resource] }),
    ).toThrow("registry_index_v2_unsupported");
  });
  it.each([
    { schemaVersion: 3, plugins: [resource, resource] },
    {
      schemaVersion: 3,
      plugins: [resource, { id: "other", path: resource.path }],
    },
    ...["../escape", "./review", "skills\\review", "skills//review"].map(
      (path) => ({ schemaVersion: 3, plugins: [{ ...resource, path }] }),
    ),
    ...["Bad-id", "with.dot", "with_underscore", "-start", "a".repeat(65)].map(
      (id) => ({ schemaVersion: 3, plugins: [{ ...resource, id }] }),
    ),
    { schemaVersion: 3, plugins: [{ ...resource, version: "1.0.0" }] },
    { schemaVersion: 3, plugins: [resource], unrecognized: true },
    { schemaVersion: 1, resources: [] },
  ])("rejects ambiguous or escaping plugin identities and paths", (raw) => {
    expect(() => parseGithubRegistryIndex(raw)).toThrow();
  });
  it("uses a slugified package name when the repository has no index", async () => {
    const packageData = Buffer.from(
      JSON.stringify({ name: "@acme/review-tools", version: "1.0.0" }),
    );
    const packageFile = {
      ...file,
      path: "package.json",
      size: packageData.length,
      sha: createHash("sha1")
        .update(`blob ${packageData.length}\0`)
        .update(packageData)
        .digest("hex"),
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("/git/trees/")
          ? Response.json({ truncated: false, tree: [packageFile] })
          : url.includes("api.github.com")
            ? Response.json({ private: false })
            : new Response(packageData),
      ),
    );
    const transport = new GithubRegistryTransport(
      "acme/source",
      undefined,
      "public",
    );
    await expect(transport.index("acme/source", commit)).resolves.toEqual({
      schemaVersion: 3,
      plugins: [{ id: "acme-review-tools", path: "" }],
    });
    await expect(
      transport.directory("acme/source", commit, ""),
    ).resolves.toEqual([
      { path: "package.json", data: packageData, executable: false },
    ]);
  });
  it("uses native identifiers and local marketplace paths ahead of generic skills", async () => {
    const next = "b".repeat(40);
    const descriptor = JSON.stringify({ name: "review", version: "1.0.0" });
    stubRepository({
      [commit]: {
        ".claude-plugin/plugin.json": descriptor,
        "skills/x/SKILL.md": "skill",
      },
      [next]: {
        ".agents/plugins/marketplace.json": JSON.stringify({
          plugins: [
            {
              name: "review",
              source: { source: "local", path: "./plugins/review" },
            },
          ],
        }),
        "plugins/review/.codex-plugin/plugin.json": descriptor,
        "plugins/review/skills/x/SKILL.md": "skill",
        "unpublished/SKILL.md": "excluded",
      },
    });
    const transport = new GithubRegistryTransport(
      "acme/source",
      undefined,
      "public",
    );
    expect((await transport.index("acme/source", commit)).plugins).toEqual([
      { id: "review", path: "" },
    ]);
    expect((await transport.index("acme/source", next)).plugins).toEqual([
      { id: "review", path: "plugins/review" },
    ]);
  });
  it.each([
    "./../outside",
    "https://example.com/repo",
    { source: "github", repo: "other/private" },
  ])("rejects external or escaping marketplace sources %j", async (source) => {
    stubRepository({
      [commit]: {
        ".omp-plugin/marketplace.json": JSON.stringify({
          plugins: [{ name: "other", source }],
        }),
      },
    });
    await expect(
      new GithubRegistryTransport("acme/source", undefined, "public").index(
        "acme/source",
        commit,
      ),
    ).rejects.toThrow(/registry_index_invalid|plugin_marketplace_unsupported/);
  });
  it("keeps root-based skill collections in one package without capturing unrelated skills", async () => {
    stubRepository({
      [commit]: {
        ".claude-plugin/marketplace.json": JSON.stringify({
          plugins: ["css", "pdf"].map((name) => ({
            name,
            source: "./",
            strict: false,
            skills: [`./skills/${name}`],
          })),
        }),
        "skills/css/SKILL.md": "css",
        "skills/pdf/SKILL.md": "pdf",
        "drafts/SKILL.md": "excluded",
      },
    });
    const transport = new GithubRegistryTransport(
      "acme/skills",
      undefined,
      "public",
    );
    expect((await transport.index("acme/skills", commit)).plugins).toEqual([
      { id: "skills", path: "", skills: ["skills/css", "skills/pdf"] },
    ]);
  });
  it("imports a skills-only repository as one plugin of its skill directories", async () => {
    stubRepository({
      [commit]: {
        "README.md": "# Skills",
        ".github/workflows/ci.yml": "on: push",
        "assets/logo.svg": "<svg/>",
        "skills/review/SKILL.md":
          "---\nname: review\ndescription: Review pull requests.\n---\n# Review",
        "skills/review/scripts/check.sh": "echo ok",
        "skills/write/SKILL.md":
          "---\nname: write\ndescription: Write docs.\n---\n# Write",
      },
    });
    const transport = new GithubRegistryTransport(
      "acme/agent_skills",
      undefined,
      "public",
    );
    const index = await transport.index("acme/agent_skills", commit);
    expect(index).toEqual({
      schemaVersion: 3,
      plugins: [
        {
          id: "agent-skills",
          path: "",
          skills: ["skills/review", "skills/write"],
        },
      ],
    });
    const files = await transport.directory(
      "acme/agent_skills",
      commit,
      "",
      index.plugins[0].skills,
    );
    expect(files.map((item) => item.path).sort()).toEqual(
      [
        "package.json",
        "skills/review/SKILL.md",
        "skills/review/scripts/check.sh",
        "skills/write/SKILL.md",
      ].sort(),
    );
    // Only skills are declared: no extensions, MCP, env or proxies.
    expect(
      JSON.parse(
        String(files.find((item) => item.path === "package.json")?.data),
      ),
    ).toEqual({
      name: "agent-skills",
      version: expect.stringMatching(/^0\.0\.0-skills-[a-f0-9]{12}$/),
      displayName: "agent_skills",
      keywords: ["skills"],
      pi: { skills: ["./skills/review", "./skills/write"] },
    });
  });
  it("versions a skills-only plugin by its skill files alone", async () => {
    const skill =
      "---\nname: review\ndescription: Review pull requests.\n---\n# Review";
    const [first, docsOnly, changed] = ["1", "2", "3"].map((digit) =>
      digit.repeat(40),
    );
    stubRepository({
      [first]: { "README.md": "# One", "review/SKILL.md": skill },
      [docsOnly]: {
        "README.md": "# Updated",
        "docs/guide.md": "guide",
        "review/SKILL.md": skill,
      },
      [changed]: { "README.md": "# One", "review/SKILL.md": `${skill}\nMore.` },
    });
    const transport = new GithubRegistryTransport(
      "acme/review",
      undefined,
      "public",
    );
    const manifests: Record<string, unknown>[] = [];
    for (const pinned of [first, docsOnly, changed]) {
      const [entry] = (await transport.index("acme/review", pinned)).plugins;
      const files = await transport.directory(
        "acme/review",
        pinned,
        entry.path,
        entry.skills,
      );
      manifests.push(
        JSON.parse(
          String(files.find((item) => item.path === "package.json")?.data),
        ),
      );
    }
    expect(manifests[0]).toMatchObject({
      name: "review",
      description: "Review pull requests.",
      pi: { skills: ["./review"] },
    });
    expect(manifests[1]).toEqual(manifests[0]);
    expect(manifests[2].version).not.toBe(manifests[0].version);
  });
  it("requires a SKILL.md without a root index and prefers a root package.json", async () => {
    const [empty, both] = ["4", "5"].map((digit) => digit.repeat(40));
    stubRepository({
      [empty]: { "README.md": "# Notes", "docs/skill.md": "not a skill" },
      [both]: {
        "package.json": JSON.stringify({ name: "@acme/tools" }),
        "skills/review/SKILL.md": "# Review",
      },
    });
    const transport = new GithubRegistryTransport(
      "acme/source",
      undefined,
      "public",
    );
    await expect(transport.index("acme/source", empty)).rejects.toMatchObject({
      code: "registry_index_invalid",
    });
    await expect(transport.index("acme/source", both)).resolves.toEqual({
      schemaVersion: 3,
      plugins: [{ id: "acme-tools", path: "" }],
    });
  });
  it("downloads bytes only from the resolved SHA and verifies their Git blob identity without exposing credentials", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = new URL(input);
        if (url.hostname === "api.github.com") {
          if (url.pathname.startsWith("/repos/acme/source")) {
            return new Response(null, {
              status: 301,
              headers: {
                location: `https://api.github.com/repositories/123${url.pathname.slice("/repos/acme/source".length)}${url.search}`,
              },
            });
          }
          if (url.pathname.includes("/git/trees/")) {
            expect(url.pathname.endsWith(commit)).toBe(true);
            return Response.json({ truncated: false, tree: [file] });
          }
          return url.pathname === "/repositories/123"
            ? Response.json({ private: false })
            : Response.json({ message: "Not Found" }, { status: 404 });
        }
        expect(url.hostname).toBe("raw.githubusercontent.com");
        expect(url.pathname).toBe(
          `/acme/source/${commit}/skills/review/SKILL.md`,
        );
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        return new Response(data);
      }),
    );
    const files = await new GithubRegistryTransport(
      "acme/source",
      "github_pat_private_credential",
      "public",
    ).directory("acme/source", commit, "skills/review");
    expect(files).toEqual([{ path: "SKILL.md", data, executable: false }]);
  });
  it.each([
    "https://evil.test/repositories/123",
    "http://api.github.com/repositories/123",
    "https://credential@api.github.com/repositories/123",
    "https://api.github.com/repos/other/source",
    "https://api.github.com/repositories/123/git/trees/main",
    "https://api.github.com/repositories/123?access=other",
  ])(
    "does not send a scoped token to an unsafe rename target %s",
    async (location) => {
      const fetch = vi.fn(
        async () => new Response(null, { status: 301, headers: { location } }),
      );
      vi.stubGlobal("fetch", fetch);
      await expect(
        new GithubRegistryTransport(
          "acme/source",
          "private-token",
          "private",
        ).resolveCommit("acme/source", "main"),
      ).rejects.toMatchObject({ code: "github_request_failed" });
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it("resolves a branch when commit details exceed general response limits", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ sha: commit, patch: "x".repeat(17 * 1024 * 1024) }),
      ),
    );
    await expect(
      new GithubRegistryTransport(
        "acme/source",
        "private-token",
        "private",
      ).resolveCommit("acme/source", "main"),
    ).resolves.toBe(commit);
  });

  it("keeps branch resolution pinned across a permanent repository rename", async () => {
    const branch = "release/next";
    const suffix = `/commits/${encodeURIComponent(branch)}`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = new URL(input);
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer private-token",
        );
        if (url.pathname === `/repos/acme/source${suffix}`) {
          return new Response(null, {
            status: 308,
            headers: {
              location: `https://api.github.com/repositories/123${suffix}`,
            },
          });
        }
        if (
          url.origin !== "https://api.github.com" ||
          url.pathname !== `/repositories/123${suffix}`
        )
          throw new Error("Unexpected destination");
        return Response.json({ sha: commit });
      }),
    );
    await expect(
      new GithubRegistryTransport(
        "acme/source",
        "private-token",
        "private",
      ).resolveCommit("acme/source", branch),
    ).resolves.toBe(commit);
  });
  it.each([
    { truncated: true, tree: [file] },
    { truncated: false, tree: [{ ...file, mode: "120000" }] },
    { truncated: false, tree: [{ ...file, type: "commit", mode: "160000" }] },
    { truncated: false, tree: [{ ...file, path: "skills/review/../escape" }] },
    {
      truncated: false,
      tree: [file, { ...file, path: "skills/review/skill.md" }],
    },
    { truncated: false, tree: [{ ...file, size: 5 * 1024 * 1024 }] },
  ])("fails closed for incomplete, aliased or unsafe trees", async (tree) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("/git/trees/")
          ? Response.json(tree)
          : Response.json({ private: false }),
      ),
    );
    await expect(
      new GithubRegistryTransport("acme/source", undefined, "public").directory(
        "acme/source",
        commit,
        "skills/review",
      ),
    ).rejects.toThrow();
  });
  it("uses the tree's Git object if the public CDN is unavailable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.startsWith("https://raw.githubusercontent.com/"))
          return new Response(null, { status: 503 });
        if (url.includes("/git/trees/"))
          return Response.json({ truncated: false, tree: [file] });
        if (url.endsWith(`/git/blobs/${sha}`))
          return Response.json({
            sha,
            size: data.length,
            encoding: "base64",
            content: data.toString("base64"),
          });
        return Response.json({ private: false });
      }),
    );
    const [result] = await new GithubRegistryTransport(
      "acme/source",
      undefined,
      "public",
    ).directory("acme/source", commit, "skills/review");
    expect(result.data).toEqual(data);
  });
  it("rejects bytes inconsistent with the pinned tree even when the transport succeeds", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("/git/trees/")
          ? Response.json({ truncated: false, tree: [file] })
          : url.includes("api.github.com")
            ? Response.json({ private: false })
            : new Response("altered"),
      ),
    );
    await expect(
      new GithubRegistryTransport("acme/source", undefined, "public").directory(
        "acme/source",
        commit,
        "skills/review",
      ),
    ).rejects.toMatchObject({ code: "github_blob_invalid" });
  });
  it("never forwards a registry's scoped token to a different indexed repository", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        expect(new URL(input).hostname).toBe("api.github.com");
        return new Response(null, { status: 404 });
      }),
    );
    await expect(
      new GithubRegistryTransport(
        "acme/root",
        "github_pat_private_credential",
        "private",
      ).directory("other/private", commit, "skills/review"),
    ).rejects.toMatchObject({ code: "github_not_found" });
  });
  it("bounds a streamed response even when Content-Length is absent", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("/git/trees/")
          ? Response.json({ truncated: false, tree: [file] })
          : url.includes("api.github.com")
            ? Response.json({ private: false })
            : new Response(
                new ReadableStream({
                  start(controller) {
                    controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 1));
                    controller.close();
                  },
                }),
              ),
      ),
    );
    await expect(
      new GithubRegistryTransport("acme/source", undefined, "public").directory(
        "acme/source",
        commit,
        "skills/review",
      ),
    ).rejects.toMatchObject({ code: "github_response_too_large" });
  });
});
