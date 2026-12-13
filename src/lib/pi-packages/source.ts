import "server-only";
import { getTransportSettings } from "@/lib/admin/transport-settings";
import {
  DEFAULT_TRANSPORT_POLICY,
  permitsTransportProtocol,
  type TransportPolicy,
} from "@/lib/transport-policy";
import { spawn } from "node:child_process";
import { createConnection, isIP, type Socket } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { assertRuntimeOwner } from "@/lib/runtime/ownership-state";
import { publicRemoteAddress } from "@/lib/a2a/remote-network";
import { sandboxFlags } from "@/lib/process/sandbox";
import { PluginError } from "@/lib/plugins/catalog";
import { readZip, writeZip, type ZipFile } from "@/lib/archives/zip";
import {
  parsePiPackageReleaseManifest,
  scanPiPackageReleaseManifest,
  type PiPackageSnapshotV1,
} from "@/lib/pi-packages/manifest";
import type { PiSourceAuthentication } from "@/lib/pi-packages/network";
import { piSourceUrl, sourceAuthorization } from "@/lib/pi-packages/network";
import { PI_RUNTIME_IMAGE } from "@/lib/agents/pi-version";
import { ensureRuntimeImage } from "@/lib/agents/runtime-images";

export type PiPackageCaptureOptions = {
  registry?: string;
  authentication?: PiSourceAuthentication;
  sourceId?: string;
  sourceUpdatedAt?: Date;
  archive?: Buffer;
};

const TIMEOUT = 300_000;
const FRAME = 96 * 1024;
const BLOCK = 64 * 1024;
const CONNECTION_BYTES = 128 * 1024 * 1024;
const NETWORK_BYTES = 256 * 1024 * 1024;
const SNAPSHOT_BYTES = 96 * 1024 * 1024;
// ponytail: one capture per runtime owner; add per-owner capacity only when throughput requires it.
let capturing = false;
// Trusted capture sources, relative to scripts/ and to the private capture directory.
const CAPTURE_ENTRY = "pi-package-capture.mjs";
const CAPTURE_FILES = [
  CAPTURE_ENTRY,
  "omp-plugin-resources.mjs",
  "pi-package-archive.py",
] as const;
/**
 * Unpacks the leading file frame into the container's private tmpfs, then
 * hands the rest of stdin unchanged to the capture host as its broker stream.
 * The image carries dependencies only, so a daemon never runs stale scripts.
 */
const CAPTURE_BOOTSTRAP = `
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
const root = "/tmp/toolplane-capture";
const fail = () => process.exit(1);
let head = Buffer.alloc(0);
function receive(chunk) {
  head = Buffer.concat([head, chunk]);
  const split = head.indexOf(10);
  if (split < 0) {
    if (head.length > 4194304) fail();
    return;
  }
  process.stdin.off("data", receive);
  process.stdin.off("end", fail);
  process.stdin.pause();
  const files = JSON.parse(head.subarray(0, split).toString("utf8"));
  mkdirSync(root, { mode: 0o700 });
  for (const [name, data] of Object.entries(files)) {
    if (!/^[a-z0-9_-]+(?:\\.[a-z0-9_-]+)*$/.test(name)) fail();
    writeFileSync(root + "/" + name, Buffer.from(data, "base64"), { mode: 0o444, flag: "wx" });
  }
  chmodSync(root, 0o555);
  const child = spawn(process.execPath, [root + "/${CAPTURE_ENTRY}", process.argv[1]], {
    stdio: ["pipe", "inherit", "inherit"],
  });
  child.stdin.on("error", () => {});
  child.on("close", (code) => process.exit(code ?? 1));
  child.stdin.write(head.subarray(split + 1));
  process.stdin.pipe(child.stdin);
}
process.stdin.on("data", receive);
process.stdin.on("end", fail);
`;
const failed = () =>
  new PluginError(
    "package_capture_failed",
    "The package could not be captured safely.",
  );

export function validatePiPackageSource(
  value: string,
  policy: TransportPolicy = DEFAULT_TRANSPORT_POLICY,
): string {
  if (
    typeof value !== "string" ||
    value.length > 2048 ||
    /[^\x20-\uFFFF]|[\x7f\\]/.test(value)
  )
    throw failed();
  let source = value.trim();
  if (source.startsWith("npm:")) {
    const match =
      /^npm:((?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*)(?:@([^@]+))?$/.exec(
        source,
      );
    if (
      !match ||
      match[1].length > 214 ||
      (match[2] &&
        (!/^[a-zA-Z0-9.*+~^<>=| -]+$/.test(match[2]) || !match[2].trim()))
    )
      throw failed();
    return source;
  }
  const prefixed = source.startsWith("git:");
  if (prefixed) source = source.slice(4);
  const scp = /^git@([^/:]+):(.+)$/.exec(source);
  if (scp) source = `https://${scp[1]}/${scp[2]}`;
  else if (
    prefixed &&
    !source.includes("://") &&
    /^[a-zA-Z0-9.-]+\/.+/.test(source)
  )
    source = `https://${source}`;
  let url: URL;
  try {
    url = new URL(source);
  } catch {
    throw failed();
  }
  if (
    !permitsTransportProtocol(url.protocol, policy) ||
    url.username ||
    url.password ||
    url.search ||
    (url.protocol === "https:" && url.port && url.port !== "443") ||
    url.port === "0" ||
    /\s/.test(source)
  )
    throw failed();
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host || (isIP(host) && !publicRemoteAddress(host))) throw failed();
  let path: string;
  let ref: string;
  try {
    path = decodeURIComponent(url.pathname);
    ref = decodeURIComponent(url.hash);
  } catch {
    throw failed();
  }
  const repo = path.split("@")[0];
  if (
    repo.split("/").filter(Boolean).length < 2 ||
    path.split("/").some((part) => part === "." || part === "..") ||
    /[^\x21-\uFFFF]|[\x7f\\]/.test(path + ref) ||
    path.endsWith("@") ||
    ref === "#"
  )
    throw failed();
  return value.trim();
}

async function pinnedAddress(
  host: string,
): Promise<{ address: string; family: number }> {
  if (
    host.length > 253 ||
    (!isIP(host) &&
      !/^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(
        host,
      ))
  )
    throw failed();
  const result = isIP(host)
    ? [{ address: host, family: isIP(host) }]
    : await lookup(host, { all: true, verbatim: true });
  if (
    !result.length ||
    result.length > 32 ||
    result.some(({ address }) => !publicRemoteAddress(address))
  )
    throw failed();
  return result[0];
}

function bytes(value: unknown): Buffer {
  if (
    typeof value !== "string" ||
    value.length > Math.ceil(BLOCK / 3) * 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      value,
    )
  )
    throw failed();
  const decoded = Buffer.from(value, "base64");
  if (
    !decoded.length ||
    decoded.length > BLOCK ||
    decoded.toString("base64") !== value
  )
    throw failed();
  return decoded;
}

async function dockerCommand(
  args: string[],
  timeout: number,
): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const child = spawn("docker", args, { stdio: "ignore" });
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
    resolve(false);
  }, timeout);
  child.once("error", () => {
    clearTimeout(timer);
    resolve(false);
  });
  child.once("close", (code) => {
    clearTimeout(timer);
    resolve(code === 0);
  });
  return promise;
}

export async function capturePiPackage(
  source: string,
  options: PiPackageCaptureOptions = {},
): Promise<PiPackageSnapshotV1> {
  assertRuntimeOwner();
  if (capturing)
    throw new PluginError(
      "capture_busy",
      "Another package capture is in progress.",
    );
  capturing = true;
  const started = Date.now();
  try {
    const policy = await getTransportSettings();
    if (
      options.archive &&
      (!options.archive.length || options.archive.length > 32 * 1024 * 1024)
    )
      throw failed();
    if (options.archive) {
      try {
        readZip(options.archive, {
          maxArchiveBytes: 32 * 1024 * 1024,
          maxBytes: 32 * 1024 * 1024,
          maxFileBytes: 8 * 1024 * 1024,
          maxFiles: 4096,
        });
      } catch {
        throw new PluginError(
          "package_capture_failed",
          "The package archive failed validation.",
        );
      }
    }
    const validated = options.archive
      ? `zip:sha256:${createHash("sha256").update(options.archive).digest("hex")}`
      : validatePiPackageSource(source, policy);
    if (options.registry) piSourceUrl(options.registry, policy);
    if (options.authentication)
      sourceAuthorization(
        piSourceUrl(options.authentication.url, policy),
        options.authentication,
        policy,
      );
    const prepared = Date.now() - started;
    // Pulling a missing image does not consume the capture's own deadline.
    const image = await ensureRuntimeImage(PI_RUNTIME_IMAGE);
    return await runCapture(
      validated,
      image,
      TIMEOUT - prepared,
      options,
      policy,
    );
  } finally {
    capturing = false;
  }
}

/** Internal registry intake: bytes have already been read from one pinned GitHub tree. */
export async function captureGithubRegistryPiPackage(input: {
  repository: string;
  commit: string;
  path: string;
  files: ZipFile[];
}): Promise<PiPackageSnapshotV1> {
  if (
    !/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(input.repository) ||
    !/^[a-f0-9]{40}$/.test(input.commit) ||
    input.path.length > 1_000 ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject ASCII control bytes in the captured Git directory.
    /[\\\x00-\x1f\x7f]/.test(input.path) ||
    (input.path !== "" &&
      input.path
        .split("/")
        .some((part) => !part || part === "." || part === "..")) ||
    !input.files.length ||
    input.files.length > 4096 ||
    !input.files.some((file) => file.path === "package.json")
  )
    throw failed();
  let total = 0;
  for (const file of input.files) {
    total += file.data.length;
    if (file.data.length > 8 * 1024 * 1024 || total > 32 * 1024 * 1024)
      throw failed();
  }
  const snapshot = await capturePiPackage("", {
    archive: writeZip(input.files),
  });
  let declaredEnv = snapshot.toolplane?.env;
  let declaredHttpProxies = snapshot.toolplane?.httpProxies;
  if (declaredEnv === undefined || declaredHttpProxies === undefined) {
    const packageFile = input.files.find(
      (file) => file.path === "package.json",
    );
    if (packageFile) {
      try {
        const pkgJson = JSON.parse(packageFile.data.toString("utf8")) as {
          toolplane?: { env?: unknown; httpProxies?: unknown };
        };
        if (declaredEnv === undefined && pkgJson.toolplane?.env !== undefined)
          declaredEnv = pkgJson.toolplane.env as NonNullable<
            PiPackageSnapshotV1["toolplane"]
          >["env"];
        if (
          declaredHttpProxies === undefined &&
          pkgJson.toolplane?.httpProxies !== undefined
        )
          declaredHttpProxies = pkgJson.toolplane.httpProxies as NonNullable<
            PiPackageSnapshotV1["toolplane"]
          >["httpProxies"];
      } catch {
        throw failed();
      }
    }
  }
  const url = `https://github.com/${input.repository}.git`;
  return parsePiPackageReleaseManifest({
    schemaVersion: 1,
    kind: "pi-package",
    listing: {
      slug: "registry-capture",
      name: snapshot.name,
      summary: null,
      iconUrl: null,
      tags: [],
      author: input.repository.split("/")[0],
    },
    package: {
      ...snapshot,
      ...(snapshot.toolplane ||
      declaredEnv !== undefined ||
      declaredHttpProxies !== undefined
        ? {
            toolplane: {
              schemaVersion: 1 as const,
              mcp: snapshot.toolplane?.mcp ?? [],
              ...(snapshot.toolplane?.origins
                ? { origins: snapshot.toolplane.origins }
                : {}),
              ...(snapshot.toolplane?.reproducibility
                ? { reproducibility: snapshot.toolplane.reproducibility }
                : {}),
              ...(declaredEnv !== undefined ? { env: declaredEnv } : {}),
              ...(declaredHttpProxies !== undefined
                ? { httpProxies: declaredHttpProxies }
                : {}),
            },
          }
        : {}),
      source: {
        kind: "git",
        requested: `${url}#${input.commit}`,
        url,
        commit: input.commit,
        ...(input.path ? { path: input.path } : {}),
      },
    },
  }).package;
}

type Connection = {
  socket?: Socket;
  ready: boolean;
  bytes: number;
  timer: NodeJS.Timeout;
};
async function runCapture(
  source: string,
  image: string,
  remaining: number,
  options: PiPackageCaptureOptions,
  policy: TransportPolicy,
): Promise<PiPackageSnapshotV1> {
  const files: Record<string, string> = {};
  for (const file of CAPTURE_FILES)
    files[file] = (await readFile(`${process.cwd()}/scripts/${file}`)).toString(
      "base64",
    );
  const name = `toolplane-pi-capture-${randomUUID()}`;
  const flags = sandboxFlags("none");
  for (const [flag, value] of [
    ["--tmpfs", "/tmp:rw,exec,size=768m,uid=1000,gid=1000,mode=0700"],
    ["--pids-limit", "128"],
    ["--memory", "1g"],
  ] as const)
    flags[flags.indexOf(flag) + 1] = value;
  const env = {
    HTTPS_PROXY: "http://127.0.0.1:3128",
    HTTP_PROXY: "http://127.0.0.1:3128",
    ALL_PROXY: "http://127.0.0.1:3128",
    npm_config_https_proxy: "http://127.0.0.1:3128",
    npm_config_proxy: "http://127.0.0.1:3128",
    HOME: "/tmp",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/bin/false",
    COREPACK_ENABLE_PROJECT_SPEC: "0",
  };
  const child = spawn(
    "docker",
    [
      "run",
      "--name",
      name,
      ...flags,
      "--user",
      "1000:1000",
      ...Object.entries(env).flatMap(([key, value]) => [
        "-e",
        `${key}=${value}`,
      ]),
      "--entrypoint",
      "node",
      image,
      "--v8-pool-size=1",
      "--input-type=module",
      "-e",
      CAPTURE_BOOTSTRAP,
      source,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const connections = new Map<string, Connection>();
  const closed = new Map<string, Connection>();
  function closeConnection(id: string, conn: Connection) {
    clearTimeout(conn.timer);
    conn.socket?.destroy();
    conn.socket = undefined;
    connections.delete(id);
    closed.set(id, conn);
  }
  let stopped = false;
  const { promise: failure, reject: rejectFailure } =
    Promise.withResolvers<never>();
  // Register rejection immediately; all paths below await the same failure promise.
  void failure.catch(() => undefined);
  function abort() {
    if (stopped) return;
    stopped = true;
    for (const conn of connections.values()) {
      clearTimeout(conn.timer);
      conn.socket?.destroy();
    }
    connections.clear();
    child.stdout.destroy();
    child.stdin.destroy();
    child.kill("SIGKILL");
    rejectFailure(failed());
  }
  const timer = setTimeout(abort, Math.max(1, remaining));
  child.once("error", abort);
  child.stdin.on("error", abort);
  child.stderr.resume(); // Never expose package output, URLs, or credentials.
  const { promise: exited, resolve: resolveExit } = Promise.withResolvers<
    number | null
  >();
  child.once("close", resolveExit);
  // The leading file frame is consumed by the bootstrap, never by the capture host.
  const fileFrame = Promise.withResolvers<void>();
  child.stdin.write(`${JSON.stringify(files)}\n`, (error) =>
    error ? fileFrame.reject(failed()) : fileFrame.resolve(),
  );
  let writing = fileFrame.promise;
  function send(frame: Record<string, unknown>): Promise<void> {
    const line = `${JSON.stringify(frame)}\n`;
    if (Buffer.byteLength(line) > FRAME) throw failed();
    const write = writing.then(() => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      if (stopped) reject(failed());
      else
        child.stdin.write(line, (error) =>
          error ? reject(failed()) : resolve(),
        );
      return promise;
    });
    writing = write;
    return write;
  }
  let network = 0;
  function account(conn: Connection, count: number) {
    conn.bytes += count;
    network += count;
    if (conn.bytes > CONNECTION_BYTES || network > NETWORK_BYTES) {
      abort();
      throw failed();
    }
  }
  async function open(
    id: string,
    host: string,
    port: number,
    conn: Connection,
  ) {
    try {
      const address = await pinnedAddress(host);
      if (stopped || connections.get(id) !== conn) return;
      const socket = createConnection({
        host: address.address,
        family: address.family,
        port,
      });
      conn.socket = socket;
      socket.on("error", () => undefined);
      await once(socket, "connect");
      if (stopped || connections.get(id) !== conn) return;
      clearTimeout(conn.timer);
      conn.ready = true;
      await send({ type: "connected", id });
      for await (const raw of socket) {
        if (stopped || connections.get(id) !== conn) return;
        const chunk = Buffer.from(raw);
        account(conn, chunk.length);
        for (let offset = 0; offset < chunk.length; offset += BLOCK)
          await send({
            type: "data",
            id,
            data: chunk.subarray(offset, offset + BLOCK).toString("base64"),
          });
      }
      if (!stopped && connections.get(id) === conn) {
        closeConnection(id, conn);
        await send({ type: "close", id });
      }
    } catch {
      if (stopped || connections.get(id) !== conn) return;
      clearTimeout(conn.timer);
      conn.socket?.destroy();
      connections.delete(id);
      await send({ type: "error", id, code: "connection_failed" }).catch(
        () => undefined,
      );
      abort();
    }
  }
  const chunks: Buffer[] = [];
  const hash = createHash("sha256");
  let snapshotBytes = 0;
  let snapshotStarted = false;
  let snapshot: PiPackageSnapshotV1 | undefined;
  async function frame(line: Buffer) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(line),
      );
    } catch {
      throw failed();
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      snapshot
    )
      throw failed();
    const item = parsed as Record<string, unknown>;
    const fields: Record<string, string[]> = {
      connect: ["type", "id", "host", "port"],
      data: ["type", "id", "data"],
      close: ["type", "id"],
      error: ["type", "code"],
      snapshot_chunk: ["type", "data"],
      snapshot_end: ["type", "sha256"],
    };
    const keys = typeof item.type === "string" ? fields[item.type] : undefined;
    if (
      !keys ||
      Object.keys(item).length !== keys.length ||
      keys.some((key) => !Object.hasOwn(item, key))
    )
      throw failed();
    if (item.type === "error") {
      if (item.code === "pi_extensions_missing")
        throw new PluginError(
          "pi_extensions_missing",
          "The package contains no loadable Pi extension.",
        );
      throw failed();
    }
    if (item.type === "snapshot_chunk") {
      if (connections.size) throw failed();
      snapshotStarted = true;
      const chunk = bytes(item.data);
      snapshotBytes += chunk.length;
      if (snapshotBytes > SNAPSHOT_BYTES) throw failed();
      chunks.push(chunk);
      hash.update(chunk);
      return;
    }
    if (item.type === "snapshot_end") {
      if (
        !snapshotStarted ||
        connections.size ||
        typeof item.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(item.sha256) ||
        hash.digest("hex") !== item.sha256
      )
        throw failed();
      let value: unknown;
      try {
        value = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            Buffer.concat(chunks, snapshotBytes),
          ),
        );
      } catch {
        throw failed();
      }
      const manifest = parsePiPackageReleaseManifest({
        schemaVersion: 1,
        kind: "pi-package",
        listing: {
          slug: "capture",
          name: "Capture",
          summary: null,
          iconUrl: null,
          tags: [],
          author: "Capture",
        },
        package: value,
      });
      if (manifest.package.source.requested !== source) throw failed();
      if (
        options.archive &&
        (manifest.package.source.kind !== "zip" ||
          manifest.package.source.sha256 !== source.slice("zip:sha256:".length))
      )
        throw failed();
      if (
        manifest.package.source.kind === "npm" &&
        (manifest.package.source.registry ?? "https://registry.npmjs.org/") !==
          new URL(
            options.registry ?? "https://registry.npmjs.org/",
          ).href.replace(/\/?$/, "/")
      )
        throw failed();
      if (scanPiPackageReleaseManifest(manifest).status === "blocked")
        throw failed();
      snapshot = manifest.package;
      return;
    }
    if (
      snapshotStarted ||
      typeof item.id !== "string" ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(item.id)
    )
      throw failed();
    const id = item.id;
    if (item.type === "connect") {
      if (
        connections.has(id) ||
        closed.has(id) ||
        connections.size >= 16 ||
        connections.size + closed.size >= 20_000 ||
        typeof item.host !== "string" ||
        (item.port !== 443 &&
          !(
            policy.allowHttp &&
            Number.isInteger(item.port) &&
            Number(item.port) >= 1 &&
            Number(item.port) <= 65535
          ))
      )
        throw failed();
      const conn: Connection = {
        ready: false,
        bytes: 0,
        timer: setTimeout(abort, 15_000),
      };
      connections.set(id, conn);
      void open(id, item.host, Number(item.port), conn).catch(abort);
      return;
    }
    const conn = connections.get(id);
    if (!conn) {
      const previous = closed.get(id);
      if (!previous) throw failed();
      if (item.type === "data") account(previous, bytes(item.data).length);
      return;
    }
    if (item.type === "close") {
      closeConnection(id, conn);
      return;
    }
    if (!conn.ready || !conn.socket) throw failed();
    const data = bytes(item.data);
    account(conn, data.length);
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    conn.socket.write(data, (error) => (error ? reject(failed()) : resolve()));
    await promise;
  }
  async function consume() {
    let pending = Buffer.alloc(0);
    for await (const raw of child.stdout) {
      const chunk = Buffer.from(raw);
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        if (chunk[i] !== 10) continue;
        if (pending.length + i - start > FRAME) throw failed();
        await frame(Buffer.concat([pending, chunk.subarray(start, i)]));
        pending = Buffer.alloc(0);
        start = i + 1;
      }
      if (pending.length + chunk.length - start > FRAME) throw failed();
      pending = Buffer.concat([pending, chunk.subarray(start)]);
    }
    if (pending.length || !snapshot || (await exited) !== 0) throw failed();
    return snapshot;
  }
  try {
    await send({
      type: "configuration",
      registry: options.registry ?? "https://registry.npmjs.org/",
      authentication: options.authentication ?? null,
      allowHttp: policy.allowHttp,
    });
    if (options.archive) {
      for (let offset = 0; offset < options.archive.length; offset += BLOCK)
        await send({
          type: "upload_chunk",
          data: options.archive
            .subarray(offset, offset + BLOCK)
            .toString("base64"),
        });
      await send({ type: "upload_end" });
    }
    return await Promise.race([consume(), failure]);
  } catch (error) {
    if (error instanceof PluginError && error.code === "pi_extensions_missing")
      throw error;
    if (
      error instanceof Error &&
      error.message === "pi_package_extensions_missing"
    )
      throw new PluginError(
        "pi_extensions_missing",
        "The package contains no loadable Pi extension.",
      );
    throw failed();
  } finally {
    abort();
    clearTimeout(timer);
    await dockerCommand(["rm", "--force", name], 10_000);
  }
}
