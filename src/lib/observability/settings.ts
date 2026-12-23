import "server-only";
import { z } from "zod";
import { db } from "@/lib/db";

export const LOG_SETTINGS_KEY = "observability.settings";
export const OTEL_SETTINGS_KEY = "observability.otel";

export const otelSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  endpoint: z.string().trim().url().max(500).optional(),
  headers: z.record(z.string().max(128), z.string().max(2048)).default({}),
  serviceName: z.string().trim().min(1).max(120).default("toolplane"),
  exportTraces: z.boolean().default(true),
  exportMetrics: z.boolean().default(true),
  flushIntervalMs: z.number().int().min(500).max(60_000).default(5000),
  maxBatchSize: z.number().int().min(1).max(500).default(100),
  maxQueueSize: z.number().int().min(10).max(10_000).default(1000),
});
export type OtelSettings = z.infer<typeof otelSettingsSchema>;

export function parseOtlpHeadersEnv(
  raw: string | undefined,
): Record<string, string> {
  if (!raw?.trim()) return {};
  const result: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key && key.length <= 128 && val.length <= 2048) {
      result[key] = val;
    }
  }
  return result;
}

export function envOtlpSettings(): OtelSettings {
  const endpointRaw = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  const endpoint = endpointRaw ? endpointRaw.replace(/\/+$/, "") : undefined;
  const enabledEnv = process.env.OTEL_EXPORT_ENABLED?.trim().toLowerCase();
  const enabled =
    enabledEnv === "true" || enabledEnv === "1"
      ? Boolean(endpoint)
      : enabledEnv === "false" || enabledEnv === "0"
        ? false
        : Boolean(endpoint);
  const parsed = otelSettingsSchema.safeParse({
    enabled,
    ...(endpoint ? { endpoint } : {}),
    headers: parseOtlpHeadersEnv(process.env.OTEL_EXPORTER_OTLP_HEADERS),
    serviceName: process.env.OTEL_SERVICE_NAME?.trim() || "toolplane",
  });
  return parsed.success ? parsed.data : otelSettingsSchema.parse({});
}

let cachedOtlp: { value: OtelSettings; until: number } | undefined;
let loadingOtlp: Promise<OtelSettings> | undefined;

export function invalidateOtlpSettings() {
  cachedOtlp = undefined;
}

export async function getOtlpSettings(): Promise<OtelSettings> {
  if (cachedOtlp && cachedOtlp.until > Date.now()) return cachedOtlp.value;
  loadingOtlp ??= (async () => {
    try {
      const row = await db.systemSetting.findUnique({
        where: { key: OTEL_SETTINGS_KEY },
      });
      if (!row?.value) {
        const envValue = envOtlpSettings();
        cachedOtlp = { value: envValue, until: Date.now() + 10_000 };
        return envValue;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(row.value);
      } catch {
        raw = {};
      }
      const parsed = otelSettingsSchema.safeParse(raw);
      const value = parsed.success ? parsed.data : envOtlpSettings();
      cachedOtlp = { value, until: Date.now() + 10_000 };
      return value;
    } catch {
      return envOtlpSettings();
    }
  })().finally(() => {
    loadingOtlp = undefined;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      loadingOtlp,
      new Promise<OtelSettings>((resolve) => {
        timer = setTimeout(() => resolve(envOtlpSettings()), 300);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function maskOtlpHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.keys(headers).map((key) => [key, "[CONFIGURED]"]),
  );
}
export const logSettingsSchema = z.object({
  eventDays: z.number().int().min(1).max(365).default(30),
  detailDays: z.number().int().min(1).max(30).default(30),
  auditDays: z.number().int().min(30).max(3650).default(180),
  captures: z
    .array(
      z.object({
        field: z.enum(["workspaceId", "deploymentId", "agentId"]),
        id: z.string().min(1).max(200),
        expiresAt: z.string().datetime(),
        includeAgentContent: z.boolean().optional(),
      }),
    )
    .max(20)
    .default([]),
});
export type LogSettings = z.infer<typeof logSettingsSchema>;
let cached: { value: LogSettings; until: number } | undefined;
let loading: Promise<LogSettings> | undefined;
export function invalidateLogSettings() {
  cached = undefined;
}
export async function getLogSettings(): Promise<LogSettings> {
  if (cached && cached.until > Date.now()) return cached.value;
  loading ??= (async () => {
    const row = await db.systemSetting.findUnique({
      where: { key: LOG_SETTINGS_KEY },
    });
    let raw: unknown;
    try {
      raw = JSON.parse(row?.value ?? "{}");
    } catch {
      raw = {};
    }
    const parsed = logSettingsSchema.safeParse(raw);
    const value = parsed.success ? parsed.data : logSettingsSchema.parse({});
    cached = { value, until: Date.now() + 10_000 };
    return value;
  })().finally(() => {
    loading = undefined;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      loading,
      new Promise<LogSettings>((resolve) => {
        timer = setTimeout(() => resolve(logSettingsSchema.parse({})), 300);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
