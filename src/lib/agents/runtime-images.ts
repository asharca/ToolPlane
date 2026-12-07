import "server-only";
import { spawn } from "node:child_process";
import { logSystemEvent } from "@/lib/observability/system";
import { dockerCliEnv } from "@/lib/process/supervisor/docker-env";
import {
  assertRuntimeOwner,
  runtimeAbortSignal,
  trackRuntimeOperation,
} from "@/lib/runtime/ownership-state";

const INSPECT_TIMEOUT_MS = 30_000;
const PULL_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_LIMIT = 64 * 1024;
const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._/@:+-]{0,254}$/;

const imageGlobal = globalThis as typeof globalThis & {
  __toolplaneRuntimeImagePulls?: Map<string, Promise<void>>;
};

const unavailable = (cause?: unknown) =>
  new Error("PI_RUNTIME_IMAGE_UNAVAILABLE", cause ? { cause } : undefined);

function docker(args: string[], timeoutMs: number) {
  assertRuntimeOwner(true);
  const owner = runtimeAbortSignal();
  const timeout = AbortSignal.timeout(timeoutMs);
  const child = spawn("docker", args, {
    env: dockerCliEnv(),
    stdio: ["ignore", "pipe", "pipe"],
    signal: owner ? AbortSignal.any([owner, timeout]) : timeout,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (bytes: Buffer) => {
    if (stdout.length < OUTPUT_LIMIT) stdout += bytes.toString("utf8");
  });
  child.stderr.on("data", (bytes: Buffer) => {
    if (stderr.length < OUTPUT_LIMIT) stderr += bytes.toString("utf8");
  });
  const { promise, resolve } = Promise.withResolvers<{
    code: number | null;
    stdout: string;
    stderr: string;
  }>();
  child.once("error", (error) =>
    resolve({ code: null, stdout, stderr: stderr || error.message }),
  );
  child.once("close", (code) => resolve({ code, stdout, stderr }));
  return promise;
}

/** The local image ID, or null when the daemon has no image for `ref`. */
async function inspect(ref: string): Promise<string | null> {
  const result = await docker(
    ["image", "inspect", "--format", "{{.Id}} {{.Os}} {{.Architecture}}", ref],
    INSPECT_TIMEOUT_MS,
  );
  assertRuntimeOwner(true);
  if (result.code !== 0) {
    if (/No such (image|object)/i.test(result.stderr)) return null;
    throw unavailable(new Error(result.stderr.trim().slice(0, 2048)));
  }
  const [id, os, architecture] = result.stdout.trim().split(" ");
  const arch =
    process.arch === "x64"
      ? "amd64"
      : process.arch === "arm64"
        ? "arm64"
        : undefined;
  if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw unavailable();
  if (os !== "linux" || architecture !== arch)
    throw new Error("PI_SDK_IMAGE_PLATFORM_MISMATCH");
  return id;
}

async function pull(ref: string) {
  const started = Date.now();
  const result = await docker(["pull", "--quiet", ref], PULL_TIMEOUT_MS);
  if (result.code !== 0) {
    const error = new Error(result.stderr.trim().slice(0, 2048));
    logSystemEvent("runtime.image.pull_failed", {
      domain: "runtime",
      level: "error",
      durationMs: Date.now() - started,
      errorCode: "PI_RUNTIME_IMAGE_UNAVAILABLE",
      error,
      attributes: { ref },
    });
    throw unavailable(error);
  }
  logSystemEvent("runtime.image.pulled", {
    domain: "runtime",
    durationMs: Date.now() - started,
    attributes: { ref },
  });
}

/**
 * Resolves a trusted runtime image to its immutable local ID, pulling it once
 * when the daemon lacks it (for example after `docker image prune -a`).
 * Callers must run the returned ID, never the tag.
 */
export function ensureRuntimeImage(ref: string): Promise<string> {
  return trackRuntimeOperation(async () => {
    if (!REFERENCE.test(ref)) throw unavailable();
    const present = await inspect(ref);
    if (present) return present;
    imageGlobal.__toolplaneRuntimeImagePulls ??= new Map();
    const pulls = imageGlobal.__toolplaneRuntimeImagePulls;
    let pending = pulls.get(ref);
    if (!pending) {
      const started = pull(ref).finally(() => {
        if (pulls.get(ref) === started) pulls.delete(ref);
      });
      pulls.set(ref, started);
      pending = started;
    }
    await pending;
    const pulled = await inspect(ref);
    if (!pulled) throw unavailable();
    return pulled;
  }, true);
}
