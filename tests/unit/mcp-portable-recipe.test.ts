// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseServerRecipe,
  recipeToDeploymentData,
  type ServerRecipe,
} from "@/lib/workspace/server-recipe";
import { resolveSpawnSpec } from "@/lib/process/spawn-spec";
import { isValidMcpRef, parseMcpJsonConfig } from "@/lib/workspace/custom-mcp";
import {
  isValidDockerImageRef,
  parseDockerJsonArgs,
} from "@/lib/workspace/docker-json-command";
import {
  McpPinningError,
  resolvePinnedMcpRecipe,
} from "@/lib/process/mcp-pinning";
import {
  assertSessionMcpRecipePinned,
  isPinnedPythonHttpsGitSelector,
  mcpDefinitionChecksum,
  McpRecipePinError,
} from "@/lib/process/mcp-definition";
import { sessionMcpPackageLaunch } from "@/lib/process/mcp-runtime-image";

describe("portable MCP recipes", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("preserves legacy immutable grants but detects cwd, binding and sandbox changes", () => {
    const installCfg = {
      command: "npx",
      args: ["server@1.0.0"],
      env: { API_KEY: "" },
    };
    const recipe = {
      serverId: null,
      name: null,
      source: "config",
      sourceRef: "npx",
      installCfg,
    };
    const legacy =
      "53dd503eb0ee3e9e8163804549a556e8e41967b4d78d61640a8f16022f8a325a";
    expect(mcpDefinitionChecksum(recipe)).toBe(legacy);
    expect(
      mcpDefinitionChecksum({
        ...recipe,
        runtimeTarget: "managed",
        runtimeSandboxId: null,
      }),
    ).toBe(legacy);
    const hashes = [
      legacy,
      ...[{ cwd: "src" }, { envBindings: { KEY: "API_KEY" } }].map((config) =>
        mcpDefinitionChecksum({
          ...recipe,
          installCfg: { ...installCfg, ...config },
        }),
      ),
      ...["one", "two"].map((runtimeSandboxId) =>
        mcpDefinitionChecksum({
          ...recipe,
          runtimeTarget: "workspace_sandbox",
          runtimeSandboxId,
        }),
      ),
    ];
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it.each([
    {
      command: "npx",
      args: ["-y", "@team/mcp", "--label", "two words"],
      expected: ["-y", "@team/mcp@1.2.3", "--label", "two words"],
    },
    {
      command: "npx",
      args: ["--package=@team/mcp", "mcp"],
      expected: ["--package=@team/mcp@1.2.3", "mcp"],
    },
    {
      command: "uvx",
      args: ["mcp-time", "--timezone", "UTC"],
      expected: ["mcp-time==1.2.3", "--timezone", "UTC"],
    },
    {
      command: "uv",
      args: ["tool", "run", "--from", "mcp-time", "--with=dependency", "mcp"],
      expected: [
        "tool",
        "run",
        "--from",
        "mcp-time==1.2.3",
        "--with=dependency==1.2.3",
        "mcp",
      ],
    },
  ])(
    "pins $command package selectors without changing executable arguments",
    async ({ command, args, expected }) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          Response.json({
            "dist-tags": { latest: "1.2.3" },
            info: { version: "1.2.3" },
          }),
        ),
      );
      const recipe = {
        source: "config",
        sourceRef: command,
        installCfg: { command, args, env: { TOKEN: "unchanged" } },
      };
      const pinned = await resolvePinnedMcpRecipe(recipe);
      expect(pinned.installCfg).toEqual({
        command,
        args: expected,
        env: { TOKEN: "unchanged" },
      });
      expect(recipe.installCfg.args).toEqual(args);
      expect(() =>
        assertSessionMcpRecipePinned({
          ...recipe,
          ...pinned,
          serverId: null,
          name: null,
        }),
      ).not.toThrow();
    },
  );

  it("keeps exact package versions and Git commits without registry access", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    for (const [source, sourceRef] of [
      ["npm", "@team/mcp@1.2.3-beta.1"],
      ["pypi", "mcp-time[extra]==1.2.3"],
      ["github", `https://github.com/team/mcp#${"a".repeat(40)}`],
    ]) {
      expect(
        await resolvePinnedMcpRecipe({ source, sourceRef, installCfg: {} }),
      ).toEqual({ sourceRef, installCfg: {} });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("resolves a floating GitHub repository to the default-branch commit", async () => {
    const fetchMock = vi.fn(async () => Response.json({ sha: "a".repeat(40) }));
    vi.stubGlobal("fetch", fetchMock);
    const pinned = await resolvePinnedMcpRecipe({
      source: "github",
      sourceRef: "https://github.com/team/mcp",
      installCfg: {},
    });
    expect(pinned.sourceRef).toBe(
      `https://github.com/team/mcp#${"a".repeat(40)}`,
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.github.com/repos/team/mcp/commits/HEAD",
      expect.objectContaining({
        redirect: "error",
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it.each(["github:team/mcp", "team/mcp", "git+https://github.com/team/mcp"])(
    "pins npm GitHub selector %s",
    async (ref) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ sha: "a".repeat(40) })),
      );
      const pinned = await resolvePinnedMcpRecipe({
        source: "config",
        sourceRef: "npx",
        installCfg: { command: "npx", args: ["-y", ref] },
      });
      expect(pinned.installCfg).toEqual({
        command: "npx",
        args: ["-y", `https://github.com/team/mcp#${"a".repeat(40)}`],
      });
    },
  );

  it.each([
    { command: "uv", args: ["run", "--with", "mcp-time", "mcp"] },
    {
      command: "uvx",
      args: ["--from", "git+https://example.com/team/mcp@v1", "mcp"],
    },
    { command: "npx", args: ["git+https://example.com/team/mcp#v1"] },
  ])(
    "preserves nonregistry $command deployment recipes without bypassing the session boundary",
    async (installCfg) => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const recipe = {
        source: "config",
        sourceRef: installCfg.command,
        installCfg,
      };
      expect(await resolvePinnedMcpRecipe(recipe)).toEqual({
        sourceRef: recipe.sourceRef,
        installCfg,
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(() =>
        assertSessionMcpRecipePinned({ ...recipe, serverId: null, name: null }),
      ).toThrow("MCP_EXACT_PACKAGE_VERSION_REQUIRED");
    },
  );

  it("retains the immutable session boundary for floating selectors", () => {
    expect(() =>
      assertSessionMcpRecipePinned({
        source: "npm",
        sourceRef: "@team/mcp",
        installCfg: {},
        serverId: null,
        name: null,
      }),
    ).toThrow("MCP_EXACT_PACKAGE_VERSION_REQUIRED");
  });

  it.each([
    {
      command: "uvx",
      args: [
        "--from",
        `git+https://github.com/asharca/ros-mcp.git@${"c".repeat(40)}`,
        "ros-mcp",
      ],
    },
    {
      command: "uvx",
      args: [
        `--from=git+https://github.com/asharca/ros-mcp@${"A".repeat(40)}`,
        "ros-mcp",
        "--host",
        "192.0.2.1",
      ],
    },
    {
      command: "uv",
      args: [
        "tool",
        "run",
        "--from",
        `git+https://gitlab.com/group/sub/ros-mcp.git@${"0123456789abcdef".repeat(2)}01234567#subdirectory=packages/mcp`,
        "--with",
        "pydantic==2.14.4",
        "ros-mcp",
      ],
    },
    {
      command: "uvx",
      args: [
        "--with",
        `git+https://git.example.test/team/helper.git@${"b".repeat(40)}`,
        "mcp-time[extra]==1.2.3",
      ],
    },
  ])(
    "accepts full 40-char HTTPS Git commit pins for $command without registry access",
    async (installCfg) => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const recipe = {
        source: "config",
        sourceRef: installCfg.command,
        installCfg,
        serverId: null,
        name: "Git Python MCP",
      };
      expect(await resolvePinnedMcpRecipe(recipe)).toEqual({
        sourceRef: recipe.sourceRef,
        installCfg,
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(() => assertSessionMcpRecipePinned(recipe)).not.toThrow();
      const spec = resolveSpawnSpec(recipe);
      expect(spec.kind).toBe("bridge");
      if (spec.kind === "bridge") {
        expect(spec.image).toBe("ghcr.io/astral-sh/uv:python3.13-bookworm");
      }
      const launch = sessionMcpPackageLaunch(recipe);
      expect(launch?.manager).toBe("python");
    },
  );

  it("keeps pinned Python Git --from untouched while pinning floating PyPI --with selectors", async () => {
    const sha = "a".repeat(40);
    const gitRef = `git+https://github.com/asharca/ros-mcp.git@${sha}`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ info: { version: "2.3.4" } })),
    );
    const recipe = {
      source: "config",
      sourceRef: "uvx",
      installCfg: {
        command: "uvx",
        args: ["--from", gitRef, "--with", "extra-dep", "ros-mcp"],
      },
      serverId: null,
      name: null,
    };
    const pinned = await resolvePinnedMcpRecipe(recipe);
    expect(pinned.installCfg).toEqual({
      command: "uvx",
      args: ["--from", gitRef, "--with", "extra-dep==2.3.4", "ros-mcp"],
    });
    expect(() =>
      assertSessionMcpRecipePinned({ ...recipe, ...pinned }),
    ).not.toThrow();
  });

  it.each([
    {
      command: "uvx",
      args: [
        "--from",
        "git+https://github.com/asharca/ros-mcp.git@v0.2.0",
        "ros-mcp",
        "--config",
        "/toolplane/config/devices.json",
      ],
      expectedArgs: (sha: string) => [
        "--from",
        `git+https://github.com/asharca/ros-mcp.git@${sha}`,
        "ros-mcp",
        "--config",
        "/toolplane/config/devices.json",
      ],
      expectedUrls: [
        "https://api.github.com/repos/asharca/ros-mcp/commits/v0.2.0",
      ],
    },
    {
      command: "uvx",
      args: ["--from=git+https://github.com/asharca/ros-mcp@main", "ros-mcp"],
      expectedArgs: (sha: string) => [
        `--from=git+https://github.com/asharca/ros-mcp@${sha}`,
        "ros-mcp",
      ],
      expectedUrls: [
        "https://api.github.com/repos/asharca/ros-mcp/commits/main",
      ],
    },
    {
      command: "uv",
      args: [
        "tool",
        "run",
        "--from",
        "git+https://github.com/asharca/ros-mcp.git#subdirectory=packages/mcp",
        "--with",
        "extra-dep",
        "ros-mcp",
      ],
      expectedArgs: (sha: string) => [
        "tool",
        "run",
        "--from",
        `git+https://github.com/asharca/ros-mcp.git@${sha}#subdirectory=packages/mcp`,
        "--with",
        "extra-dep==2.3.4",
        "ros-mcp",
      ],
      expectedUrls: [
        "https://api.github.com/repos/asharca/ros-mcp/commits/HEAD",
        "https://pypi.org/pypi/extra-dep/json",
      ],
    },
    {
      command: "uvx",
      args: [
        "--with",
        "git+https://github.com/asharca/helper.git@c661c10",
        "mcp-time==1.2.3",
      ],
      expectedArgs: (sha: string) => [
        "--with",
        `git+https://github.com/asharca/helper.git@${sha}`,
        "mcp-time==1.2.3",
      ],
      expectedUrls: [
        "https://api.github.com/repos/asharca/helper/commits/c661c10",
      ],
    },
  ])(
    "pins floating GitHub selector for $command to a 40-char commit SHA",
    async ({ command, args, expectedArgs, expectedUrls }) => {
      const sha = "c661c10c8dc53d10731532dc9358360f4523fd74";
      const fetchMock = vi.fn(async (url: string) =>
        url.startsWith("https://pypi.org/")
          ? Response.json({ info: { version: "2.3.4" } })
          : Response.json({ sha }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const recipe = {
        source: "config",
        sourceRef: command,
        installCfg: { command, args, env: { TOKEN: "unchanged" } },
        serverId: null,
        name: null,
      };
      const pinned = await resolvePinnedMcpRecipe(recipe);
      expect(pinned.installCfg).toEqual({
        command,
        args: expectedArgs(sha),
        env: { TOKEN: "unchanged" },
      });
      expect(recipe.installCfg.args).toEqual(args);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(expectedUrls);
      expect(() =>
        assertSessionMcpRecipePinned({ ...recipe, ...pinned }),
      ).not.toThrow();
    },
  );

  it.each([
    {
      label: "positional Python Git URL",
      args: ["git+https://github.com/asharca/ros-mcp.git@v0.2.0"],
    },
    {
      label: "credentials in GitHub URL",
      args: [
        "--from",
        "git+https://token@github.com/asharca/ros-mcp.git@v0.2.0",
        "ros-mcp",
      ],
    },
    {
      label: "query string in GitHub URL",
      args: [
        "--from",
        "git+https://github.com/asharca/ros-mcp.git?ref=main@v0.2.0",
        "ros-mcp",
      ],
    },
    {
      label: "empty revision separator",
      args: [
        "--from",
        "git+https://github.com/asharca/ros-mcp.git@",
        "ros-mcp",
      ],
    },
    {
      label: "unsupported egg fragment",
      args: [
        "--from",
        "git+https://github.com/asharca/ros-mcp.git@v0.2.0#egg=ros-mcp",
        "ros-mcp",
      ],
    },
    {
      label: "path-traversal subdirectory fragment",
      args: [
        "--from",
        "git+https://github.com/asharca/ros-mcp.git@v0.2.0#subdirectory=../escape",
        "ros-mcp",
      ],
    },
  ])(
    "does not fetch or rewrite unsafe or unsupported Python GitHub selector ($label)",
    async ({ args }) => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const recipe = {
        source: "config",
        sourceRef: "uvx",
        installCfg: { command: "uvx", args },
        serverId: null,
        name: null,
      };
      expect(await resolvePinnedMcpRecipe(recipe)).toEqual({
        sourceRef: "uvx",
        installCfg: recipe.installCfg,
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(() => assertSessionMcpRecipePinned(recipe)).toThrow(
        "MCP_EXACT_PACKAGE_VERSION_REQUIRED",
      );
    },
  );

  it("wraps GitHub lookup failures for floating uvx GitHub selectors as McpPinningError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Not Found", { status: 404 })),
    );
    await expect(
      resolvePinnedMcpRecipe({
        source: "config",
        sourceRef: "uvx",
        installCfg: {
          command: "uvx",
          args: [
            "--from",
            "git+https://github.com/asharca/ros-mcp.git@nonexistent-tag",
            "ros-mcp",
          ],
        },
      }),
    ).rejects.toMatchObject({
      name: "McpPinningError",
      code: "mcpVersionResolutionFailed",
    });
    await expect(
      resolvePinnedMcpRecipe({
        source: "config",
        sourceRef: "uvx",
        installCfg: {
          command: "uvx",
          args: [
            "--from",
            "git+https://github.com/asharca/ros-mcp.git@nonexistent-tag",
            "ros-mcp",
          ],
        },
      }),
    ).rejects.toBeInstanceOf(McpPinningError);
  });

  it.each([
    // Tag, branch, short/oversized/non-hex SHA, missing revision, wrong separator
    "git+https://github.com/asharca/ros-mcp.git@v0.2.0",
    "git+https://github.com/asharca/ros-mcp.git@main",
    "git+https://github.com/asharca/ros-mcp.git@c661c10",
    `git+https://github.com/asharca/ros-mcp.git@${"a".repeat(39)}`,
    `git+https://github.com/asharca/ros-mcp.git@${"a".repeat(41)}`,
    `git+https://github.com/asharca/ros-mcp.git@${"g".repeat(40)}`,
    "git+https://github.com/asharca/ros-mcp.git",
    `git+https://github.com/asharca/ros-mcp.git#${"a".repeat(40)}`,
    // Unsupported schemes, credentials, query, unsafe hosts, path traversal, bad fragment
    `git+http://github.com/asharca/ros-mcp.git@${"a".repeat(40)}`,
    `git+ssh://git@github.com/asharca/ros-mcp.git@${"a".repeat(40)}`,
    `git+git://github.com/asharca/ros-mcp.git@${"a".repeat(40)}`,
    `https://github.com/asharca/ros-mcp.git@${"a".repeat(40)}`,
    `git+https://token@github.com/asharca/ros-mcp.git@${"a".repeat(40)}`,
    `git+https://user:pass@github.com/asharca/ros-mcp.git@${"a".repeat(40)}`,
    `git+https://github.com/asharca/ros-mcp.git?ref=main@${"a".repeat(40)}`,
    `git+https://localhost/asharca/ros-mcp.git@${"a".repeat(40)}`,
    `git+https://127.0.0.1/asharca/ros-mcp.git@${"a".repeat(40)}`,
    `git+https://[::1]/asharca/ros-mcp.git@${"a".repeat(40)}`,
    `git+https://git.local/asharca/ros-mcp.git@${"a".repeat(40)}`,
    `git+https://github.com/only-owner@${"a".repeat(40)}`,
    `git+https://github.com/asharca/../ros-mcp.git@${"a".repeat(40)}`,
    `git+https://github.com/asharca/ros-mcp.git@${"a".repeat(40)}#egg=ros-mcp`,
    `git+https://github.com/asharca/ros-mcp.git@${"a".repeat(40)}#subdirectory=../escape`,
  ])(
    "rejects unpinned or unsupported Python Git selector %s with actionable guidance",
    (selector) => {
      expect(isPinnedPythonHttpsGitSelector(selector)).toBe(false);
      const recipe = {
        source: "config",
        sourceRef: "uvx",
        installCfg: {
          command: "uvx",
          args: ["--from", selector, "ros-mcp"],
        },
        serverId: null,
        name: null,
      };
      let caught: unknown;
      try {
        assertSessionMcpRecipePinned(recipe);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(McpRecipePinError);
      expect(caught).toMatchObject({
        code: "MCP_EXACT_PACKAGE_VERSION_REQUIRED",
      });
      expect((caught as Error).message).toContain("Revision was not published");
      expect((caught as Error).message).toContain(
        "git+https://github.com/owner/repo.git@<40-char-sha>",
      );
    },
  );

  it("still rejects positional Python Git URLs and floating packages paired with --with", () => {
    const sha = "a".repeat(40);
    expect(() =>
      assertSessionMcpRecipePinned({
        source: "config",
        sourceRef: "uvx",
        installCfg: {
          command: "uvx",
          args: [`git+https://github.com/asharca/ros-mcp.git@${sha}`],
        },
        serverId: null,
        name: null,
      }),
    ).toThrow("MCP_EXACT_PACKAGE_VERSION_REQUIRED");
    expect(() =>
      assertSessionMcpRecipePinned({
        source: "config",
        sourceRef: "uvx",
        installCfg: {
          command: "uvx",
          args: ["--with", "dep==1.0.0", "floating-mcp"],
        },
        serverId: null,
        name: null,
      }),
    ).toThrow("MCP_EXACT_PACKAGE_VERSION_REQUIRED");
  });

  it("round-trips JSON argv and launches only through the hardened Docker bridge", () => {
    const recipe = parseServerRecipe({
      source: "config",
      ref: "npx",
      command: "npx",
      args: ["-y", "@team/mcp@1.2.3", "--label", "two words"],
      env: ["TOKEN"],
    });
    expect(recipe).not.toBeNull();
    if (!recipe) throw new Error("Expected parsed recipe");
    const data = recipeToDeploymentData(recipe);
    expect(data.installCfg).toMatchObject({
      command: "npx",
      args: recipe.args,
      env: { TOKEN: "" },
      requiredEnv: ["TOKEN"],
    });
    const spec = resolveSpawnSpec({ ...data, serverId: null, name: "MCP" });
    expect(spec.kind).toBe("bridge");
    if (spec.kind !== "bridge") throw new Error("Expected bridge");
    expect(spec.command).toBe("docker");
    expect(spec.args).toContain("--read-only");
    expect(spec.args.slice(-5)).toEqual([
      "npx",
      "-y",
      "@team/mcp@1.2.3",
      "--label",
      "two words",
    ]);
  });
  it("retains the sandbox network policy for pinned Git fetches", () => {
    const recipe: ServerRecipe = {
      source: "config",
      ref: "uvx",
      command: "uvx",
      args: [
        "--from",
        `git+https://github.com/team/repo.git#${"a".repeat(40)}`,
        "mcp",
      ],
      network: "none",
      env: [],
    };
    const data = recipeToDeploymentData(recipe);
    const spec = resolveSpawnSpec({ ...data, serverId: null, name: "Git MCP" });
    if (spec.kind !== "bridge") throw new Error("Expected bridge");
    expect(
      spec.args.slice(
        spec.args.indexOf("--network"),
        spec.args.indexOf("--network") + 2,
      ),
    ).toEqual(["--network", "none"]);
    expect(spec.args).not.toContain("--network=host");
    expect(spec.image).toBe("ghcr.io/astral-sh/uv:python3.13-bookworm");
  });
  it.each([
    "example/mcp",
    "ghcr.io/team/mcp:stable",
    "registry.example:5000/team/mcp",
  ])(
    "preserves %s digests across direct and JSON recipe spawn",
    (repository) => {
      const image = `${repository}@sha256:${"a".repeat(64)}`;
      expect(isValidDockerImageRef(image)).toBe(true);
      expect(isValidMcpRef("docker", image)).toBe(true);
      expect(
        parseDockerJsonArgs(["run", "-i", "--rm", image, "--stdio"]),
      ).toEqual({ image, commandArgs: ["--stdio"] });
      const parsed = parseMcpJsonConfig(
        JSON.stringify({
          command: "docker",
          args: ["run", "-i", image, "--stdio"],
        }),
      );
      expect(parsed.installCfg).toMatchObject({
        command: "docker",
        args: ["run", "-i", image, "--stdio"],
      });
      for (const recipe of [
        parseServerRecipe({ source: "docker", ref: image, env: [] }),
        parseServerRecipe({
          source: "config",
          ref: "docker",
          command: "docker",
          args: ["run", "-i", image, "--stdio"],
          env: [],
        }),
      ]) {
        if (!recipe) throw new Error("Expected digest recipe");
        const spec = resolveSpawnSpec({
          ...recipeToDeploymentData(recipe),
          serverId: null,
          name: "Digest MCP",
        });
        if (spec.kind !== "bridge") throw new Error("Expected Docker bridge");
        expect(spec.image).toBe(image);
        expect(spec.args).toContain(image);
        expect(spec.args).toContain("--read-only");
      }
    },
  );
  it.each([
    "example/mcp@sha256:short",
    `example/mcp@sha256:${"g".repeat(64)}`,
    `example/mcp@sha256:${"a".repeat(65)}`,
    `example/mcp@sha256:${"a".repeat(64)} --privileged`,
    `--privileged@sha256:${"a".repeat(64)}`,
    `https://registry.example/mcp@sha256:${"a".repeat(64)}`,
  ])("rejects malformed and argument-shaped digest %s", (image) => {
    expect(isValidDockerImageRef(image)).toBe(false);
    expect(isValidMcpRef("docker", image)).toBe(false);
    expect(
      parseServerRecipe({ source: "docker", ref: image, env: [] }),
    ).toBeNull();
    expect(() => parseDockerJsonArgs(["run", image])).toThrow();
  });
});
