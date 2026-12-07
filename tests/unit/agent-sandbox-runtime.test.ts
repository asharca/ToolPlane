import { assertDefined } from "../assert-defined";
import { describe, expect, it } from "vitest";
import {
  mkdir,
  mkdtemp,
  writeFile,
  readFile,
  stat,
  symlink,
  rm,
  realpath,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  PI_SDK_RUNTIME,
  SANDBOX_TURN_PREPARER,
  buildPiModelsConfig,
  buildSandboxSkillBundles,
  buildSandboxTranscript,
  normalizeSandboxWorkingDirectory,
  resolveSandboxMcpToolOrigin,
  sandboxRuntimeCanReachProxy,
  sandboxSkillBundleDigest,
  sandboxRuntimeSkillRoot,
  sandboxRuntimeStateRoot,
  waitForSandboxRuntimeInstall,
} from "@/lib/agents/sandbox-runtime";
import { createPiModel, resolveModelContext } from "@/lib/agents/model";
import { parsePiStreamLine } from "@/lib/agents/sandbox-runtime/pi-stream";
import type { SkillForPrompt } from "@/lib/agents/resolve";
import {
  parseRuntimeCommand,
  sessionRuntimeCommands,
  RUNTIME_COMMANDS_PART,
} from "@/lib/agents/runtime-commands";
import {
  agentSessionWorkspaceRoot,
  agentSessionWorkingDirectory,
  newSessionWorkspaceIsFlat,
} from "@/lib/agents/session-paths";

describe("sandbox Agent runtime helpers", () => {
  it("resolves native paths inside the session volume and pins revision resources", () => {
    const first = { conversationId: "session/a" };
    const second = { conversationId: "session_a" };
    const firstRoot = agentSessionWorkspaceRoot(first, false);
    const secondRoot = agentSessionWorkspaceRoot(second, false);
    expect(firstRoot).not.toBe(secondRoot);
    expect(firstRoot).toMatch(
      /^\/workspace\/conversations\/conversation-[a-f0-9]{64}$/,
    );
    expect(
      agentSessionWorkspaceRoot({ a2aContextId: first.conversationId }, false),
    ).not.toBe(firstRoot);
    expect(
      agentSessionWorkspaceRoot({ ...first, a2aContextId: "context" }, false),
    ).toBe(firstRoot);
    expect(agentSessionWorkingDirectory(firstRoot)).toBe(firstRoot);
    expect(
      agentSessionWorkingDirectory(firstRoot, "/workspace/project/../src"),
    ).toBe(`${firstRoot}/src`);
    expect(agentSessionWorkingDirectory(firstRoot, `${firstRoot}/src`)).toBe(
      `${firstRoot}/src`,
    );
    expect(() => agentSessionWorkingDirectory(firstRoot, "../../etc")).toThrow(
      /session workspace/,
    );
    expect(() => agentSessionWorkingDirectory(firstRoot, secondRoot)).toThrow(
      /session workspace/,
    );
    expect(() =>
      agentSessionWorkingDirectory(firstRoot, `${firstRoot}/../other`),
    ).toThrow(/session workspace/);
    // A new session owns the whole volume; earlier sessions keep their paths.
    expect(agentSessionWorkspaceRoot(first, true)).toBe("/workspace");
    expect(agentSessionWorkingDirectory("/workspace", "src/../app")).toBe(
      "/workspace/app",
    );
    expect(() => agentSessionWorkingDirectory("/workspace", "/etc")).toThrow(
      /session workspace/,
    );
    expect(
      newSessionWorkspaceIsFlat({ hasSandbox: false, checkpoint: null }),
    ).toBe(true);
    expect(
      newSessionWorkspaceIsFlat({
        hasSandbox: false,
        checkpoint: { flatWorkspace: false },
      }),
    ).toBe(false);
    expect(
      newSessionWorkspaceIsFlat({ hasSandbox: true, checkpoint: null }),
    ).toBe(false);
    expect(sandboxRuntimeStateRoot("pi-sdk", "agent", firstRoot)).not.toBe(
      sandboxRuntimeStateRoot("pi-sdk", "agent", secondRoot),
    );
    expect(
      sandboxRuntimeSkillRoot("pi-sdk", "agent", firstRoot, "revision-one"),
    ).not.toBe(
      sandboxRuntimeSkillRoot("pi-sdk", "agent", firstRoot, "revision-two"),
    );
    expect(PI_SDK_RUNTIME.directory).toBe(
      "/workspace/.toolplane/runtime-packages/pi-sdk-1.5.2",
    );
    const attachment = (runtimePath: string) => [
      {
        role: "user",
        parts: [
          {
            type: "file",
            filename: "input.txt",
            providerMetadata: { toolplane: { runtimePath } },
          },
        ],
      },
    ];
    expect(
      buildSandboxTranscript(
        attachment("/workspace/uploads/input.txt"),
        firstRoot,
      ),
    ).toContain(`${firstRoot}/uploads/input.txt`);
    expect(
      buildSandboxTranscript(
        attachment(`${firstRoot}/uploads/input.txt`),
        firstRoot,
      ),
    ).toContain(`${firstRoot}/uploads/input.txt`);
    expect(
      buildSandboxTranscript(
        attachment(`${secondRoot}/private.txt`),
        firstRoot,
      ),
    ).not.toContain(secondRoot);
  });
  it("batches exact host bytes with private permissions and rewrites every declared source", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sandbox-host-files-"));
    const hostRoot = join(directory, "private", "host sources");
    const files = [
      {
        path: join(hostRoot, "literal; touch injected.mjs"),
        content:
          "// Unicode 雪, quotes '\" and shell $(touch injected.mjs)\n\0\n",
      },
      { path: join(hostRoot, "factory.mjs"), content: "export default {};\n" },
      { path: join(hostRoot, "empty.mjs"), content: "" },
    ];
    const command = ["-e", `process.umask(0o000);${SANDBOX_TURN_PREPARER}`];
    try {
      const first = spawnSync(process.execPath, command, {
        cwd: directory,
        input: JSON.stringify({ files }),
        encoding: "utf8",
      });
      expect(first.status, first.stderr).toBe(0);
      for (const file of files) {
        expect(await readFile(file.path, "utf8")).toBe(file.content);
        expect((await stat(file.path)).mode & 0o777).toBe(0o600);
      }
      for (const path of [join(directory, "private"), hostRoot])
        expect((await stat(path)).mode & 0o777).toBe(0o700);
      await expect(stat(join(directory, "injected.mjs"))).rejects.toMatchObject(
        { code: "ENOENT" },
      );

      await writeFile(assertDefined(files[0]).path, "substituted host source");
      const outside = join(directory, "outside.mjs");
      await writeFile(outside, "must remain untouched");
      await rm(assertDefined(files[1]).path);
      await symlink(outside, assertDefined(files[1]).path);
      assertDefined(files[1]).content = "// new factory\n";
      const second = spawnSync(process.execPath, command, {
        cwd: directory,
        input: JSON.stringify({ files }),
        encoding: "utf8",
      });
      expect(second.status, second.stderr).toBe(0);
      for (const file of files)
        expect(await readFile(file.path, "utf8")).toBe(file.content);
      expect(await readFile(outside, "utf8")).toBe("must remain untouched");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("stops a host batch at the first write failure instead of starting later files", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sandbox-host-failure-"));
    const firstPath = join(directory, "first.mjs");
    const laterPath = join(directory, "later.mjs");
    try {
      const result = spawnSync(
        process.execPath,
        ["-e", SANDBOX_TURN_PREPARER],
        {
          input: JSON.stringify({
            files: [
              { path: firstPath, content: "first\n" },
              { path: directory, content: "must fail: target is a directory" },
              { path: laterPath, content: "must not be written" },
            ],
          }),
          encoding: "utf8",
        },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("EISDIR");
      expect(await readFile(firstPath, "utf8")).toBe("first\n");
      await expect(stat(laterPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("replaces revised skills including binary files and removes resources revoked by the next revision", async () => {
    const root = await mkdtemp(join(tmpdir(), "sandbox-prepared-skills-"));
    const skillRoot = join(root, "skills");
    const binary = Buffer.from([0, 255, 1, 128]);
    const run = (
      digest: string,
      files: { path: string; content: string; encoding?: "base64" }[],
    ) =>
      spawnSync(process.execPath, ["-e", SANDBOX_TURN_PREPARER], {
        input: JSON.stringify({
          directories: [root],
          files: [],
          skills: { root: skillRoot, digest, files },
        }),
        encoding: "utf8",
      });
    try {
      const first = run("revision-one", [
        { path: join(skillRoot, "old", "SKILL.md"), content: "first skill" },
        {
          path: join(skillRoot, "old", "asset.bin"),
          content: binary.toString("base64"),
          encoding: "base64",
        },
      ]);
      expect(first.status, first.stderr).toBe(0);
      expect(await readFile(join(skillRoot, "old", "asset.bin"))).toEqual(
        binary,
      );
      const revised = run("revision-two", [
        {
          path: join(skillRoot, "new", "SKILL.md"),
          content: "replacement skill",
        },
      ]);
      expect(revised.status, revised.stderr).toBe(0);
      expect(await readFile(join(skillRoot, "new", "SKILL.md"), "utf8")).toBe(
        "replacement skill",
      );
      await expect(stat(join(skillRoot, "old"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      const removed = run("no-skills", []);
      expect(removed.status, removed.stderr).toBe(0);
      await expect(stat(join(skillRoot, "new"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("verifies read-only LSP mount entrypoints and rejects missing or escaping paths", async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "sandbox-lsp-mount-")),
    );
    const lspDir = join(root, "lsp");
    const tsCli = join(
      lspDir,
      "node_modules",
      "typescript-language-server",
      "lib",
      "cli.mjs",
    );
    const pyrightEntry = join(
      lspDir,
      "node_modules",
      "pyright",
      "langserver.index.js",
    );
    const outside = join(root, "outside.js");
    const run = () =>
      spawnSync(process.execPath, ["-e", SANDBOX_TURN_PREPARER], {
        input: JSON.stringify({
          files: [],
          lspMountDirectory: lspDir,
        }),
        encoding: "utf8",
      });
    try {
      await mkdir(
        join(lspDir, "node_modules", "typescript-language-server", "lib"),
        {
          recursive: true,
        },
      );
      await mkdir(join(lspDir, "node_modules", "pyright"), { recursive: true });
      await writeFile(join(lspDir, ".artifact.json"), "{}");
      await writeFile(tsCli, "");
      await writeFile(pyrightEntry, "");
      const ok = run();
      expect(ok.status, ok.stderr).toBe(0);

      await rm(pyrightEntry);
      await writeFile(outside, "");
      await symlink(outside, pyrightEntry);
      const escaped = run();
      expect(escaped.status).not.toBe(0);
      expect(escaped.stderr).toContain("PI_LSP_ARTIFACT_INVALID");

      await rm(pyrightEntry);
      const missing = run();
      expect(missing.status).not.toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects substituted snapshot metadata and metadata symlinks before loading executable bytes", async () => {
    const verifierPath = join(
      process.cwd(),
      "scripts/pi-sdk-package-files.mjs",
    );
    const directory = await realpath(
      await mkdtemp(join(tmpdir(), "pi-sdk-files-")),
    );
    const manifestPath = join(directory, "manifest.json");
    const descriptor = {
      checksum: "a".repeat(64),
      root: join(directory, "snapshot"),
      manifestPath,
    };
    const verify = () =>
      spawnSync(process.execPath, [verifierPath], {
        input: JSON.stringify([descriptor]),
        encoding: "utf8",
      });
    try {
      await writeFile(
        manifestPath,
        JSON.stringify({ schemaVersion: 1, kind: "pi-package", package: {} }),
      );
      expect(verify().stderr).toContain("PI_PACKAGE_CHECKSUM_MISMATCH");
      await rm(manifestPath);
      const substituted = join(directory, "substituted.json");
      await writeFile(substituted, "{}");
      await symlink(substituted, manifestPath);
      expect(verify().stderr).toContain("PI_PACKAGE_CHECKSUM_MISMATCH");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("preserves SDK invocation names and conflict suffixes across saved catalogs without changing legacy case folding", () => {
    const commands = [
      { name: "Review" },
      { name: "review" },
      { name: "Review:1" },
      { name: "skill:MySkill" },
      { name: "new" },
    ];
    const history = [
      {
        parts: [
          {
            type: RUNTIME_COMMANDS_PART,
            data: { runtimeKind: "pi-sdk", commands },
          },
        ],
      },
    ];
    expect(
      sessionRuntimeCommands("pi-sdk", history).map((item) => item.name),
    ).toEqual(["compact", "Review", "review", "Review:1", "skill:MySkill"]);
    expect(sessionRuntimeCommands("pi", history)).toEqual([
      { name: "compact" },
    ]);
    expect(sessionRuntimeCommands("pi-sdk", [])).toEqual([{ name: "compact" }]);
    const handoff = {
      name: "handoff",
      description: "Generate a handoff document",
    };
    expect(
      sessionRuntimeCommands("pi-sdk", [
        {
          parts: [
            {
              type: RUNTIME_COMMANDS_PART,
              data: {
                runtimeKind: "pi-sdk",
                commands: [...commands, handoff],
              },
            },
          ],
        },
      ]),
    ).toContainEqual(handoff);
    expect(parseRuntimeCommand(" /Review:1 Keep Case ", "pi-sdk")).toEqual({
      name: "Review:1",
      args: "Keep Case",
    });
    expect(parseRuntimeCommand("/Review:1 Keep Case", "pi")).toEqual({
      name: "review:1",
      args: "Keep Case",
    });
    expect(parseRuntimeCommand("/FirstCommand", "pi-sdk")).toEqual({
      name: "FirstCommand",
      args: "",
    });
    expect(parseRuntimeCommand(`/${"a".repeat(101)}`, "pi-sdk")).toBeNull();
    expect(parseRuntimeCommand("/package/path", "pi-sdk")).toBeNull();
  });

  it("keeps work paths inside /workspace and never copies attachment bytes into the transcript", () => {
    expect(normalizeSandboxWorkingDirectory("/workspace/project/../src")).toBe(
      "/workspace/src",
    );
    expect(() => normalizeSandboxWorkingDirectory("../../etc")).toThrow(
      /under \/workspace/,
    );
    const transcript = buildSandboxTranscript([
      {
        role: "user",
        parts: [
          {
            type: "file",
            filename: "notes.txt",
            data: "secret-base64",
            providerMetadata: {
              toolplane: { runtimePath: "/workspace/uploads/notes.txt" },
            },
          },
        ],
      },
    ]);
    expect(transcript).toContain("/workspace/uploads/notes.txt");
    expect(transcript).not.toContain("secret-base64");
  });

  it("retains complete string and structured tool values in conversation history", () => {
    const input = `${"输入🙂".repeat(12_000)}input-tail`;
    const output = { text: `${"结果🙂".repeat(12_000)}output-tail` };
    const transcript = buildSandboxTranscript([
      {
        role: "assistant",
        parts: [
          {
            type: "work-tool",
            toolName: "native-tool",
            input,
            output,
          },
        ],
      },
    ]);
    expect(transcript).toBe(
      [
        "### ASSISTANT",
        "[Recorded successful tool call: native-tool]",
        `Input: ${input}`,
        `Output: ${JSON.stringify(output)}`,
      ].join("\n"),
    );
  });

  it("parses historical Pi JSONL text and failures", () => {
    expect(
      parsePiStreamLine(
        JSON.stringify({
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "hello" },
        }),
      ),
    ).toEqual({ delta: "hello" });
    expect(
      parsePiStreamLine(
        JSON.stringify({
          type: "message_update",
          assistantMessageEvent: {
            type: "thinking_delta",
            delta: "checking files",
          },
        }),
      ),
    ).toEqual({
      activities: [
        { type: "reasoning", status: "running", delta: "checking files" },
      ],
    });
    expect(
      parsePiStreamLine(
        JSON.stringify({
          type: "tool_execution_start",
          toolCallId: "call-1",
          toolName: "read_file",
          args: { path: "README.md" },
        }),
      ),
    ).toEqual({
      activities: [
        {
          type: "tool",
          status: "running",
          toolCallId: "call-1",
          toolName: "read_file",
          input: { path: "README.md" },
        },
      ],
    });
    expect(
      parsePiStreamLine(
        JSON.stringify({
          type: "toolplane_mcp_origin",
          toolCallId: "call-1",
          deploymentId: "dep-1",
          originalToolName: "read/file",
        }),
      ),
    ).toEqual({
      activities: [
        {
          type: "tool",
          status: "running",
          toolCallId: "call-1",
          deploymentId: "dep-1",
          originalToolName: "read/file",
        },
      ],
    });
    expect(
      parsePiStreamLine(
        JSON.stringify({
          type: "tool_execution_end",
          toolCallId: "call-1",
          toolName: "read_file",
          result: "contents",
          isError: false,
        }),
      ),
    ).toEqual({
      activities: [
        {
          type: "tool",
          status: "completed",
          toolCallId: "call-1",
          toolName: "read_file",
          output: "contents",
          isError: false,
        },
      ],
    });
    expect(
      parsePiStreamLine(
        JSON.stringify({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "done" }],
            stopReason: "stop",
            usage: { input: 80, output: 20, totalTokens: 100 },
          },
        }),
      ),
    ).toEqual({ assistantText: "done", contextTokens: 100 });
    expect(
      parsePiStreamLine(
        JSON.stringify({
          type: "message_end",
          message: {
            role: "assistant",
            content: [],
            stopReason: "error",
            errorMessage: "bad request",
          },
        }),
      ),
    ).toEqual({ error: "bad request", isError: true });
  });

  it("pins SDK install specs and disables package lifecycle scripts", () => {
    expect(PI_SDK_RUNTIME.specs).toEqual([
      "@earendil-works/pi-coding-agent@1.5.2",
      "@earendil-works/pi-ai@1.5.2",
    ]);
    expect(PI_SDK_RUNTIME).toMatchObject({
      ignoreScripts: true,
      allowBuilds: [],
    });
  });

  it("lets one cancelled caller stop waiting without cancelling a shared runtime install", async () => {
    const controller = new AbortController();
    let finishInstall!: (value: string) => void;
    const install = new Promise<string>((resolve) => {
      finishInstall = resolve;
    });
    const cancelled = waitForSandboxRuntimeInstall(install, controller.signal);
    const waiting = waitForSandboxRuntimeInstall(install);

    controller.abort();
    await expect(cancelled).rejects.toThrow("Sandbox runtime aborted.");
    finishInstall("/runtime/bin/pi");
    await expect(waiting).resolves.toBe("/runtime/bin/pi");
  });

  it("recovers MCP origin only from stable runtime aliases", () => {
    const servers = [
      { deploymentId: "dep-one", url: "https://runtime.example/one" },
      { deploymentId: "dep-two", url: "https://runtime.example/two" },
    ];
    expect(
      resolveSandboxMcpToolOrigin("mcp__s2_t4__search_files", servers),
    ).toEqual({ deploymentId: "dep-two" });
    expect(
      resolveSandboxMcpToolOrigin("mcp__tp_1_dep-one__read/file", servers),
    ).toEqual({
      deploymentId: "dep-one",
      originalToolName: "read/file",
    });
    expect(
      resolveSandboxMcpToolOrigin("tp_2_dep-two__write_file", servers),
    ).toEqual({
      deploymentId: "dep-two",
      originalToolName: "write_file",
    });
    expect(resolveSandboxMcpToolOrigin("bash", servers)).toBeNull();
  });

  it("preserves proxy isolation and safe historical state paths", () => {
    expect(sandboxRuntimeCanReachProxy("none")).toBe(false);
    expect(sandboxRuntimeCanReachProxy("isolated")).toBe(true);
    expect(sandboxRuntimeStateRoot("claude-code", "agent/a")).toBe(
      "/workspace/.toolplane/runtimes/claude-code/agents/agent_a",
    );
    expect(sandboxRuntimeStateRoot("dsh", "agent/a")).toBe(
      "/workspace/.toolplane/runtimes/dsh/agents/agent_a",
    );
    expect(sandboxRuntimeStateRoot("pi", "agent/a")).toBe(
      "/workspace/.toolplane/runtimes/pi/agents/agent_a",
    );
    expect(sandboxRuntimeStateRoot("pi", "..")).toBe(
      "/workspace/.toolplane/runtimes/pi/agents/agent",
    );
    expect(sandboxRuntimeSkillRoot("pi", "agent/a")).toBe(
      "/workspace/.toolplane/runtimes/pi/agents/agent_a/skills",
    );
    expect(sandboxRuntimeSkillRoot("claude-code", "agent/a")).toBe(
      `${sandboxRuntimeStateRoot("claude-code", "agent/a")}/skills`,
    );
  });

  it("projects complete skill directories with unique names and content-sensitive digests", () => {
    const bundles = buildSandboxSkillBundles([
      {
        skillId: null,
        slug: "Deploy Tool",
        name: "Deploy",
        content: "Always run the smoke check.",
        files: [
          { path: "references/checklist.md", content: "# Checklist" },
          {
            path: "scripts/deploy.sh",
            content: "ZWNobyBkZXBsb3k=",
            encoding: "base64",
          },
        ],
        skill: null,
      },
      {
        skillId: null,
        slug: "Deploy Tool",
        name: "Deploy again",
        content: "Second.",
        skill: null,
      },
    ] satisfies SkillForPrompt[]);
    expect(bundles.map((bundle) => bundle.directory)).toEqual([
      "deploy-tool",
      "deploy-tool-2",
    ]);
    expect(bundles[0]?.markdown).toContain("Always run the smoke check.");
    expect(bundles[0]?.files).toEqual([
      { path: "references/checklist.md", content: "# Checklist" },
      {
        path: "scripts/deploy.sh",
        content: "ZWNobyBkZXBsb3k=",
        encoding: "base64",
      },
    ]);
    expect(sandboxSkillBundleDigest(bundles)).toMatch(/^[a-f0-9]{64}$/);
    expect(sandboxSkillBundleDigest(bundles)).not.toBe(
      sandboxSkillBundleDigest([
        {
          ...assertDefined(bundles[0]),
          markdown: `${assertDefined(bundles[0]).markdown}\nChanged`,
        },
        assertDefined(bundles[1]),
      ]),
    );
  });

  it("applies configured ProviderModel contextWindow, maxInputTokens, and maxOutputTokens", () => {
    const baseProvider = {
      id: "prov-qwen",
      name: "Qwen",
      format: "openai",
      baseUrl: "https://model.example.invalid/v1",
      apiKey: "test-key",
    };

    const custom512k = {
      ...baseProvider,
      modelRecords: [
        {
          modelId: "qwen4",
          contextWindow: 512_000,
          maxInputTokens: null,
          maxOutputTokens: 32_768,
        },
        {
          modelId: "qwen-input-only",
          contextWindow: null,
          maxInputTokens: 256_000,
          maxOutputTokens: null,
        },
      ],
    };

    expect(createPiModel(custom512k, "qwen4")).toMatchObject({
      contextWindow: 512_000,
      maxTokens: 32_768,
    });
    expect(resolveModelContext(custom512k, "qwen4")).toEqual({
      maxTokens: 512_000,
      maxOutputTokens: 32_768,
      modelName: "qwen4",
      estimated: false,
    });

    expect(resolveModelContext(custom512k, "qwen-input-only")).toEqual({
      maxTokens: 256_000,
      maxOutputTokens: 16_384,
      modelName: "qwen-input-only",
      estimated: false,
    });

    expect(resolveModelContext(custom512k, "unconfigured")).toEqual({
      maxTokens: 128_000,
      maxOutputTokens: 16_384,
      modelName: "unconfigured",
      estimated: true,
    });

    const builtinOverride = {
      id: "prov-openai",
      name: "OpenAI",
      format: "pi:openai",
      baseUrl: "",
      apiKey: "test-key",
      modelRecords: [
        {
          modelId: "gpt-4o",
          contextWindow: 512_000,
          maxOutputTokens: 24_000,
        },
      ],
    };
    expect(resolveModelContext(builtinOverride, "gpt-4o")).toEqual({
      maxTokens: 512_000,
      maxOutputTokens: 24_000,
      modelName: "gpt-4o",
      estimated: false,
    });

    const configuredJson = JSON.parse(
      buildPiModelsConfig({
        provider: { id: "prov-qwen", name: "Qwen", format: "openai" },
        modelId: "qwen4",
        modelProxyBase: "http://127.0.0.1:3000/api/v1/agent-runtime/model/p1",
        input: ["text"],
        contextWindow: 512_000,
        maxOutputTokens: 32_768,
      }),
    );
    expect(configuredJson.providers.toolplane.models[0]).toMatchObject({
      id: "qwen4",
      contextWindow: 512_000,
      maxTokens: 32_768,
    });

    const defaultJson = JSON.parse(
      buildPiModelsConfig({
        provider: { id: "prov-qwen", name: "Qwen", format: "openai" },
        modelId: "qwen4",
        modelProxyBase: "http://127.0.0.1:3000/api/v1/agent-runtime/model/p1",
        input: ["text"],
      }),
    );
    expect(defaultJson.providers.toolplane.models[0]).toMatchObject({
      id: "qwen4",
      contextWindow: 128_000,
      maxTokens: 16_384,
    });
  });
});
