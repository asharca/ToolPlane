import "server-only";
import type { ChildProcess } from "node:child_process";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  assertRuntimeOwner,
  runtimeAbortSignal,
  trackRuntimeOperation,
} from "@/lib/runtime/ownership-state";

export const LSP_TOOLS_IMAGE =
  process.env.TOOLPLANE_LSP_TOOLS_IMAGE?.trim() ||
  "ghcr.io/asharca/toolplane-lsp-tools:1";
const MAX_BYTES = 264 * 1024 * 1024;
type Identity = {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
};
type Artifact = {
  path: string;
  sha256: string;
  directory: string;
  installer: string;
  imageId: string;
};
type CachedArtifact = Artifact & { identity: Identity };
export type LspRuntimeVolume = {
  volume: string;
  directory: string;
  sha256: string;
};
const lspGlobal = globalThis as typeof globalThis & {
  __toolplaneLspPrepared?: Promise<CachedArtifact>;
  __toolplaneLspVolumes?: Map<string, Promise<LspRuntimeVolume>>;
};
function volumeCache(): Map<string, Promise<LspRuntimeVolume>> {
  lspGlobal.__toolplaneLspVolumes ??= new Map();
  return lspGlobal.__toolplaneLspVolumes;
}
const execute = promisify(execFile);
const fail = () => new Error("PI_LSP_ARTIFACT_UNAVAILABLE");

async function cacheLock(directory: string) {
  const info = await stat(/* turbopackIgnore: true */ dirname(directory));
  const address = `\0toolplane-lsp-artifact-${createHash("sha256")
    .update(JSON.stringify([directory, info.dev, info.ino]))
    .digest("hex")}`;
  const deadline = Date.now() + 15 * 60_000;
  for (;;) {
    assertRuntimeOwner(true);
    const server = createServer((socket) => socket.destroy());
    const {
      promise,
      resolve: acquired,
      reject,
    } = Promise.withResolvers<boolean>();
    server.once("error", (error: NodeJS.ErrnoException) =>
      error.code === "EADDRINUSE" ? acquired(false) : reject(error),
    );
    server.listen(address, () => acquired(true));
    if (await promise)
      return () => {
        const {
          promise: closed,
          resolve,
          reject: failed,
        } = Promise.withResolvers<void>();
        server.close((error) => (error ? failed(error) : resolve()));
        return closed;
      };
    if (Date.now() >= deadline) throw fail();
    await delay(100, undefined, { signal: runtimeAbortSignal() });
  }
}

async function identity(path: string): Promise<Identity> {
  const info = await lstat(/* turbopackIgnore: true */ path);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.size > MAX_BYTES ||
    (await realpath(/* turbopackIgnore: true */ path)) !== path
  )
    throw fail();
  return {
    dev: info.dev,
    ino: info.ino,
    size: info.size,
    mtimeMs: info.mtimeMs,
    ctimeMs: info.ctimeMs,
  };
}

async function readCached(
  directory: string,
  imageId: string,
  installer: string,
): Promise<CachedArtifact | null> {
  const info = await lstat(/* turbopackIgnore: true */ directory).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    },
  );
  if (!info) return null;
  if (
    !info.isDirectory() ||
    (await realpath(/* turbopackIgnore: true */ directory)) !== directory
  )
    throw fail();
  const path = join(directory, "lsp.archive");
  const metadataPath = join(directory, "artifact.json");
  const metadataInfo = await identity(metadataPath);
  if (metadataInfo.size > 4096) throw fail();
  const metadata = JSON.parse(
    await readFile(/* turbopackIgnore: true */ metadataPath, "utf8"),
  );
  if (
    metadata.imageId !== imageId ||
    metadata.arch !== process.arch ||
    metadata.platform !== "linux" ||
    !/^[a-f0-9]{64}$/.test(metadata.sha256)
  )
    throw fail();
  const before = await identity(path);
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(
    /* turbopackIgnore: true */ path,
  )) {
    assertRuntimeOwner(true);
    hash.update(bytes);
  }
  if (
    hash.digest("hex") !== metadata.sha256 ||
    JSON.stringify(before) !== JSON.stringify(await identity(path))
  )
    throw fail();
  return {
    path,
    sha256: metadata.sha256 as string,
    directory: `/workspace/.toolplane-tools/lsp/${metadata.sha256}`,
    installer,
    imageId,
    identity: before,
  };
}

async function prepare(): Promise<CachedArtifact> {
  assertRuntimeOwner(true);
  const signal = runtimeAbortSignal();
  const image = JSON.parse(
    (
      await execute(
        "docker",
        ["image", "inspect", LSP_TOOLS_IMAGE, "--format", "{{json .}}"],
        { signal, timeout: 30_000 },
      )
    ).stdout,
  );
  if (
    !/^sha256:[a-f0-9]{64}$/.test(image.Id) ||
    image.Os !== "linux" ||
    image.Architecture !==
      (process.arch === "x64"
        ? "amd64"
        : process.arch === "arm64"
          ? "arm64"
          : "unsupported")
  )
    throw fail();
  const installer = await readFile(
    join(process.cwd(), "scripts/lsp-tools-install.mjs"),
    "utf8",
  );
  const parent = join(
    await realpath(/* turbopackIgnore: true */ homedir()),
    ".cache/toolplane/lsp-tools",
    `linux-${process.arch}`,
  );
  await mkdir(/* turbopackIgnore: true */ parent, {
    recursive: true,
    mode: 0o700,
  });
  if ((await realpath(/* turbopackIgnore: true */ parent)) !== parent)
    throw fail();
  const cacheDirectory = join(parent, image.Id.slice(7));
  const release = await cacheLock(cacheDirectory);
  const stage = `${cacheDirectory}.prepare-${randomUUID()}`;
  const name = `toolplane-lsp-export-${randomUUID()}`;
  const path = join(stage, "lsp.archive");
  let child: ChildProcess | undefined;
  try {
    const cached = await readCached(cacheDirectory, image.Id, installer).catch(
      () => null,
    );
    if (cached) {
      assertRuntimeOwner(true);
      return cached;
    }
    await mkdir(/* turbopackIgnore: true */ stage, { mode: 0o700 });
    assertRuntimeOwner(true);
    child = spawn(
      "docker",
      [
        "run",
        "--rm",
        "-i",
        "--name",
        name,
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--entrypoint",
        "node",
        image.Id,
        "--input-type=module",
        "-",
      ],
      {
        signal,
        timeout: 180_000,
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    if (!child.stdin || !child.stdout) throw fail();
    const {
      promise: exited,
      resolve: finished,
      reject: failed,
    } = Promise.withResolvers<void>();
    child.once("error", failed);
    child.once("close", (code) => (code === 0 ? finished() : failed(fail())));
    let size = 0;
    const hash = createHash("sha256");
    async function* bounded(chunks: AsyncIterable<Buffer>) {
      for await (const bytes of chunks) {
        assertRuntimeOwner(true);
        size += bytes.length;
        if (size > MAX_BYTES) throw fail();
        hash.update(bytes);
        yield bytes;
      }
    }
    const transfers = [
      exited,
      pipeline([installer, "\nawait exportLspArtifact();\n"], child.stdin),
      pipeline(
        child.stdout,
        bounded,
        createWriteStream(/* turbopackIgnore: true */ path, {
          flags: "wx",
          mode: 0o600,
        }),
      ),
    ];
    try {
      await Promise.all(transfers);
    } catch (error) {
      child.kill("SIGKILL");
      await Promise.allSettled(transfers);
      throw error;
    }
    assertRuntimeOwner(true);
    const sha256 = hash.digest("hex");
    await writeFile(
      /* turbopackIgnore: true */ join(stage, "artifact.json"),
      JSON.stringify({
        imageId: image.Id,
        platform: "linux",
        arch: process.arch,
        sha256,
      }),
      { flag: "wx", mode: 0o600 },
    );
    assertRuntimeOwner(true);
    await rm(/* turbopackIgnore: true */ cacheDirectory, {
      recursive: true,
      force: true,
    });
    await rename(
      /* turbopackIgnore: true */ stage,
      /* turbopackIgnore: true */ cacheDirectory,
    );
    const archivePath = join(cacheDirectory, "lsp.archive");
    return {
      path: archivePath,
      sha256,
      directory: `/workspace/.toolplane-tools/lsp/${sha256}`,
      installer,
      imageId: image.Id,
      identity: await identity(archivePath),
    };
  } catch {
    throw fail();
  } finally {
    child?.kill("SIGKILL");
    await execute("docker", ["rm", "--force", name], { timeout: 30_000 }).catch(
      () => undefined,
    );
    await rm(/* turbopackIgnore: true */ stage, {
      recursive: true,
      force: true,
    });
    await release();
  }
}

export async function lspToolsImagePresent(): Promise<boolean> {
  try {
    await execute(
      "docker",
      ["image", "inspect", LSP_TOOLS_IMAGE, "--format", "{{.Id}}"],
      { signal: runtimeAbortSignal(), timeout: 10_000 },
    );
    return true;
  } catch {
    return false;
  }
}

/** Independent trusted image export, prepared only when the revision enables lsp. */
export function prepareLspRuntime(): Promise<Artifact> {
  return trackRuntimeOperation(async () => {
    assertRuntimeOwner(true);
    if (!lspGlobal.__toolplaneLspPrepared) {
      const pending = prepare().catch(() => {
        throw fail();
      });
      lspGlobal.__toolplaneLspPrepared = pending;
      void pending.catch(() => {
        if (lspGlobal.__toolplaneLspPrepared === pending)
          lspGlobal.__toolplaneLspPrepared = undefined;
      });
    }
    const artifact = await lspGlobal.__toolplaneLspPrepared;
    assertRuntimeOwner(true);
    if (
      JSON.stringify(await identity(artifact.path)) !==
      JSON.stringify(artifact.identity)
    )
      throw fail();
    return {
      path: artifact.path,
      sha256: artifact.sha256,
      directory: artifact.directory,
      installer: artifact.installer,
      imageId: artifact.imageId,
    };
  }, true);
}

async function populateLspRuntimeVolume(
  artifact: Artifact,
): Promise<LspRuntimeVolume> {
  const volume = `toolplane-lsp-tools-${artifact.sha256.slice(0, 32)}`;
  await execute(
    "docker",
    [
      "volume",
      "create",
      "--label",
      `toolplane.lsp-tools=${artifact.sha256}`,
      volume,
    ],
    { signal: runtimeAbortSignal(), timeout: 30_000 },
  );
  const script = `${artifact.installer}
const sha256 = process.argv[1];
const directory = "/workspace/.toolplane-tools/lsp/" + sha256;
if (!(await verifyLspArtifact(sha256))) {
  await installLspArtifact(sha256);
}
chmodLspTreeReadable(directory);
`;
  const ownerSignal = runtimeAbortSignal();
  assertRuntimeOwner(true);
  const child = spawn(
    "docker",
    [
      "run",
      "--rm",
      "--interactive",
      "--network",
      "none",
      "--read-only",
      "--user",
      "0:0",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--mount",
      `type=volume,src=${volume},dst=/workspace`,
      "--entrypoint",
      "node",
      artifact.imageId,
      "--input-type=module",
      "-e",
      script,
      artifact.sha256,
    ],
    {
      stdio: ["pipe", "ignore", "pipe"],
      signal: ownerSignal
        ? AbortSignal.any([ownerSignal, AbortSignal.timeout(300_000)])
        : AbortSignal.timeout(300_000),
    },
  );
  let stderr = "";
  child.stderr.on("data", (bytes: Buffer) => {
    if (stderr.length < 4096) stderr += bytes.toString("utf8");
  });
  const { promise: exited, resolve, reject } = Promise.withResolvers<void>();
  child.once("error", reject);
  child.once("close", (code) =>
    code === 0
      ? resolve()
      : reject(new Error(`PI_LSP_VOLUME_PREPARE_FAILED: ${stderr}`)),
  );
  await Promise.all([
    exited,
    pipeline(
      createReadStream(/* turbopackIgnore: true */ artifact.path),
      child.stdin,
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") throw error;
    }),
  ]);
  assertRuntimeOwner(true);
  return { volume, directory: artifact.directory, sha256: artifact.sha256 };
}

/**
 * One read-only LSP tools tree per artifact, mounted into new session sandboxes
 * that enable `lsp` so turns avoid per-session installs and full-tree SHA-256 walks.
 */
export function prepareLspRuntimeVolume(): Promise<LspRuntimeVolume> {
  return trackRuntimeOperation(async () => {
    const artifact = await prepareLspRuntime();
    const volumes = volumeCache();
    const current = volumes.get(artifact.sha256);
    if (current) return current;
    const pending = populateLspRuntimeVolume(artifact);
    volumes.set(artifact.sha256, pending);
    void pending.catch(() => {
      if (volumes.get(artifact.sha256) === pending)
        volumes.delete(artifact.sha256);
    });
    return pending;
  }, true);
}
