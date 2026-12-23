import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const DAEMON_AUTH_HEADER = "x-toolplane-daemon-auth";
export const DAEMON_TS_HEADER = "x-toolplane-daemon-ts";
const MAX_CLOCK_SKEW_MS = 60_000;

export function getDaemonAuthSecret(): string {
  const secret =
    process.env.TOOLPLANE_RUNTIME_DAEMON_SECRET ||
    process.env.AUTH_SECRET ||
    (process.env.NODE_ENV === "test" ? "test-daemon-secret" : "");
  if (!secret) {
    throw new Error(
      "AUTH_SECRET or TOOLPLANE_RUNTIME_DAEMON_SECRET must be configured for daemon IPC.",
    );
  }
  return secret;
}

function deriveDaemonSigningKey(secret: string): Buffer {
  return createHash("sha256")
    .update(`toolplane-runtime-daemon-v1:${secret}`)
    .digest();
}

export function computeDaemonSignature(input: {
  method: string;
  path: string;
  timestampMs: number;
  body?: string;
  secret?: string;
}): string {
  const key = deriveDaemonSigningKey(input.secret ?? getDaemonAuthSecret());
  const bodyHash = createHash("sha256")
    .update(input.body ?? "")
    .digest("hex");
  const canonical = `${input.timestampMs}.${input.method.toUpperCase()}.${input.path}.${bodyHash}`;
  return `v1=${createHmac("sha256", key).update(canonical).digest("hex")}`;
}

export function buildDaemonAuthHeaders(input: {
  method: string;
  path: string;
  body?: string;
  timestampMs?: number;
  secret?: string;
}): Record<string, string> {
  const timestampMs = input.timestampMs ?? Date.now();
  return {
    [DAEMON_TS_HEADER]: String(timestampMs),
    [DAEMON_AUTH_HEADER]: computeDaemonSignature({
      method: input.method,
      path: input.path,
      timestampMs,
      body: input.body,
      secret: input.secret,
    }),
  };
}

export function verifyDaemonAuthHeaders(input: {
  method: string;
  path: string;
  body?: string;
  authHeader: string | null | undefined;
  tsHeader: string | null | undefined;
  nowMs?: number;
  secret?: string;
}): boolean {
  if (!input.authHeader || !input.tsHeader) return false;
  if (!/^\d{10,16}$/.test(input.tsHeader.trim())) return false;
  const timestampMs = Number(input.tsHeader.trim());
  const nowMs = input.nowMs ?? Date.now();
  if (
    !Number.isFinite(timestampMs) ||
    Math.abs(nowMs - timestampMs) > MAX_CLOCK_SKEW_MS
  ) {
    return false;
  }
  let expected: string;
  try {
    expected = computeDaemonSignature({
      method: input.method,
      path: input.path,
      timestampMs,
      body: input.body,
      secret: input.secret,
    });
  } catch {
    return false;
  }
  const actualBuf = Buffer.from(input.authHeader.trim(), "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}
