import "server-only";
import {
  createServer,
  request,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { connect, isIP, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { addresses } from "@/lib/a2a/remote-network";
import { db } from "@/lib/db";
import {
  assertRuntimeOwner,
  runtimeCanOperate,
} from "@/lib/runtime/ownership-state";
import {
  isVmAddress,
  storedVmAllocation,
  vmProxyPort,
  vmSubnet,
  type EgressPolicy,
} from "./config";

// Next instrumentation and route handlers may have separate module instances.
type VmProxy = {
  server?: Server;
  starting?: Promise<void>;
  sockets: Set<Socket>;
  policies: Map<string, { expires: number; policy: Promise<EgressPolicy> }>;
};
const globals = globalThis as typeof globalThis & { __vmProxy?: VmProxy };
globals.__vmProxy ??= { sockets: new Set(), policies: new Map() };
const state: VmProxy = globals.__vmProxy;

export function vmProxyAvailable() {
  return runtimeCanOperate() && state.server?.listening === true;
}
export function invalidateVmProxy(ip: string) {
  state.policies.delete(ip);
  // Existing CONNECT streams must observe edits too. Closing the client also closes upstream.
  for (const socket of state.sockets)
    if (socket.remoteAddress === ip) socket.destroy();
}
async function sourcePolicy(ip: string): Promise<EgressPolicy> {
  const rows = await db.sandboxSshServer.findMany({
    where: {
      host: ip,
      sandbox: { kind: "vm", deployment: { status: { not: "deleting" } } },
    },
    select: { sandbox: { select: { config: true } } },
    take: 2,
  });
  if (rows.length !== 1) throw new Error("Forbidden");
  const config = rows[0].sandbox.config;
  const vm = storedVmAllocation.parse(
    config && typeof config === "object" && !Array.isArray(config)
      ? config.vm
      : null,
  );
  if (vm.ip !== ip || vm.egressPending) throw new Error("Forbidden");
  return vm.egress ?? { mode: "all", hosts: [] };
}
async function destination(req: IncomingMessage, url: URL) {
  const ip = req.socket.remoteAddress;
  if (
    !vmProxyAvailable() ||
    !ip ||
    !isVmAddress(ip) ||
    url.protocol !== "http:" ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error("Forbidden");
  let entry = state.policies.get(ip);
  if (!entry || entry.expires <= Date.now()) {
    entry = { expires: Date.now() + 15_000, policy: sourcePolicy(ip) };
    state.policies.set(ip, entry);
  }
  let policy: EgressPolicy;
  try {
    policy = await entry.policy;
  } catch (error) {
    if (state.policies.get(ip) === entry) state.policies.delete(ip);
    throw error;
  }
  const host = url.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .toLowerCase();
  if (policy.mode !== "all") {
    if (isIP(host)) throw new Error("Forbidden");
    // Allowlist entries are exact unless wildcarded; a blocked site also blocks
    // its subdomains, as in Grok Bot's blocked-sites policy.
    const listed = policy.hosts.some((pattern) =>
      pattern.startsWith("*.")
        ? host.endsWith(pattern.slice(1))
        : host === pattern ||
          (policy.mode === "blocklist" && host.endsWith(`.${pattern}`)),
    );
    if (listed !== (policy.mode === "allowlist")) throw new Error("Forbidden");
  }
  // Resolve once, reject mixed public/private answers and connect to the exact vetted IP.
  const resolved = await addresses(host, AbortSignal.timeout(10_000));
  if (
    resolved.address === "168.63.129.16" ||
    req.socket.destroyed ||
    state.policies.get(ip) !== entry ||
    !vmProxyAvailable()
  )
    throw new Error("Forbidden");
  return resolved.address;
}
function endToEndHeaders(headers: IncomingHttpHeaders) {
  const copy = { ...headers };
  for (const key of [
    ...(headers.connection ?? "").split(","),
    "connection",
    "keep-alive",
    "proxy-connection",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
  ])
    delete copy[key.trim().toLowerCase()];
  return copy;
}
async function forward(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "");
  const hostname = await destination(req, url);
  const upstream = request(
    {
      hostname,
      port: Number(url.port || 80),
      path: `${url.pathname}${url.search}`,
      method: req.method,
      headers: { ...endToEndHeaders(req.headers), host: url.host },
      agent: false,
    },
    (reply) => {
      res.writeHead(reply.statusCode ?? 502, endToEndHeaders(reply.headers));
      reply.on("error", () => res.destroy());
      reply.pipe(res);
    },
  );
  upstream.setTimeout(120_000, () => upstream.destroy());
  upstream.on("error", () => {
    if (res.headersSent) res.destroy();
    else res.writeHead(502).end();
  });
  res.on("close", () => upstream.destroy());
  req.on("error", () => upstream.destroy());
  req.pipe(upstream);
}
async function tunnel(req: IncomingMessage, socket: Duplex, head: Buffer) {
  const authority = req.url ?? "";
  if (!/^(?:\[[\da-fA-F:]+\]|[a-zA-Z0-9.-]+):[0-9]{1,5}$/.test(authority))
    throw new Error("Forbidden");
  const url = new URL(`http://${authority}`);
  const host = await destination(req, url);
  const port = Number(authority.slice(authority.lastIndexOf(":") + 1));
  if (!port || socket.destroyed) throw new Error("Forbidden");
  const upstream = connect({ host, port });
  socket.once("close", () => upstream.destroy());
  upstream.once("close", () => socket.destroy());
  upstream.once("error", () => socket.destroy());
  upstream.setTimeout(120_000, () => upstream.destroy());
  upstream.once("connect", () => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
}
export async function startVmProxy() {
  assertRuntimeOwner();
  if (state.server?.listening || state.starting) return state.starting;
  const server = createServer(
    { maxHeaderSize: 16_384, headersTimeout: 15_000, requestTimeout: 120_000 },
    (req, res) => {
      void forward(req, res).catch(() =>
        res.writeHead(403, { connection: "close" }).end(),
      );
    },
  );
  state.server = server;
  server.maxConnections = 1024;
  server.on("connection", (socket) => {
    if (!socket.remoteAddress || !isVmAddress(socket.remoteAddress)) {
      socket.destroy();
      return;
    }
    state.sockets.add(socket);
    socket.once("close", () => state.sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  });
  server.on("connect", (req, socket, head) => {
    void tunnel(req, socket, head).catch(() =>
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"),
    );
  });
  const { promise, resolve } = Promise.withResolvers<void>();
  state.starting = promise.finally(() => {
    state.starting = undefined;
  });
  server.once("error", () => {
    server.close();
    resolve();
  });
  try {
    server.listen(vmProxyPort(), vmSubnet().gateway, resolve);
  } catch {
    server.close();
    resolve();
  }
  await state.starting;
}
export function stopVmProxy() {
  state.server?.close();
  state.server = undefined;
  for (const socket of state.sockets) socket.destroy();
  state.policies.clear();
}
