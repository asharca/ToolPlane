import "server-only";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { addresses } from "@/lib/a2a/remote-network";
import { resolvePrivateHostsSettings } from "@/lib/admin/settings";
import {
  normalizeRemoteMcpHostname,
  parseRemoteMcpPrivateHosts,
  type PrivateHostsPolicy,
} from "../../../scripts/remote-mcp-private-hosts.mjs";

const MAX_OIDC_RESPONSE_BYTES = 256 * 1024;
const OIDC_HTTP_TIMEOUT_MS = 8_000;

export function buildOidcPrivateHostsPolicy(
  issuerHost: string,
  basePolicy: PrivateHostsPolicy | null = null,
): PrivateHostsPolicy {
  const hosts = new Set(basePolicy?.hosts ?? []);
  const suffixes = new Set(basePolicy?.suffixes ?? []);
  const ips = new Set(basePolicy?.ips ?? []);
  const normalized = normalizeRemoteMcpHostname(issuerHost);
  if (
    normalized &&
    !isIP(normalized) &&
    normalized !== "localhost" &&
    !normalized.endsWith(".localhost") &&
    !normalized.endsWith(".local")
  ) {
    hosts.add(normalized);
  }
  const entries = [
    ...hosts,
    ...[...suffixes].map((suffix) => `*.${suffix}`),
    ...ips,
  ];
  return {
    value: entries.join(","),
    hosts,
    suffixes,
    ips,
  };
}

export async function resolveOidcPrivateHostsPolicy(
  issuerHost: string,
): Promise<PrivateHostsPolicy> {
  let basePolicy: PrivateHostsPolicy | null = null;
  try {
    const setting = await resolvePrivateHostsSettings();
    basePolicy = parseRemoteMcpPrivateHosts(setting.value);
  } catch {
    basePolicy = null;
  }
  return buildOidcPrivateHostsPolicy(issuerHost, basePolicy);
}

function checkedOidcEndpointUrl(target: string, allowHttp: boolean): URL {
  if (
    typeof target !== "string" ||
    target.length > 4096 ||
    /[\s\\]/u.test(target)
  ) {
    throw new Error("OIDC_INVALID_ENDPOINT_URL");
  }
  const url = new URL(target);
  if (
    url.username ||
    url.password ||
    url.hash ||
    !(url.protocol === "https:" || (allowHttp && url.protocol === "http:"))
  ) {
    throw new Error("OIDC_INVALID_ENDPOINT_URL");
  }
  return url;
}

export async function oidcHttpRequest(
  target: string,
  options: {
    issuerHost: string;
    allowHttp?: boolean;
    method?: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
): Promise<{ status: number; data: Record<string, unknown> }> {
  const allowHttp = options.allowHttp ?? false;
  const url = checkedOidcEndpointUrl(target, allowHttp);
  const timeout = AbortSignal.timeout(OIDC_HTTP_TIMEOUT_MS);
  const signal = options.signal
    ? AbortSignal.any([timeout, options.signal])
    : timeout;
  const privateHosts = await resolveOidcPrivateHostsPolicy(options.issuerHost);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const pinned = await addresses(host, signal, privateHosts);
  signal.throwIfAborted();

  const method =
    options.method ?? (options.body === undefined ? "GET" : "POST");
  const headers: Record<string, string | number> = {
    accept: "application/json",
    "accept-encoding": "identity",
    ...options.headers,
  };
  if (options.body !== undefined) {
    headers["content-length"] = Buffer.byteLength(options.body);
  }

  const { promise, resolve, reject } = Promise.withResolvers<IncomingMessage>();
  const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(
    url,
    {
      method,
      signal,
      agent: false,
      maxHeaderSize: 16_384,
      headers,
      family: pinned.family,
      lookup: (_hostname, lookupOpts, cb) => {
        if (lookupOpts.all) cb(null, [pinned]);
        else cb(null, pinned.address, pinned.family);
      },
    },
    resolve,
  );
  req.once("error", reject);
  req.end(options.body);

  const response = await promise;
  const status = response.statusCode ?? 0;
  let data: Record<string, unknown> = {};
  try {
    if (status >= 200 && status < 300) {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        if (size > MAX_OIDC_RESPONSE_BYTES) {
          throw new Error("OIDC_RESPONSE_TOO_LARGE");
        }
        chunks.push(chunk);
      }
      if (!response.complete) {
        throw new Error("OIDC_INCOMPLETE_RESPONSE");
      }
      if (size > 0) {
        const parsed: unknown = JSON.parse(
          Buffer.concat(chunks, size).toString("utf8"),
        );
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          data = parsed as Record<string, unknown>;
        }
      }
    }
    return { status, data };
  } finally {
    response.destroy();
  }
}
