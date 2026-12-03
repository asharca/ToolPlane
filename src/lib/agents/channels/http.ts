import { getTransportSettings } from "@/lib/admin/transport-settings";
import {
  DEFAULT_TRANSPORT_POLICY,
  type TransportPolicy,
} from "@/lib/transport-policy";
const PLATFORM_DOMAINS = [
  "telegram.org",
  "qq.com",
  "weixin.qq.com",
  "qpic.cn",
  "gtimg.cn",
  "qqbot.cn",
  "discord.com",
  "discord.gg",
  "discordapp.com",
  "discordapp.net",
  "slack.com",
  "slack-edge.com",
  "slack-files.com",
  "slack-msgs.com",
  "feishu.cn",
  "larksuite.com",
  "feishucdn.com",
];
export const MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024;
/** Platform 429 policy: retry twice, honoring the server's wait up to 30 s each. */
export const RATE_LIMIT_RETRIES = 2;
const MAX_RATE_LIMIT_WAIT_MS = 30_000;
const DEFAULT_RATE_LIMIT_WAIT_MS = 1_000;

/** Wait requested by a 429: `Retry-After` (seconds or HTTP date), else JSON `retry_after` seconds. */
export function rateLimitWaitMs(
  retryAfter: string | null,
  body?: unknown,
): number {
  const header = retryAfter?.trim();
  let ms = header
    ? Number.isFinite(Number(header))
      ? Number(header) * 1000
      : Date.parse(header) - Date.now()
    : Number.NaN;
  if (Number.isNaN(ms) && body && typeof body === "object") {
    const json = body as {
      retry_after?: unknown;
      parameters?: { retry_after?: unknown };
    };
    const seconds = json.retry_after ?? json.parameters?.retry_after;
    if (typeof seconds === "number") ms = seconds * 1000;
  }
  if (Number.isNaN(ms)) ms = DEFAULT_RATE_LIMIT_WAIT_MS;
  return Math.min(Math.max(ms, 0), MAX_RATE_LIMIT_WAIT_MS);
}

export function waitForRateLimit(
  ms: number,
  signal?: AbortSignal | null,
): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  if (signal?.aborted) {
    reject(signal.reason);
    return promise;
  }
  const onAbort = () => {
    clearTimeout(timer);
    reject(signal?.reason);
  };
  const timer = setTimeout(() => {
    signal?.removeEventListener("abort", onAbort);
    resolve();
  }, ms);
  signal?.addEventListener("abort", onAbort, { once: true });
  return promise;
}

export function sanitizeRemoteUrl(
  raw: string,
  websocket = false,
  policy: Pick<TransportPolicy, "allowHttp"> = DEFAULT_TRANSPORT_POLICY,
): string {
  const url = new URL(raw);
  if (
    (url.protocol !== (websocket ? "wss:" : "https:") &&
      !(policy.allowHttp && url.protocol === (websocket ? "ws:" : "http:"))) ||
    url.username ||
    url.password ||
    url.port ||
    !PLATFORM_DOMAINS.some(
      (host) => url.hostname === host || url.hostname.endsWith(`.${host}`),
    )
  ) {
    throw new Error("Channel URL must use a trusted platform host over TLS.");
  }
  return url.toString();
}

export async function channelFetch(
  input: string | URL,
  init: RequestInit = {},
): Promise<Response> {
  const policy = await getTransportSettings();
  let url = sanitizeRemoteUrl(String(input), false, policy);
  const headers = new Headers(init.headers);
  // Streams cannot be sent twice, so only buffered bodies are retried after a 429.
  const replayable =
    init.body == null ||
    typeof init.body === "string" ||
    init.body instanceof URLSearchParams ||
    init.body instanceof Blob ||
    init.body instanceof FormData ||
    init.body instanceof ArrayBuffer ||
    ArrayBuffer.isView(init.body);
  let signal: AbortSignal | undefined;
  let retries = 0;
  for (let hop = 0; hop < 5; ) {
    signal ??= AbortSignal.any([
      AbortSignal.timeout(60_000),
      ...(init.signal ? [init.signal] : []),
    ]);
    const response = await globalThis.fetch(url, {
      ...init,
      headers,
      signal,
      redirect: "manual",
    });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location !== null) {
      await response.body?.cancel();
      const next = sanitizeRemoteUrl(
        new URL(location, url).toString(),
        false,
        policy,
      );
      if (new URL(url).origin !== new URL(next).origin) {
        if (init.body)
          throw new Error(
            "Cross-origin channel redirects cannot forward request bodies.",
          );
        headers.delete("authorization");
      }
      url = next;
      hop += 1;
      continue;
    }
    if (response.status === 429 && retries < RATE_LIMIT_RETRIES && replayable) {
      const retryAfter = response.headers.get("retry-after");
      const body: unknown = await response.json().catch(() => undefined);
      await waitForRateLimit(rateLimitWaitMs(retryAfter, body), init.signal);
      retries += 1;
      signal = undefined;
      continue;
    }
    if (Number(response.headers.get("content-length")) > MAX_FILE_SIZE_BYTES) {
      await response.body?.cancel();
      throw new Error("Channel response exceeds the file size limit.");
    }
    if (!response.body) return response;
    let bytes = 0;
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > MAX_FILE_SIZE_BYTES)
            throw new Error("Channel response exceeds the file size limit.");
          controller.enqueue(chunk);
        },
      }),
    );
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
  throw new Error("Channel request has too many redirects.");
}
