import "server-only";
import {
  trackRuntimeOperation,
  runtimeAbortSignal,
  markRuntimeUncertain,
} from "@/lib/runtime/ownership-state";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { logSystemEvent } from "@/lib/observability/system";

import { DEFAULT_SANDBOX_IMAGE } from "./images";
import { PI_RUNTIME_IMAGE } from "@/lib/agents/pi-version";
import { ensureRuntimeImage } from "@/lib/agents/runtime-images";
import { AGENT_SANDBOX_SESSION_MCP_LABEL } from "@/lib/process/sandbox";
export { DEFAULT_SANDBOX_IMAGE } from "./images";

/** Only new templates use this override; captured revision digests never change. */
export function getDefaultSandboxImage(): string {
  const image = process.env.TOOLPLANE_DEFAULT_SANDBOX_IMAGE?.trim();
  if (!image) return DEFAULT_SANDBOX_IMAGE;
  if (!/^[A-Za-z0-9][A-Za-z0-9._/:-]*@sha256:[a-f0-9]{64}$/.test(image))
    throw new Error("SANDBOX_DEFAULT_IMAGE_INVALID");
  return image;
}

const VOLUME_COPY_TIMEOUT_MS = 15 * 60_000;
const MAX_DOCKER_ERROR_BYTES = 64 * 1024;
const VOLUME_HELPER_IMAGE =
  process.env.SANDBOX_VOLUME_HELPER_IMAGE?.trim() || "alpine:3.20";
const DOCKER_IMAGE_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._/@:+-]{0,254}$/;

export class DockerVolumeCopyCleanupError extends AggregateError {
  readonly helperName?: string;

  constructor(errors: unknown[], message: string, helperName?: string) {
    super(errors, message);
    this.name = "DockerVolumeCopyCleanupError";
    this.helperName = helperName;
  }
}

export function sandboxVolumeName(sandboxId: string): string {
  return `toolplane_sandbox_${sandboxId.replace(/[^a-zA-Z0-9_.-]/g, "_")}`;
}

export function sandboxContainerName(sandboxId: string): string {
  return `toolplane-sandbox-${sandboxId.replace(/[^a-zA-Z0-9_.-]/g, "_")}`;
}

export function sandboxSyncContainerName(sandboxId: string): string {
  return `${sandboxContainerName(sandboxId)}-sync`;
}

const DOCKER_RUNTIME_CACHE_TTL_MS = 5 * 60_000;
const SANDBOX_USER_CACHE_TTL_MS = 60_000;
const dockerRuntimeCache = new Map<string, number>();
const sandboxRuntimeUserCache = new Map<
  string,
  { user: string; expiresAt: number }
>();
const sandboxEnvironmentScriptPath = `${process.cwd()}/scripts/sandbox-environment.sh`;
let cachedSandboxEnvironmentScript:
  | { content: string; mtimeMs?: number }
  | undefined;

async function readSandboxEnvironmentScript(): Promise<string> {
  const mtimeMs =
    process.env.NODE_ENV === "development"
      ? (await stat(sandboxEnvironmentScriptPath)).mtimeMs
      : undefined;
  if (
    cachedSandboxEnvironmentScript &&
    cachedSandboxEnvironmentScript.mtimeMs === mtimeMs
  )
    return cachedSandboxEnvironmentScript.content;
  const content = await readFile(sandboxEnvironmentScriptPath, "utf8");
  cachedSandboxEnvironmentScript = { content, mtimeMs };
  return content;
}

/** The uid:gid the sandbox's processes run as, so session-volume MCPs match file ownership. */
export async function dockerSandboxRuntimeUser(
  sandboxId: string,
): Promise<string> {
  const now = Date.now();
  const cached = sandboxRuntimeUserCache.get(sandboxId);
  if (cached && cached.expiresAt > now) return cached.user;
  const user = (
    await runDocker([
      "exec",
      sandboxContainerName(sandboxId),
      "sh",
      "-c",
      'printf "%s:%s" "$(id -u)" "$(id -g)"',
    ])
  ).trim();
  if (!/^\d+:\d+$/.test(user)) throw new Error("MCP_SANDBOX_UNAVAILABLE");
  if (sandboxRuntimeUserCache.size >= 512) sandboxRuntimeUserCache.clear();
  sandboxRuntimeUserCache.set(sandboxId, {
    user,
    expiresAt: now + SANDBOX_USER_CACHE_TTL_MS,
  });
  return user;
}

/** Whether the Docker daemon has a runtime registered under this name. */
export async function dockerRuntimeRegistered(name: string): Promise<boolean> {
  const now = Date.now();
  const cachedUntil = dockerRuntimeCache.get(name);
  if (cachedUntil && cachedUntil > now) return true;
  const runtimes: unknown = JSON.parse(
    await runDocker(["info", "--format", "{{json .Runtimes}}"]),
  );
  const registered =
    typeof runtimes === "object" &&
    runtimes !== null &&
    Object.hasOwn(runtimes, name);
  if (registered)
    dockerRuntimeCache.set(name, now + DOCKER_RUNTIME_CACHE_TTL_MS);
  return registered;
}

export function sandboxSnapshotVolumeName(snapshotId: string): string {
  return `toolplane_snapshot_${snapshotId.replace(/[^a-zA-Z0-9_.-]/g, "_")}`;
}

function dockerEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    NODE_ENV: process.env.NODE_ENV ?? "production",
  };
  for (const key of [
    "PATH",
    "HOME",
    "DOCKER_HOST",
    "DOCKER_CERT_PATH",
    "DOCKER_TLS_VERIFY",
    "LANG",
    "LC_ALL",
  ]) {
    if (process.env[key]) out[key] = process.env[key];
  }
  return out;
}

function validVolumeName(volumeName: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(volumeName);
}

/**
 * Pull an image before a managed runtime switches to it. Unlike `docker run`,
 * this refreshes mutable tags such as `:latest` even when a local image with
 * the same tag already exists.
 */
export async function pullDockerImage(
  image: string,
  timeoutMs = VOLUME_COPY_TIMEOUT_MS,
): Promise<void> {
  if (!DOCKER_IMAGE_REFERENCE.test(image))
    throw new Error("Invalid Docker image reference.");
  await runDocker(["pull", image], timeoutMs);
}

/** Pull a reviewed tag, then freeze the exact registry content address. */
export async function resolveDockerImageDigest(
  image: string,
  timeoutMs = VOLUME_COPY_TIMEOUT_MS,
): Promise<string> {
  if (!DOCKER_IMAGE_REFERENCE.test(image))
    throw new Error("Invalid Docker image reference.");
  if (/@sha256:[a-f0-9]{64}$/i.test(image)) return image;
  try {
    await pullDockerImage(image, timeoutMs);
  } catch (cause) {
    logSystemEvent("runtime.image.pull_failed", {
      domain: "runtime",
      errorCode: "PI_RUNTIME_IMAGE_UNAVAILABLE",
      error: cause,
      attributes: { ref: image },
    });
    throw new Error("PI_RUNTIME_IMAGE_UNAVAILABLE", { cause });
  }
  const raw = await runDocker(
    ["image", "inspect", "--format", "{{json .RepoDigests}}", image],
    timeoutMs,
  );
  let digests: unknown;
  try {
    digests = JSON.parse(raw.trim());
  } catch {
    throw new Error("Docker did not return a valid image digest.");
  }
  if (!Array.isArray(digests))
    throw new Error("Docker image has no immutable registry digest.");
  const valid = digests.filter(
    (value): value is string =>
      typeof value === "string" && /@sha256:[a-f0-9]{64}$/i.test(value),
  );
  const lastSlash = image.lastIndexOf("/");
  const lastColon = image.lastIndexOf(":");
  const withoutTag = lastColon > lastSlash ? image.slice(0, lastColon) : image;
  const selected =
    valid.find((value) => value.startsWith(`${withoutTag}@`)) ?? valid[0];
  if (!selected || !DOCKER_IMAGE_REFERENCE.test(selected)) {
    throw new Error("Docker image has no immutable registry digest.");
  }
  return selected;
}

function runDocker(
  args: string[],
  timeoutMs = 30_000,
  maxOutputBytes = MAX_DOCKER_ERROR_BYTES,
  stdin?: Uint8Array,
): Promise<string> {
  const cleanup =
    ["stop", "rm", "inspect", "ps"].includes(args[0]) ||
    (args[0] === "volume" && ["rm", "inspect"].includes(args[1]));
  return trackRuntimeOperation(
    () => runDockerOwned(args, timeoutMs, maxOutputBytes, stdin),
    cleanup,
  );
}
function runDockerOwned(
  args: string[],
  timeoutMs = 30_000,
  maxOutputBytes = MAX_DOCKER_ERROR_BYTES,
  stdin?: Uint8Array,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, {
      env: dockerEnv(),
      ...(runtimeAbortSignal() ? { signal: runtimeAbortSignal() } : {}),
      stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(stdout);
    };
    if (stdin) {
      child.stdin?.on("error", (error) => finish(error));
      child.stdin?.end(stdin);
    }
    const timer = setTimeout(() => {
      markRuntimeUncertain("DOCKER_COMMAND_TIMEOUT");
      child.kill("SIGKILL");
      finish(new Error(`Docker command timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < maxOutputBytes) {
        stdout += chunk.toString().slice(0, maxOutputBytes - stdout.length);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_DOCKER_ERROR_BYTES) {
        stderr += chunk
          .toString()
          .slice(0, MAX_DOCKER_ERROR_BYTES - stderr.length);
      }
    });
    child.once("error", (error) => finish(error));
    child.once("close", (code, signal) => {
      if (code === 0) finish();
      else
        finish(
          new Error(
            stderr.trim() ||
              `Docker command failed (${signal ?? code ?? "unknown"}).`,
          ),
        );
    });
  });
}

async function dockerBestEffort(args: string[]): Promise<void> {
  await runDocker(args).catch((error) => {
    // Concurrent cleanup may already have removed the container or volume.
    if (
      error instanceof Error &&
      /no such (object|container|volume)|already removed/i.test(error.message)
    )
      return;
    logSystemEvent("runtime.docker.best_effort_failed", {
      domain: "runtime",
      level: "warn",
      error,
      errorCode: "DOCKER_CLEANUP_FAILED",
    });
  });
}

async function runDockerIdempotent(
  args: string[],
  missingPattern: RegExp,
  timeoutMs?: number,
): Promise<void> {
  try {
    await runDocker(args, timeoutMs);
  } catch (error) {
    if (error instanceof Error && missingPattern.test(error.message)) return;
    throw error;
  }
}

export function dockerVolumeCopyArgs(
  sourceVolume: string,
  destinationVolume: string,
  replace = false,
  helperName?: string,
): string[] {
  if (!validVolumeName(sourceVolume) || !validVolumeName(destinationVolume)) {
    throw new Error("Invalid Docker volume name.");
  }
  if (sourceVolume === destinationVolume) {
    throw new Error("Source and destination Docker volumes must be different.");
  }
  if (helperName && !validVolumeName(helperName)) {
    throw new Error("Invalid Docker helper container name.");
  }

  const prepareDestination = replace
    ? "rm -rf /to/* /to/.[!.]* /to/..?*"
    : 'test -z "$(find /to -mindepth 1 -print -quit)"';
  return [
    "run",
    "--rm",
    ...(helperName
      ? ["--name", helperName, "--label", "toolplane.volume-copy=true"]
      : []),
    "--read-only",
    "--network",
    "none",
    "--memory",
    "512m",
    "--cpus",
    "1",
    "--pids-limit",
    "128",
    "--cap-drop",
    "ALL",
    "--cap-add",
    "CHOWN",
    "--cap-add",
    "DAC_OVERRIDE",
    "--cap-add",
    "FOWNER",
    "--security-opt",
    "no-new-privileges",
    "--mount",
    `type=volume,src=${sourceVolume},dst=/from,readonly`,
    "--mount",
    `type=volume,src=${destinationVolume},dst=/to`,
    VOLUME_HELPER_IMAGE,
    "sh",
    "-c",
    `set -euo pipefail; ${prepareDestination}; tar -C /from -cf - . | tar -C /to -xpf -`,
  ];
}
export async function assertDockerVolumeExists(
  volumeName: string,
): Promise<void> {
  if (!validVolumeName(volumeName))
    throw new Error("Invalid Docker volume name.");
  await runDocker(["volume", "inspect", volumeName]);
}

export async function createDockerVolume(volumeName: string): Promise<void> {
  if (!validVolumeName(volumeName))
    throw new Error("Invalid Docker volume name.");
  await runDocker(["volume", "create", volumeName]);
}

/** Canonical archive digest includes paths, file bytes, modes and link targets. */
export async function digestDockerVolume(volumeName: string): Promise<string> {
  await assertDockerVolumeExists(volumeName);
  const digest = await runDocker(
    [
      "run",
      "--rm",
      "--read-only",
      "--network",
      "none",
      "--memory",
      "512m",
      "--cpus",
      "1",
      "--pids-limit",
      "128",
      "--cap-drop",
      "ALL",
      "--cap-add",
      "DAC_READ_SEARCH",
      "--security-opt",
      "no-new-privileges",
      "--mount",
      `type=volume,src=${volumeName},dst=/from,readonly`,
      "debian:bookworm-slim",
      "bash",
      "-c",
      "set -euo pipefail; tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C /from -cf - . | sha256sum",
    ],
    VOLUME_COPY_TIMEOUT_MS,
  );
  const value = digest.trim().split(/\s+/)[0];
  if (!/^[a-f0-9]{64}$/.test(value))
    throw new Error("Invalid snapshot digest.");
  return value;
}

export async function readHistoricalSandboxVolume(
  volumeName: string,
  input: {
    operation: "list_dir" | "read_file" | "download_file";
    path: string;
    root?: "workspace";
    /** Session subtree, or "" for a flat session; private runtime state stays hidden. */
    sessionDirectory?: string;
  },
): Promise<unknown> {
  if (input.sessionDirectory && !SESSION_DIRECTORY.test(input.sessionDirectory))
    throw new Error("Invalid session workspace directory.");
  await assertDockerVolumeExists(volumeName);
  const script = `
const fs = require('node:fs/promises');
const path = require('node:path');
(async () => {
  const input = JSON.parse(process.argv[1]);
  const session = input.sessionDirectory !== undefined;
  const root = path.join('/history', session ? input.sessionDirectory : (input.root ? 'workspace' : ''));
  if (await fs.realpath(root) !== root) throw Error('Invalid root');
  const target = await fs.realpath(path.resolve(root, input.path || '.'));
  if (target !== root && !target.startsWith(root + '/')) throw Error('Invalid path');
  const privatePath = name => name.startsWith('.toolplane');
  if (session && path.relative(root, target).split(path.sep).some(privatePath)) throw Error('Invalid path');
  const stat = await fs.stat(target);
  let result;
  if (input.operation === 'list_dir') {
    if (!stat.isDirectory()) throw Error('Not a directory');
    const names = (await fs.readdir(target)).filter(name => !session || !privatePath(name));
    const entries = await Promise.all(names.sort().map(async name => {
      const info = await fs.lstat(path.join(target, name));
      return { name, type: info.isDirectory() ? 'dir' : 'file', size: info.size };
    }));
    result = { path: input.path || '.', entries, stderr: '' };
  } else {
    if (!stat.isFile()) throw Error('Not a file');
    if (input.operation === 'download_file') {
      if (stat.size > 5000000) throw Error('File exceeds the 5000000 byte download limit.');
      const data = await fs.readFile(target);
      if (data.length > 5000000) throw Error('File exceeds the 5000000 byte download limit.');
      result = { path: input.path, filename: path.basename(target), encoding: 'base64', content: data.toString('base64'), size: data.length, stderr: '' };
    } else {
      const file = await fs.open(target, 'r');
      try {
        const buffer = Buffer.alloc(128001);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        result = { path: input.path, content: buffer.subarray(0, Math.min(bytesRead, 128000)).toString('utf8') + (bytesRead > 128000 ? '\\n[output truncated]' : ''), stderr: '' };
      } finally { await file.close(); }
    }
  }
  process.stdout.write(JSON.stringify(result));
})().catch(error => { process.stderr.write(error.message); process.exitCode = 1; });
`;
  const output = await runDocker(
    [
      "run",
      "--rm",
      "--read-only",
      "--network",
      "none",
      "--memory",
      "512m",
      "--cpus",
      "1",
      "--pids-limit",
      "128",
      "--cap-drop",
      "ALL",
      "--cap-add",
      "DAC_READ_SEARCH",
      "--security-opt",
      "no-new-privileges",
      "--mount",
      `type=volume,src=${volumeName},dst=/history,readonly`,
      "node:24-bookworm-slim",
      "node",
      "-e",
      script,
      JSON.stringify(input),
    ],
    30_000,
    7_000_000,
  );
  return JSON.parse(output);
}

export async function setDockerSandboxPaused(
  sandboxId: string,
  paused: boolean,
): Promise<void> {
  const container = sandboxContainerName(sandboxId);
  let state: { Running: boolean; Paused: boolean };
  try {
    state = JSON.parse(
      await runDocker(["inspect", "--format", "{{json .State}}", container]),
    );
  } catch (error) {
    if (
      error instanceof Error &&
      /no such (object|container)/i.test(error.message)
    )
      return;
    throw error;
  }
  if (state.Running && state.Paused !== paused)
    await runDocker([paused ? "pause" : "unpause", container]);
}

export async function copyDockerVolume(
  sourceVolume: string,
  destinationVolume: string,
  options: { replace?: boolean } = {},
): Promise<void> {
  if (!validVolumeName(destinationVolume))
    throw new Error("Invalid Docker volume name.");
  if (!validVolumeName(sourceVolume))
    throw new Error("Invalid Docker volume name.");
  await runDocker(["volume", "inspect", sourceVolume]);
  await runDocker(["volume", "create", destinationVolume]);
  const helperName = `toolplane-volume-copy-${randomUUID()}`;
  let copyError: unknown;
  try {
    await runDocker(
      dockerVolumeCopyArgs(
        sourceVolume,
        destinationVolume,
        options.replace,
        helperName,
      ),
      VOLUME_COPY_TIMEOUT_MS,
    );
  } catch (error) {
    copyError = error;
  }

  try {
    await removeDockerVolumeCopyHelper(helperName);
  } catch (cleanupError) {
    if (copyError) {
      throw new DockerVolumeCopyCleanupError(
        [copyError, cleanupError],
        "Docker volume copy failed and its helper container could not be removed.",
        helperName,
      );
    }
    throw new DockerVolumeCopyCleanupError(
      [cleanupError],
      "Docker volume copy helper container could not be removed.",
      helperName,
    );
  }
  if (copyError) throw copyError;
}

const SESSION_DIRECTORY =
  /^conversations\/(?:conversation|context)-[a-f0-9]{64}$/;
type SessionWorkspaceSource = {
  volumeName: string;
  checksum?: string;
  sourceSandboxId?: string;
  directory?: string;
};

/**
 * Publish a complete session workspace once; retries never merge into live
 * files. An empty directory publishes a flat session at the volume root.
 */
export async function initializeDockerSessionWorkspace(
  destinationVolume: string,
  directory: string,
  source?: SessionWorkspaceSource,
): Promise<void> {
  const flat = directory === "";
  if (!flat && !SESSION_DIRECTORY.test(directory))
    throw new Error("Invalid session workspace directory.");
  await assertDockerVolumeExists(destinationVolume);
  if (source) {
    await assertDockerVolumeExists(source.volumeName);
    if (
      (source.directory
        ? flat || !SESSION_DIRECTORY.test(source.directory)
        : !/^[a-f0-9]{64}$/.test(source.checksum ?? "")) ||
      (flat && source.sourceSandboxId) ||
      source.volumeName === destinationVolume
    )
      throw new Error("Invalid session workspace source.");
  }
  const marker = JSON.stringify({
    schemaVersion: 1,
    sourceVolume: source?.volumeName ?? null,
    sourceDirectory: source?.directory ?? null,
    checksum: source?.checksum ?? null,
    sourceSandboxId: source?.sourceSandboxId ?? null,
    legacyWorkspaceRoot: source?.sourceSandboxId ? "/workspace" : null,
  });
  const helperName = `toolplane-volume-copy-${randomUUID()}`;
  // The volume is unbound until the marker exists, so a failed flat attempt is discarded.
  const flatScript = `set -euo pipefail
marker="$2"
checksum="$3"
if test -e /to/.toolplane-session-init.json || test -L /to/.toolplane-session-init.json; then
  test ! -L /to/.toolplane-session-init.json
  test "$(cat /to/.toolplane-session-init.json)" = "$marker"
  exit 0
fi
find /to -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
chmod 0777 /to
if test -n "$checksum"; then
  stage="$(mktemp -d /to/.toolplane-stage-XXXXXXXX)"
  trap 'rm -rf -- "$stage"' EXIT
  digest() { tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$1" -cf - . | sha256sum | cut -d ' ' -f 1; }
  tar -C /from -cf - . | tar -C "$stage" -xpf -
  test "$(digest "$stage")" = "$checksum"
  # Template runtime state, logins and markers never enter a new session.
  rm -rf -- "$stage/.toolplane" "$stage/.toolplane-session-init.json" "$stage/.toolplane-shared-migration.json"
  find "$stage" -mindepth 1 -maxdepth 1 -exec mv -t /to -- {} +
fi
printf '%s' "$marker" > /to/.toolplane-session-init.json
`;
  const script = flat
    ? flatScript
    : `set -euo pipefail
root="/to/$1"
marker="$2"
checksum="$3"
test ! -L /to/conversations
mkdir -p /to/conversations
if test -e "$root" || test -L "$root"; then
  test ! -L "$root"
  test ! -L "$root/.toolplane-session-init.json"
  test "$(cat "$root/.toolplane-session-init.json")" = "$marker"
  exit 0
fi
stage="$(mktemp -d /to/conversations/.migration-XXXXXXXX)"
trap 'rm -rf -- "$stage"' EXIT
chmod 0777 "$stage"
if test -n "$4"; then
  # The daemon mounts only this session's archive subtree at /from.
  tar -C /from --exclude='./.toolplane-session-init.json' --exclude='./.toolplane/agent-home' --exclude='./.toolplane/environment' -cf - . | tar -C "$stage" -xpf -
  if test -L "$stage/shared" && test "$(readlink -- "$stage/shared")" = /workspace/shared; then rm -- "$stage/shared"; fi
elif test -n "$checksum"; then
  digest() { tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$1" -cf - . | sha256sum | cut -d ' ' -f 1; }
  test "$(digest /from)" = "$checksum"
  tar -C /from -cf - . | tar -C "$stage" -xpf -
  test "$(digest "$stage")" = "$checksum"
  find "$stage" -type l -print0 | while IFS= read -r -d '' link; do
  IFS= read -r -d '' target < <(readlink -z -- "$link")
  case "$target" in
    /workspace) target="/workspace/$1" ;;
    /workspace/*) target="/workspace/$1/\${target#/workspace/}" ;;
    *) continue ;;
  esac
  ln -sfnT -- "$target" "$link"
  done
  if test -n "$5"; then
    test ! -e "$stage/.toolplane-shared-migration.json" && test ! -L "$stage/.toolplane-shared-migration.json"
    printf '%s' "$marker" > "$stage/.toolplane-shared-migration.json"
  fi
fi
test ! -e "$stage/.toolplane-session-init.json" && test ! -L "$stage/.toolplane-session-init.json"
printf '%s' "$marker" > "$stage/.toolplane-session-init.json"
mv -T -- "$stage" "$root"
`;
  let copyError: unknown;
  try {
    await runDocker(
      [
        "run",
        "--rm",
        "--name",
        helperName,
        "--label",
        "toolplane.volume-copy=true",
        "--read-only",
        "--network",
        "none",
        "--memory",
        "512m",
        "--cpus",
        "1",
        "--pids-limit",
        "128",
        "--cap-drop",
        "ALL",
        "--cap-add",
        "CHOWN",
        "--cap-add",
        "DAC_OVERRIDE",
        "--cap-add",
        "FOWNER",
        "--security-opt",
        "no-new-privileges",
        ...(source
          ? [
              "--mount",
              `type=volume,src=${source.volumeName},dst=/from,readonly${source.directory ? `,volume-subpath=${source.directory}` : ""}`,
            ]
          : []),
        "--mount",
        `type=volume,src=${destinationVolume},dst=/to`,
        "debian:bookworm-slim",
        "bash",
        "-c",
        script,
        "toolplane-session-migration",
        directory,
        marker,
        source?.checksum ?? "",
        source?.directory ?? "",
        source?.sourceSandboxId ?? "",
      ],
      VOLUME_COPY_TIMEOUT_MS,
    );
  } catch (error) {
    copyError = error;
  }
  try {
    await removeDockerVolumeCopyHelper(helperName);
  } catch (cleanupError) {
    throw new DockerVolumeCopyCleanupError(
      copyError ? [copyError, cleanupError] : [cleanupError],
      "Session workspace migration helper could not be removed.",
      helperName,
    );
  }
  if (copyError) throw copyError;
}

/** Fork sources mount here; a flat target already owns /workspace. */
export const FORK_SOURCE_MOUNT = "/toolplane-fork-source";

/** Run trusted SDK maintenance with only the selected session subdirectories mounted. */
export async function runOfflinePiSession(input: {
  source: {
    sandboxId: string;
    workspaceRoot: string;
    mountAt?: typeof FORK_SOURCE_MOUNT;
  };
  target?: { sandboxId: string; workspaceRoot: string };
  script: string;
}) {
  const mounts: string[] = [];
  for (const [session, writable] of [
    [input.source, false],
    [input.target, true],
  ] as const) {
    if (!session) continue;
    const directory = session.workspaceRoot.slice("/workspace/".length);
    if (
      session.workspaceRoot !== "/workspace" &&
      (!session.workspaceRoot.startsWith("/workspace/") ||
        !SESSION_DIRECTORY.test(directory))
    )
      throw new Error("Invalid session workspace directory.");
    const volume = sandboxVolumeName(session.sandboxId);
    await assertDockerVolumeExists(volume);
    mounts.push(
      "--mount",
      [
        "type=volume",
        `src=${volume}`,
        `dst=${"mountAt" in session && session.mountAt ? session.mountAt : session.workspaceRoot}`,
        ...(directory ? [`volume-subpath=${directory}`] : []),
        ...(writable ? [] : ["readonly"]),
      ].join(","),
    );
  }
  const image = await ensureRuntimeImage(PI_RUNTIME_IMAGE);
  return runDocker(
    [
      "run",
      "--rm",
      "-i",
      "--runtime",
      "runsc",
      "--read-only",
      "--network",
      "none",
      "--user",
      "0:0",
      "--cap-drop",
      "ALL",
      "--cap-add",
      "DAC_OVERRIDE",
      "--security-opt",
      "no-new-privileges",
      "--memory",
      "512m",
      "--pids-limit",
      "4096",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,size=128m",
      ...mounts,
      "--entrypoint",
      "node",
      image,
      "--input-type=module",
      "-",
    ],
    VOLUME_COPY_TIMEOUT_MS,
    12 * 1024 * 1024,
    Buffer.from(input.script),
  );
}

/** Only Pi's persisted session trees and pointers survive workspace expiry. */
async function piCheckpointCommand(
  volumeName: string,
  stateRoot: string,
  archive?: Uint8Array,
) {
  await assertDockerVolumeExists(volumeName);
  if (
    !/^\/workspace(?:\/conversations\/(?:conversation|context)-[a-f0-9]{64})?\/\.toolplane\/runtimes\/pi-sdk\/agents\/[A-Za-z0-9_.-]+$/.test(
      stateRoot,
    ) ||
    stateRoot.endsWith("/..")
  )
    throw new Error("Invalid Pi session state root.");
  const directory = `${stateRoot}/sessions`;
  const script = archive
    ? `set -euo pipefail
       test "$(realpath -m -- "$1")" = "$1"
       mkdir -p -- "$(dirname "$1")"
       stage="$(mktemp -d "$(dirname "$1")/.restore-XXXXXXXX")"
       trap 'rm -rf -- "$stage"' EXIT
       tar -C "$stage" -xzf -
       rm -rf -- "$1"
       mv -T -- "$stage" "$1"
       parent="$(dirname "$1")"
       while test "$parent" != "${stateRoot.split("/.toolplane/")[0]}"; do
         chown --reference="$1" -- "$parent"
         parent="$(dirname "$parent")"
       done`
    : `set -euo pipefail
       test "$(realpath -m -- "$1")" = "$1"
       if test -d "$1"; then
         cd -- "$1"
         test -z "$(find . ! -type d ! -type f -print -quit)" || exit 1
         tar -czf - .
       else
         tar -czf - -T /dev/null
       fi | base64 -w0
       printf ':end'`;
  return runDocker(
    [
      "run",
      "--rm",
      ...(archive ? ["-i"] : []),
      "--runtime",
      "runsc",
      "--read-only",
      "--network",
      "none",
      "--cap-drop",
      "ALL",
      "--cap-add",
      "DAC_OVERRIDE",
      ...(archive ? ["--cap-add", "CHOWN", "--cap-add", "FOWNER"] : []),
      "--memory",
      "256m",
      "--pids-limit",
      "4096",
      "--security-opt",
      "no-new-privileges",
      "--mount",
      `type=volume,src=${volumeName},dst=/workspace${archive ? "" : ",readonly"}`,
      "debian:bookworm-slim",
      "bash",
      "-c",
      script,
      "toolplane-pi-checkpoint",
      directory,
    ],
    VOLUME_COPY_TIMEOUT_MS,
    96 * 1024 * 1024,
    archive,
  );
}

export async function capturePiSessionState(
  volumeName: string,
  stateRoot: string,
) {
  const encoded = await piCheckpointCommand(volumeName, stateRoot);
  if (!encoded.endsWith(":end"))
    throw new Error("Pi session checkpoint exceeds storage limit.");
  return Buffer.from(encoded.slice(0, -4), "base64");
}

export async function restorePiSessionState(
  volumeName: string,
  stateRoot: string,
  archive: Uint8Array,
) {
  await piCheckpointCommand(volumeName, stateRoot, archive);
}

export async function removeDockerVolumeCopyHelper(
  helperName: string,
): Promise<void> {
  if (!validVolumeName(helperName))
    throw new Error("Invalid Docker helper container name.");
  await runDockerIdempotent(["rm", "-f", helperName], /no such container/i);
}

async function removeStaleDockerHelpers(
  label: string,
  createdBefore: Date,
  timeoutMs?: number,
): Promise<number> {
  const output = await runDocker(["ps", "-aq", "--filter", label], timeoutMs);
  const containerIds = output.split(/\s+/).filter(Boolean);
  let removed = 0;
  for (const containerId of containerIds) {
    let created: string;
    try {
      created = (
        await runDocker(
          ["inspect", "--format", "{{.Created}}", containerId],
          timeoutMs,
        )
      ).trim();
    } catch (error) {
      if (
        error instanceof Error &&
        /no such (object|container)/i.test(error.message)
      )
        continue;
      throw error;
    }
    const createdAt = Date.parse(created);
    if (!Number.isFinite(createdAt)) {
      throw new Error(
        `Docker returned an invalid creation time for copy helper ${containerId}.`,
      );
    }
    if (createdAt >= createdBefore.getTime()) continue;
    await runDockerIdempotent(
      ["rm", "-f", containerId],
      /no such container/i,
      timeoutMs,
    );
    removed += 1;
  }
  return removed;
}

export async function removeStaleDockerVolumeCopyHelpers(
  createdBefore = new Date(),
): Promise<number> {
  return removeStaleDockerHelpers(
    "label=toolplane.volume-copy=true",
    createdBefore,
  );
}

export async function removeDockerVolume(volumeName: string): Promise<void> {
  if (!validVolumeName(volumeName)) return;
  await dockerBestEffort(["volume", "rm", "-f", volumeName]);
}

export async function removeDockerVolumeStrict(
  volumeName: string,
  timeoutMs?: number,
): Promise<void> {
  if (!validVolumeName(volumeName))
    throw new Error("Invalid Docker volume name.");
  await runDockerIdempotent(
    ["volume", "rm", "-f", volumeName],
    /no such volume/i,
    timeoutMs,
  );
}

/** Sandbox IDs of every container this instance created, running or stopped. */
export async function listInstanceSandboxContainers(
  instanceId: string,
): Promise<Array<{ sandboxId: string; running: boolean }>> {
  const output = await runDocker([
    "ps",
    "-a",
    "--filter",
    `label=toolplane.instance=${instanceId}`,
    "--format",
    `{{.Label "toolplane.sandbox"}}\t{{.State}}`,
  ]);
  return output.split(/\r?\n/).flatMap((line) => {
    const [sandboxId, state] = line.trim().split("\t");
    return sandboxId ? [{ sandboxId, running: state === "running" }] : [];
  });
}

const SESSION_MCP_CONTAINER_PATTERN =
  /^toolplane-mcp-(session-mcp-[a-f0-9]{64})$/;

export type DockerSandboxSessionMcpContainer = {
  id: string;
  name: string;
  processId?: string;
};

async function removeDockerContainerStrict(
  container: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      markRuntimeUncertain("DOCKER_CLEANUP_TIMEOUT");
      throw new Error(
        `Docker container cleanup timed out after ${timeoutMs}ms.`,
      );
    }
    try {
      await runDocker(["rm", "-f", container], remaining);
      return;
    } catch (error) {
      if (
        error instanceof Error &&
        /no such (object|container)/i.test(error.message)
      ) {
        return;
      }
      if (
        error instanceof Error &&
        /removal of container .+ is already in progress/i.test(error.message)
      ) {
        await new Promise((resolve) =>
          setTimeout(
            resolve,
            Math.min(100, Math.max(0, deadline - Date.now())),
          ),
        );
        continue;
      }
      throw error;
    }
  }
}

export async function listDockerSandboxSessionMcpContainers(
  sandboxId: string,
  volumeName?: string | null,
  timeoutMs?: number,
): Promise<DockerSandboxSessionMcpContainer[]> {
  const volume = volumeName || sandboxVolumeName(sandboxId);
  if (!validVolumeName(volume)) throw new Error("Invalid Docker volume name.");
  const output = await runDocker(
    [
      "ps",
      "-a",
      "--filter",
      `volume=${volume}`,
      "--format",
      `{{.ID}}\t{{.Names}}\t{{.Label "${AGENT_SANDBOX_SESSION_MCP_LABEL}"}}`,
    ],
    timeoutMs,
  );
  const containers: DockerSandboxSessionMcpContainer[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [rawId = "", rawName = "", rawLabel = ""] = line.split("\t");
    const id = rawId.trim();
    const name = rawName.trim().replace(/^\/+/, "");
    const label = rawLabel.trim();
    const matched = SESSION_MCP_CONTAINER_PATTERN.exec(name);
    if (label !== sandboxId && !matched) continue;
    if (!id && !name) continue;
    containers.push({
      id,
      name,
      ...(matched ? { processId: matched[1] } : {}),
    });
  }
  return containers;
}

export async function removeDockerSandboxSessionMcpContainers(
  sandboxId: string,
  volumeName?: string | null,
  timeoutMs?: number,
): Promise<void> {
  const containers = await listDockerSandboxSessionMcpContainers(
    sandboxId,
    volumeName,
    timeoutMs,
  );
  for (const container of containers) {
    await removeDockerContainerStrict(
      container.name || container.id,
      timeoutMs,
    );
  }
}

export async function removeDockerSandboxRuntime(
  sandboxId: string,
  volumeName?: string | null,
): Promise<void> {
  const volume = volumeName || sandboxVolumeName(sandboxId);
  await dockerBestEffort(["rm", "-f", sandboxSyncContainerName(sandboxId)]);
  await dockerBestEffort(["rm", "-f", sandboxContainerName(sandboxId)]);
  await removeDockerSandboxSessionMcpContainers(sandboxId, volume).catch(
    (error) => {
      logSystemEvent("runtime.docker.best_effort_failed", {
        domain: "runtime",
        level: "warn",
        error,
        errorCode: "DOCKER_CLEANUP_FAILED",
        attributes: { sandboxId },
      });
    },
  );
  await removeDockerVolume(volume);
}

/**
 * Record packages installed into the container rootfs in the sandbox volume
 * (scripts/sandbox-environment.sh). With `replay`, a recreated container gets
 * the recorded packages reinstalled in the background.
 */
export async function syncDockerSandboxEnvironment(
  sandboxId: string,
  options: { replay: boolean },
): Promise<void> {
  const container = sandboxContainerName(sandboxId);
  const script = await readSandboxEnvironmentScript();
  const environment = ["sh", "-c", script, "toolplane-env"];
  const output = await runDocker(
    ["exec", container, ...environment, "sync"],
    120_000,
  );
  if (options.replay && output.split("\n").includes("replay"))
    await runDocker(["exec", "-d", container, ...environment, "replay"]);
}

export async function removeDockerSandboxContainer(
  sandboxId: string,
): Promise<void> {
  sandboxRuntimeUserCache.delete(sandboxId);
  // The volume outlives the container; keep its package list current.
  await syncDockerSandboxEnvironment(sandboxId, { replay: false }).catch(
    (error) => {
      // Removed/stopped containers cannot sync their environment and need no recovery.
      if (
        error instanceof Error &&
        /no such (object|container)|container .* is not running/i.test(
          error.message,
        )
      )
        return;
      logSystemEvent("runtime.sandbox.environment_sync_failed", {
        domain: "runtime",
        level: "warn",
        error,
        errorCode: "SANDBOX_ENVIRONMENT_SYNC_FAILED",
        attributes: { sandboxId },
      });
    },
  );
  await dockerBestEffort(["rm", "-f", sandboxContainerName(sandboxId)]);
}

export async function removeDockerSandboxRuntimeStrict(
  sandboxId: string,
  volumeName?: string | null,
  options: { timeoutMs?: number } = {},
): Promise<void> {
  sandboxRuntimeUserCache.delete(sandboxId);
  const volume = volumeName || sandboxVolumeName(sandboxId);
  await runDockerIdempotent(
    ["rm", "-f", sandboxSyncContainerName(sandboxId)],
    /no such container/i,
    options.timeoutMs,
  );
  await runDockerIdempotent(
    ["rm", "-f", sandboxContainerName(sandboxId)],
    /no such container/i,
    options.timeoutMs,
  );
  await removeDockerSandboxSessionMcpContainers(
    sandboxId,
    volume,
    options.timeoutMs,
  );
  await removeDockerVolumeStrict(volume, options.timeoutMs);
}

export async function stopDockerSandboxContainer(
  sandboxId: string,
): Promise<void> {
  sandboxRuntimeUserCache.delete(sandboxId);
  await runDockerIdempotent(
    ["stop", "--time", "10", sandboxContainerName(sandboxId)],
    /no such container/i,
  );
}
