// Trusted independent LSP dependency artifact. No package manager runs in a sandbox.
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  createReadStream,
  createWriteStream,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";

const PREFIX = "/workspace/.toolplane-tools/lsp";
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_HEADER = 8 * 1024 * 1024;
const LSP_ENTRYPOINTS = [
  "node_modules/typescript-language-server/lib/cli.mjs",
  "node_modules/pyright/langserver.index.js",
];
const fileBuffer = Buffer.allocUnsafe(256 * 1024);
const fail = () => {
  throw new Error("LSP_ARTIFACT_INVALID");
};
const inside = (root, path) => {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith("../");
};
function safeDirectory(path) {
  if (path === "/") return;
  safeDirectory(dirname(path));
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) fail();
}
// Sync calls: this walk runs in a dedicated process, and each async filesystem
// round trip costs far more under the gVisor workspace gofer.
function inventory(root) {
  const entries = [];
  let total = 0;
  function visit(path) {
    if (entries.length >= 20000) fail();
    const absolute = join(root, path);
    const info = lstatSync(absolute);
    if (info.isDirectory()) {
      entries.push({ path, type: "directory" });
      for (const name of readdirSync(absolute).sort()) visit(`${path}/${name}`);
    } else if (info.isSymbolicLink()) {
      const actual = realpathSync(absolute);
      if (!inside(join(root, "node_modules"), actual)) fail();
      entries.push({
        path,
        type: "symlink",
        target: relative(dirname(absolute), actual),
      });
    } else if (info.isFile()) {
      total += info.size;
      if (total > MAX_BYTES) fail();
      entries.push({ path, type: "file", size: info.size });
    } else fail();
  }
  visit("node_modules");
  return entries;
}
function headerFor(entries) {
  return Buffer.from(
    `${JSON.stringify({ format: "toolplane-lsp-1", entries })}\n`,
  );
}
function validate(entries) {
  if (!Array.isArray(entries) || !entries.length || entries.length > 20000)
    fail();
  const seen = new Map();
  let size = 0;
  for (const entry of entries) {
    if (
      typeof entry.path !== "string" ||
      entry.path.includes("\\") ||
      entry.path.includes("\0") ||
      !entry.path.startsWith("node_modules") ||
      entry.path.split("/").some((s) => !s || s === "." || s === "..") ||
      seen.has(entry.path) ||
      (entry.path !== "node_modules" &&
        seen.get(dirname(entry.path)) !== "directory")
    )
      fail();
    if (entry.type === "file") {
      if (!Number.isSafeInteger(entry.size) || entry.size < 0) fail();
      size += entry.size;
    } else if (entry.type === "symlink") {
      if (
        typeof entry.target !== "string" ||
        isAbsolute(entry.target) ||
        entry.target.includes("\0") ||
        !inside(
          "/snapshot/node_modules",
          resolve("/snapshot", dirname(entry.path), entry.target),
        )
      )
        fail();
    } else if (entry.type !== "directory") fail();
    seen.set(entry.path, entry.type);
  }
  if (
    entries[0].path !== "node_modules" ||
    entries[0].type !== "directory" ||
    size > MAX_BYTES
  )
    fail();
  return size;
}
export async function exportLspArtifact(destination = process.stdout) {
  const root = "/opt/toolplane-lsp";
  if (realpathSync(root) !== root) fail();
  for (const [name, version] of Object.entries({
    "typescript-language-server": "5.0.1",
    typescript: "5.9.3",
    pyright: "1.1.407",
  })) {
    if (
      JSON.parse(
        readFileSync(join(root, "node_modules", name, "package.json"), "utf8"),
      ).version !== version
    )
      fail();
  }
  const entries = inventory(root);
  validate(entries);
  const header = headerFor(entries);
  if (header.length > MAX_HEADER) fail();
  async function* bytes() {
    yield header;
    for (const entry of entries)
      if (entry.type === "file")
        yield* createReadStream(join(root, entry.path));
  }
  await pipeline(bytes(), destination);
}
function verify(directory, sha256) {
  if (
    realpathSync(directory) !== directory ||
    !lstatSync(directory).isDirectory()
  )
    fail();
  const metadata = join(directory, ".artifact.json");
  const info = lstatSync(metadata);
  if (!info.isFile() || info.size > MAX_HEADER || info.nlink !== 1) fail();
  const header = readFileSync(metadata);
  const manifest = JSON.parse(header);
  if (manifest.format !== "toolplane-lsp-1") fail();
  validate(manifest.entries);
  if (JSON.stringify(inventory(directory)) !== JSON.stringify(manifest.entries))
    fail();
  const hash = createHash("sha256").update(header);
  for (const entry of manifest.entries)
    if (entry.type === "file") {
      const path = join(directory, entry.path);
      const fd = openSync(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size !== entry.size)
          fail();
        for (;;) {
          const count = readSync(fd, fileBuffer, 0, fileBuffer.length, null);
          if (!count) break;
          hash.update(fileBuffer.subarray(0, count));
        }
      } finally {
        closeSync(fd);
      }
    }
  if (hash.digest("hex") !== sha256) fail();
}
export async function verifyLspArtifact(sha256) {
  if (!/^[a-f0-9]{64}$/.test(sha256)) fail();
  const directory = `${PREFIX}/${sha256}`;
  try {
    lstatSync(directory);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  verify(directory, sha256);
  return true;
}
/** Constant-size check for host-verified read-only mounts; full integrity is checked at volume creation. */
export function verifyLspRuntimeMount(sha256) {
  if (!/^[a-f0-9]{64}$/.test(sha256)) fail();
  const directory = `${PREFIX}/${sha256}`;
  let info;
  try {
    info = lstatSync(directory);
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  if (!info.isDirectory() || realpathSync(directory) !== directory) fail();
  const metadata = join(directory, ".artifact.json");
  let metaInfo;
  try {
    metaInfo = lstatSync(metadata);
  } catch {
    fail();
  }
  if (!metaInfo.isFile() || metaInfo.size > MAX_HEADER || metaInfo.nlink !== 1)
    fail();
  const nodeModules = join(directory, "node_modules");
  for (const entrypoint of LSP_ENTRYPOINTS) {
    const target = join(directory, entrypoint);
    let entryStat;
    let resolved;
    try {
      entryStat = lstatSync(target);
      resolved = realpathSync(target);
    } catch {
      fail();
    }
    if (!entryStat.isFile() || !inside(nodeModules, resolved)) fail();
  }
  return true;
}
export function chmodLspTreeReadable(directory) {
  for (const dir of ["/workspace/.toolplane-tools", PREFIX]) {
    try {
      chmodSync(dir, 0o755);
    } catch {}
  }
  function walk(target) {
    const info = lstatSync(target);
    if (info.isSymbolicLink()) return;
    if (info.isDirectory()) {
      chmodSync(target, 0o755);
      for (const name of readdirSync(target)) walk(join(target, name));
    } else if (info.isFile()) {
      chmodSync(target, info.mode & 0o111 ? 0o755 : 0o644);
    }
  }
  walk(directory);
}
export async function installLspArtifact(sha256, source = process.stdin) {
  if (!/^[a-f0-9]{64}$/.test(sha256)) fail();
  safeDirectory(PREFIX);
  const directory = `${PREFIX}/${sha256}`;
  const stage = `${PREFIX}/.install-${randomUUID()}`;
  const archive = `${stage}/archive`;
  mkdirSync(stage, { mode: 0o700 });
  try {
    // Always drain and authenticate transport, even if another session installed it.
    let size = 0;
    const hash = createHash("sha256");
    async function* bounded() {
      for await (const bytes of source) {
        size += bytes.length;
        if (size > MAX_BYTES + MAX_HEADER) fail();
        hash.update(bytes);
        yield bytes;
      }
    }
    await pipeline(
      bounded(),
      createWriteStream(archive, { flags: "wx", mode: 0o600 }),
    );
    if (hash.digest("hex") !== sha256) fail();
    const archiveFd = openSync(archive, "r");
    try {
      const headerBytes = Buffer.alloc(Math.min(size, MAX_HEADER));
      let readBytes = 0;
      let end = -1;
      while (readBytes < headerBytes.length && end < 0) {
        const bytesRead = readSync(
          archiveFd,
          headerBytes,
          readBytes,
          Math.min(64 * 1024, headerBytes.length - readBytes),
          readBytes,
        );
        if (!bytesRead) break;
        readBytes += bytesRead;
        end = headerBytes.subarray(0, readBytes).indexOf(10);
      }
      if (end < 0) fail();
      const header = headerBytes.subarray(0, end + 1);
      const manifest = JSON.parse(header);
      if (
        manifest.format !== "toolplane-lsp-1" ||
        validate(manifest.entries) + header.length !== size
      )
        fail();
      const root = `${stage}/snapshot`;
      mkdirSync(root, { mode: 0o700 });
      let position = header.length;
      for (const entry of manifest.entries) {
        const path = join(root, entry.path);
        if (entry.type === "directory") mkdirSync(path, { mode: 0o755 });
        else if (entry.type === "symlink") symlinkSync(entry.target, path);
        else {
          const output = openSync(path, "wx", 0o600);
          try {
            let remaining = entry.size;
            let offset = position;
            while (remaining) {
              const count = readSync(
                archiveFd,
                fileBuffer,
                0,
                Math.min(remaining, fileBuffer.length),
                offset,
              );
              if (!count) fail();
              let done = 0;
              while (done < count) {
                const written = writeSync(
                  output,
                  fileBuffer,
                  done,
                  count - done,
                );
                if (!written) fail();
                done += written;
              }
              remaining -= count;
              offset += count;
            }
            fchmodSync(output, 0o600);
          } finally {
            closeSync(output);
          }
          position += entry.size;
        }
      }
      writeFileSync(join(root, ".artifact.json"), header, {
        flag: "wx",
        mode: 0o600,
      });
      verify(root, sha256);
      try {
        renameSync(root, directory);
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes(error.code)) throw error;
        verify(directory, sha256);
      }
      return directory;
    } finally {
      closeSync(archiveFd);
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
