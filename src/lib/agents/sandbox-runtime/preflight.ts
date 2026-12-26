import "server-only";
import {
  assertRuntimeOwner,
  trackRuntimeOperation,
  runtimeAbortSignal,
} from "@/lib/runtime/ownership-state";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  agentOptionalBuiltinTool,
  normalizeOptionalBuiltinTools,
} from "../runtime-kind";
import type { SkillForPrompt } from "../resolve";
import { parsePiPackageReleaseManifest } from "@/lib/pi-packages/manifest";
import {
  type PluginTarget,
  pluginTarget,
  pluginHostResources,
} from "@/lib/plugins/compatibility";
import { HOST_ONLY_COMMAND_NAMES } from "../runtime-commands";
import { z } from "zod";
import { prepareLspRuntime } from "../lsp-runtime";
import { PI_RUNTIME_IMAGE } from "../pi-version";
import { ensureRuntimeImage } from "../runtime-images";
import { dockerEnv, runDockerOnce } from "./docker-exec";
import {
  type RunSandboxAgentTurnOptions,
  waitForSandboxRuntimeInstall,
  buildSandboxSkillBundles,
} from "../sandbox-runtime";

const PREFLIGHT_ROOT = "/tmp/toolplane-preflight";

export type PiSdkCapabilityInventory = {
  commands: string[];
  tools: string[];
  prompts: { name: string; path: string }[];
  skills: string[];
};

/** Module names come exclusively from the trusted registry, never a user path. */
export async function piOptionalBuiltinExtensionSources(
  names: readonly string[] | undefined,
) {
  const sources: { name: string; content: string }[] = [];
  for (const name of normalizeOptionalBuiltinTools(names)) {
    if (agentOptionalBuiltinTool(name)?.implementation !== "sandbox-extension")
      continue;
    if (!/^[a-z][a-z0-9_]*$/.test(name))
      throw new Error("OPTIONAL_BUILTIN_TOOLS_INVALID");
    sources.push({
      name,
      content: await readFile(
        `${process.cwd()}/scripts/pi-optional-tools/${name}.mjs`,
        "utf8",
      ),
    });
  }
  return sources;
}

const debugpyGlobal = globalThis as typeof globalThis & {
  __toolplaneDebugpyArtifact?: Promise<string>;
};

const DebugpyArtifactSchema = z
  .object({
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    data: z.string().max(12 * 1024 * 1024),
  })
  .strict();

function verifyDebugpyPayload(raw: string): string {
  const artifact = DebugpyArtifactSchema.parse(JSON.parse(raw));
  const bytes = Buffer.from(artifact.data, "base64");
  if (
    bytes.toString("base64") !== artifact.data ||
    createHash("sha256").update(bytes).digest("hex") !== artifact.sha256
  )
    throw new Error("DEBUG_DEPENDENCY_MISSING");
  return JSON.stringify(artifact);
}

async function readCachedDebugpyArtifact(
  cachePath: string,
): Promise<string | null> {
  const info = await lstat(/* turbopackIgnore: true */ cachePath).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    },
  );
  if (
    !info?.isFile() ||
    info.nlink !== 1 ||
    info.size > 16 * 1024 * 1024 ||
    (await realpath(/* turbopackIgnore: true */ cachePath)) !== cachePath
  )
    return null;
  const raw = await readFile(/* turbopackIgnore: true */ cachePath, "utf8");
  return verifyDebugpyPayload(raw);
}

/** Separate dependency artifact: never changes or replaces an installed SDK. */
export function prepareDebugpyArtifact(): Promise<string> {
  if (debugpyGlobal.__toolplaneDebugpyArtifact)
    return debugpyGlobal.__toolplaneDebugpyArtifact;
  const pending = trackRuntimeOperation(async () => {
    assertRuntimeOwner(true);
    const name = `toolplane-debugpy-export-${randomUUID()}`;
    const signal = runtimeAbortSignal();
    const command = (args: string[], stdin?: string) => {
      assertRuntimeOwner(true);
      const { promise, resolve, reject } = Promise.withResolvers<string>();
      const child = execFile(
        "docker",
        args,
        {
          env: dockerEnv(),
          signal,
          timeout: 60_000,
          maxBuffer: 16 * 1024 * 1024,
        },
        (error, stdout) =>
          error
            ? reject(new Error("DEBUG_DEPENDENCY_MISSING", { cause: error }))
            : resolve(stdout),
      );
      child.stdin?.end(stdin);
      return promise;
    };
    let created = false;
    try {
      // The daemon pulls a missing image; the export container itself stays offline.
      const imageId = await ensureRuntimeImage(PI_RUNTIME_IMAGE);
      const cacheRoot = join(
        await realpath(/* turbopackIgnore: true */ homedir()),
        ".cache",
        "toolplane",
        "debugpy",
        imageId.slice(7),
      );
      await mkdir(/* turbopackIgnore: true */ cacheRoot, {
        recursive: true,
        mode: 0o700,
      });
      const cachePath = join(cacheRoot, "artifact.json");
      if (
        (await realpath(/* turbopackIgnore: true */ cacheRoot)) === cacheRoot
      ) {
        const cached = await readCachedDebugpyArtifact(cachePath).catch(
          () => null,
        );
        if (cached) return cached;
      }
      const source = await readFile(
        `${process.cwd()}/scripts/pi-debugpy-export.mjs`,
        "utf8",
      );
      await command([
        "create",
        "--name",
        name,
        "-i",
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--memory",
        "256m",
        "--pids-limit",
        "32",
        "--entrypoint",
        "node",
        imageId,
        "--input-type=module",
        "-",
      ]);
      created = true;
      const raw = await command(
        ["start", "-ai", name],
        `${source}\nprocess.stdout.write(JSON.stringify(await exportDebugpy()));`,
      );
      const serialized = verifyDebugpyPayload(raw);
      const tempPath = `${cachePath}.${randomUUID()}.tmp`;
      try {
        await writeFile(/* turbopackIgnore: true */ tempPath, serialized, {
          flag: "wx",
          mode: 0o600,
        });
        await rename(
          /* turbopackIgnore: true */ tempPath,
          /* turbopackIgnore: true */ cachePath,
        );
      } catch {
        await rm(/* turbopackIgnore: true */ tempPath, { force: true }).catch(
          () => undefined,
        );
      }
      return serialized;
    } finally {
      if (created) await runDockerOnce(["rm", "-f", name]);
    }
  }).catch((error: unknown) => {
    if (debugpyGlobal.__toolplaneDebugpyArtifact === pending)
      debugpyGlobal.__toolplaneDebugpyArtifact = undefined;
    throw error;
  });
  debugpyGlobal.__toolplaneDebugpyArtifact = pending;
  return pending;
}

/**
 * Unpacks the trusted preflight scripts into the container's private tmpfs.
 * Sending them over stdin keeps the check independent of which filesystem the
 * Docker daemon can see, so a containerized app needs no shared host directory.
 */
const PREFLIGHT_BOOTSTRAP = `
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
const raw = readFileSync(0, "utf8");
const split = raw.indexOf("\\n");
const files = JSON.parse(raw.slice(0, split));
const root = "${PREFLIGHT_ROOT}";
mkdirSync(root, { mode: 0o755 });
for (const [name, data] of Object.entries(files)) {
  if (!/^[a-z0-9_-]+(?:\\.[a-z0-9_-]+)*$/.test(name)) throw new Error("PI_CAPABILITY_PREFLIGHT_FAILED");
  writeFileSync(root + "/" + name, Buffer.from(data, "base64"), { mode: 0o444, flag: "wx" });
}
chmodSync(root, 0o555);
const child = spawn(process.execPath, [root + "/pi-sdk-preflight.mjs"], {
  stdio: ["pipe", "inherit", "inherit"],
});
child.stdin.end(raw.slice(split + 1));
child.on("close", (code) => { process.exitCode = code ?? 1; });
`;

/** Executes native factories only inside the credential-free, offline capture image. */
export type PiSdkPreflightInput = {
  pluginTarget?: PluginTarget;
  piPackages?: RunSandboxAgentTurnOptions["piPackages"];
  skills?: readonly SkillForPrompt[];
  toolNames?: readonly string[];
  optionalBuiltinTools?: readonly string[];
  signal?: AbortSignal;
};

export async function inspectPiSdkCapabilities(
  input: PiSdkPreflightInput,
  signal?: AbortSignal,
): Promise<PiSdkCapabilityInventory> {
  const name = `toolplane-pi-preflight-${randomUUID()}`;
  if (input.optionalBuiltinTools?.includes("lsp")) await prepareLspRuntime();
  const command = (args: string[], stdin?: string) =>
    new Promise<string>((resolve, reject) => {
      const child = execFile(
        "docker",
        args,
        { env: dockerEnv(), timeout: 30_000, maxBuffer: 1024 * 1024, signal },
        (error, stdout) =>
          error
            ? reject(
                new Error("PI_CAPABILITY_PREFLIGHT_FAILED", { cause: error }),
              )
            : resolve(stdout),
      );
      child.stdin?.end(stdin);
    });
  let created = false;
  try {
    const imageId = await waitForSandboxRuntimeInstall(
      ensureRuntimeImage(PI_RUNTIME_IMAGE),
      signal,
    );
    const target =
      input.pluginTarget ??
      pluginTarget({
        runtimeKind: "pi-sdk",
        optionalBuiltinTools: input.optionalBuiltinTools,
      });
    const packages = (input.piPackages ?? []).map((item) => {
      const manifest = parsePiPackageReleaseManifest(
        item.manifest,
        item.checksum,
      );
      return {
        ...item,
        manifest,
        resources: pluginHostResources(manifest.package, target),
      };
    });
    const files: Record<string, string> = {};
    for (const source of [
      "pi-sdk-preflight.mjs",
      "pi-sdk-capabilities.mjs",
      "pi-sdk-package-files.mjs",
      "pi-sdk-native-resources.mjs",
    ])
      files[source] = (
        await readFile(`${process.cwd()}/scripts/${source}`)
      ).toString("base64");
    const optionalBuiltinExtensions = [];
    for (const { name, content } of await piOptionalBuiltinExtensionSources(
      input.optionalBuiltinTools,
    )) {
      files[`optional-${name}.mjs`] = Buffer.from(content).toString("base64");
      if (name === "debug") {
        const artifact = await waitForSandboxRuntimeInstall(
          prepareDebugpyArtifact(),
          signal,
        );
        files["debugpy.artifact.json"] =
          Buffer.from(artifact).toString("base64");
      }
      optionalBuiltinExtensions.push(`${PREFLIGHT_ROOT}/optional-${name}.mjs`);
    }
    await command([
      "create",
      "--name",
      name,
      "-i",
      "--network",
      "none",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--memory",
      "512m",
      "--cpus",
      "1",
      "--pids-limit",
      "64",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,mode=1777,size=256m",
      "--entrypoint",
      "/usr/bin/env",
      imageId,
      "-i",
      "PATH=/usr/local/bin:/usr/bin:/bin",
      "HOME=/tmp",
      "node",
      "--input-type=module",
      "-e",
      PREFLIGHT_BOOTSTRAP,
    ]);
    created = true;
    const output = await command(
      ["start", "-ai", name],
      `${JSON.stringify(files)}\n${JSON.stringify({
        packages,
        skills: buildSandboxSkillBundles(input.skills ?? []),
        toolNames: input.toolNames ?? [],
        hostCommands: HOST_ONLY_COMMAND_NAMES,
        optionalBuiltinExtensions,
      })}`,
    );
    const result: unknown = JSON.parse(output);
    const failure = z
      .object({
        error: z.enum(["PI_CAPABILITY_CONFLICT", "PI_EXTENSION_LOAD_FAILED"]),
        detail: z.string().max(2048).optional(),
      })
      .safeParse(result);
    if (failure.success)
      throw new Error(failure.data.error, {
        cause: failure.data.detail ? new Error(failure.data.detail) : undefined,
      });
    return z
      .object({
        commands: z.array(z.string()),
        tools: z.array(z.string()),
        skills: z.array(z.string()),
        prompts: z.array(z.object({ name: z.string(), path: z.string() })),
      })
      .parse(result);
  } finally {
    if (created) await runDockerOnce(["rm", "-f", name]);
  }
}
