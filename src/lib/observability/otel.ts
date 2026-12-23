import "server-only";
import { createHash } from "node:crypto";
import { getOtlpSettings, type OtelSettings } from "./settings";

export type OtlpAttributeValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { boolValue: boolean };

export type OtlpKeyValue = {
  key: string;
  value: OtlpAttributeValue;
};

export type OtelSpanInput = {
  traceId?: string | null;
  spanId?: string | null;
  parentSpanId?: string | null;
  eventName: string;
  domain: string;
  outcome?: string | null;
  workspaceId?: string | null;
  deploymentId?: string | null;
  agentId?: string | null;
  errorCode?: string | null;
  durationMs?: number | null;
  httpStatus?: number | null;
  rpcMethod?: string | null;
  toolName?: string | null;
  occurredAt?: Date | string | number;
};

export type OtelMetricsSnapshot = {
  mcpRequests: number;
  mcpErrors: number;
  mcpDurationMsSum: number;
  agentInputTokens: number;
  agentOutputTokens: number;
  agentCostMicros: number;
  approvalsPending: number;
  timestampMs?: number;
};

export type OtlpTracePayload = {
  resourceSpans: Array<{
    resource: { attributes: OtlpKeyValue[] };
    scopeSpans: Array<{
      scope: { name: string; version: string };
      spans: Array<{
        traceId: string;
        spanId: string;
        parentSpanId?: string;
        name: string;
        kind: number;
        startTimeUnixNano: string;
        endTimeUnixNano: string;
        attributes: OtlpKeyValue[];
        status: { code: 1 | 2; message?: string };
      }>;
    }>;
  }>;
};

export type OtlpMetricsPayload = {
  resourceMetrics: Array<{
    resource: { attributes: OtlpKeyValue[] };
    scopeMetrics: Array<{
      scope: { name: string; version: string };
      metrics: Array<{
        name: string;
        unit: string;
        sum?: {
          aggregationTemporality: number;
          isMonotonic: boolean;
          dataPoints: Array<{
            asInt?: string;
            asDouble?: number;
            startTimeUnixNano: string;
            timeUnixNano: string;
            attributes?: OtlpKeyValue[];
          }>;
        };
        gauge?: {
          dataPoints: Array<{
            asInt?: string;
            asDouble?: number;
            timeUnixNano: string;
            attributes?: OtlpKeyValue[];
          }>;
        };
      }>;
    }>;
  }>;
};

const SCOPE_NAME = "toolplane.observability";
const SCOPE_VERSION = "1.0.0";

export function normalizeTraceId(raw?: string | null): string {
  const cleaned = (raw ?? "").trim().toLowerCase().replaceAll("-", "");
  if (/^[0-9a-f]{32}$/.test(cleaned) && !/^0+$/.test(cleaned)) {
    return cleaned;
  }
  const seed = raw?.trim() || "toolplane-default-trace";
  return createHash("sha256").update(seed).digest("hex").slice(0, 32);
}

export function normalizeSpanId(raw?: string | null): string {
  const cleaned = (raw ?? "").trim().toLowerCase().replaceAll("-", "");
  if (/^[0-9a-f]{16}$/.test(cleaned) && !/^0+$/.test(cleaned)) {
    return cleaned;
  }
  const seed = raw?.trim() || "toolplane-default-span";
  return createHash("sha256").update(seed).digest("hex").slice(0, 16);
}

export function toUnixNanoString(value?: Date | string | number): string {
  let ms: number;
  if (value instanceof Date) ms = value.getTime();
  else if (typeof value === "number") ms = value;
  else if (typeof value === "string") ms = Date.parse(value);
  else ms = Date.now();
  if (!Number.isFinite(ms) || ms < 0) ms = Date.now();
  return (BigInt(Math.floor(ms)) * BigInt(1_000_000)).toString();
}

function kvString(key: string, val: string): OtlpKeyValue {
  return { key, value: { stringValue: val } };
}

function kvInt(key: string, val: number): OtlpKeyValue {
  return { key, value: { intValue: String(Math.round(val)) } };
}

function isErrorOutcome(outcome?: string | null): boolean {
  return outcome === "error" || outcome === "timeout" || outcome === "denied";
}

export function buildOtlpTracePayload(
  events: readonly OtelSpanInput[],
  serviceName = "toolplane",
): OtlpTracePayload {
  const spans = events.map((event) => {
    const endMs =
      event.occurredAt instanceof Date
        ? event.occurredAt.getTime()
        : typeof event.occurredAt === "number"
          ? event.occurredAt
          : typeof event.occurredAt === "string"
            ? Date.parse(event.occurredAt) || Date.now()
            : Date.now();
    const durationMs =
      typeof event.durationMs === "number" &&
      Number.isFinite(event.durationMs) &&
      event.durationMs >= 0
        ? event.durationMs
        : 0;
    const startMs = Math.max(0, endMs - durationMs);

    const attributes: OtlpKeyValue[] = [
      kvString("service.name", serviceName),
      kvString("toolplane.domain", event.domain),
      kvString("toolplane.event_name", event.eventName),
    ];
    if (event.workspaceId)
      attributes.push(kvString("toolplane.workspace_id", event.workspaceId));
    if (event.deploymentId)
      attributes.push(kvString("toolplane.deployment_id", event.deploymentId));
    if (event.agentId)
      attributes.push(kvString("toolplane.agent_id", event.agentId));
    if (event.outcome)
      attributes.push(kvString("toolplane.outcome", event.outcome));
    if (event.errorCode)
      attributes.push(kvString("toolplane.error_code", event.errorCode));
    if (
      typeof event.durationMs === "number" &&
      Number.isFinite(event.durationMs)
    )
      attributes.push(kvInt("toolplane.duration_ms", event.durationMs));
    if (
      typeof event.httpStatus === "number" &&
      Number.isFinite(event.httpStatus)
    )
      attributes.push(kvInt("http.response.status_code", event.httpStatus));
    if (event.rpcMethod)
      attributes.push(kvString("mcp.rpc_method", event.rpcMethod));
    if (event.toolName)
      attributes.push(kvString("mcp.tool_name", event.toolName));

    const parentSpanId = event.parentSpanId
      ? normalizeSpanId(event.parentSpanId)
      : undefined;

    const errored = isErrorOutcome(event.outcome);
    return {
      traceId: normalizeTraceId(event.traceId),
      spanId: normalizeSpanId(event.spanId),
      ...(parentSpanId ? { parentSpanId } : {}),
      name: event.eventName,
      kind: event.domain === "http" ? 2 : event.domain === "mcp" ? 3 : 1,
      startTimeUnixNano: toUnixNanoString(startMs),
      endTimeUnixNano: toUnixNanoString(endMs),
      attributes,
      status: errored
        ? {
            code: 2 as const,
            ...(event.errorCode ? { message: event.errorCode } : {}),
          }
        : { code: 1 as const },
    };
  });

  return {
    resourceSpans: [
      {
        resource: {
          attributes: [kvString("service.name", serviceName)],
        },
        scopeSpans: [
          {
            scope: { name: SCOPE_NAME, version: SCOPE_VERSION },
            spans,
          },
        ],
      },
    ],
  };
}

export function buildOtlpMetricsPayload(
  snapshot: OtelMetricsSnapshot,
  serviceName = "toolplane",
  startTimeMs = 0,
): OtlpMetricsPayload {
  const timeNano = toUnixNanoString(snapshot.timestampMs ?? Date.now());
  const startNano = toUnixNanoString(startTimeMs);

  return {
    resourceMetrics: [
      {
        resource: {
          attributes: [kvString("service.name", serviceName)],
        },
        scopeMetrics: [
          {
            scope: { name: SCOPE_NAME, version: SCOPE_VERSION },
            metrics: [
              {
                name: "toolplane.mcp.requests",
                unit: "{request}",
                sum: {
                  aggregationTemporality: 2,
                  isMonotonic: true,
                  dataPoints: [
                    {
                      asInt: String(
                        Math.max(0, Math.round(snapshot.mcpRequests)),
                      ),
                      startTimeUnixNano: startNano,
                      timeUnixNano: timeNano,
                    },
                  ],
                },
              },
              {
                name: "toolplane.mcp.errors",
                unit: "{error}",
                sum: {
                  aggregationTemporality: 2,
                  isMonotonic: true,
                  dataPoints: [
                    {
                      asInt: String(
                        Math.max(0, Math.round(snapshot.mcpErrors)),
                      ),
                      startTimeUnixNano: startNano,
                      timeUnixNano: timeNano,
                    },
                  ],
                },
              },
              {
                name: "toolplane.mcp.duration_ms",
                unit: "ms",
                sum: {
                  aggregationTemporality: 2,
                  isMonotonic: true,
                  dataPoints: [
                    {
                      asDouble: Math.max(0, snapshot.mcpDurationMsSum),
                      startTimeUnixNano: startNano,
                      timeUnixNano: timeNano,
                    },
                  ],
                },
              },
              {
                name: "toolplane.agent.tokens",
                unit: "{token}",
                sum: {
                  aggregationTemporality: 2,
                  isMonotonic: true,
                  dataPoints: [
                    {
                      asInt: String(
                        Math.max(0, Math.round(snapshot.agentInputTokens)),
                      ),
                      startTimeUnixNano: startNano,
                      timeUnixNano: timeNano,
                      attributes: [kvString("token.type", "input")],
                    },
                    {
                      asInt: String(
                        Math.max(0, Math.round(snapshot.agentOutputTokens)),
                      ),
                      startTimeUnixNano: startNano,
                      timeUnixNano: timeNano,
                      attributes: [kvString("token.type", "output")],
                    },
                  ],
                },
              },
              {
                name: "toolplane.agent.cost_micros",
                unit: "{micro_usd}",
                sum: {
                  aggregationTemporality: 2,
                  isMonotonic: true,
                  dataPoints: [
                    {
                      asInt: String(
                        Math.max(0, Math.round(snapshot.agentCostMicros)),
                      ),
                      startTimeUnixNano: startNano,
                      timeUnixNano: timeNano,
                    },
                  ],
                },
              },
              {
                name: "toolplane.approvals.pending",
                unit: "{approval}",
                gauge: {
                  dataPoints: [
                    {
                      asInt: String(
                        Math.max(0, Math.round(snapshot.approvalsPending)),
                      ),
                      timeUnixNano: timeNano,
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

export type OtlpExporterStats = {
  queueLength: number;
  dropped: number;
  exportedSpans: number;
  exportedMetrics: number;
  lastFlushAt: string | null;
  lastError: string | null;
};

export type OtlpTransport = (
  url: string,
  init: {
    method: "POST";
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number }>;

const defaultTransport: OtlpTransport = async (url, init) => {
  const res = await fetch(url, init);
  return { ok: res.ok, status: res.status };
};

export class OtlpExporter {
  private readonly queue: OtelSpanInput[] = [];
  private readonly startedAtMs = Date.now();
  private timer: ReturnType<typeof setInterval> | undefined;
  private flushing: Promise<void> | undefined;

  private metrics: OtelMetricsSnapshot = {
    mcpRequests: 0,
    mcpErrors: 0,
    mcpDurationMsSum: 0,
    agentInputTokens: 0,
    agentOutputTokens: 0,
    agentCostMicros: 0,
    approvalsPending: 0,
  };

  dropped = 0;
  exportedSpans = 0;
  exportedMetrics = 0;
  lastFlushAt: string | null = null;
  lastError: string | null = null;

  constructor(
    private readonly options: {
      maxQueueSize?: number;
      maxBatchSize?: number;
      flushIntervalMs?: number;
      transport?: OtlpTransport;
      onDrop?: () => void;
    } = {},
  ) {}

  get maxQueueSize(): number {
    return this.options.maxQueueSize ?? 1000;
  }

  get maxBatchSize(): number {
    return this.options.maxBatchSize ?? 100;
  }

  get flushIntervalMs(): number {
    return this.options.flushIntervalMs ?? 5000;
  }

  enqueue(span: OtelSpanInput): void {
    const cap = this.maxQueueSize;
    if (cap <= 0) {
      this.dropped += 1;
      this.options.onDrop?.();
      return;
    }
    while (this.queue.length >= cap) {
      this.queue.shift();
      this.dropped += 1;
      this.options.onDrop?.();
    }
    this.queue.push(span);
  }

  recordMcpRequest(input: {
    outcome?: string | null;
    durationMs?: number | null;
  }) {
    this.metrics.mcpRequests += 1;
    if (isErrorOutcome(input.outcome)) {
      this.metrics.mcpErrors += 1;
    }
    if (
      typeof input.durationMs === "number" &&
      Number.isFinite(input.durationMs) &&
      input.durationMs > 0
    ) {
      this.metrics.mcpDurationMsSum += input.durationMs;
    }
  }

  recordAgentUsage(input: {
    inputTokens?: number;
    outputTokens?: number;
    costMicros?: number;
  }) {
    if (input.inputTokens && input.inputTokens > 0) {
      this.metrics.agentInputTokens += input.inputTokens;
    }
    if (input.outputTokens && input.outputTokens > 0) {
      this.metrics.agentOutputTokens += input.outputTokens;
    }
    if (input.costMicros && input.costMicros > 0) {
      this.metrics.agentCostMicros += input.costMicros;
    }
  }

  setPendingApprovals(count: number) {
    if (Number.isFinite(count) && count >= 0) {
      this.metrics.approvalsPending = Math.round(count);
    }
  }

  getMetricsSnapshot(): OtelMetricsSnapshot {
    return { ...this.metrics, timestampMs: Date.now() };
  }

  getStats(): OtlpExporterStats {
    return {
      queueLength: this.queue.length,
      dropped: this.dropped,
      exportedSpans: this.exportedSpans,
      exportedMetrics: this.exportedMetrics,
      lastFlushAt: this.lastFlushAt,
      lastError: this.lastError,
    };
  }

  start(resolveSettings: () => Promise<OtelSettings>): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void resolveSettings()
        .then((settings) => this.flush(settings))
        .catch(() => undefined);
    }, this.flushIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async flush(settings: OtelSettings): Promise<{
    flushedSpans: number;
    flushedMetrics: boolean;
    error?: string;
  }> {
    const endpoint = settings.endpoint;
    if (!settings.enabled || !endpoint) {
      return { flushedSpans: 0, flushedMetrics: false };
    }
    if (this.flushing) {
      await this.flushing;
      return { flushedSpans: 0, flushedMetrics: false };
    }

    let flushedSpans = 0;
    let flushedMetrics = false;
    let flushError: string | undefined;

    const run = async () => {
      const transport = this.options.transport ?? defaultTransport;
      const base = endpoint.replace(/\/+$/, "");
      const headers = {
        ...settings.headers,
        "content-type": "application/json",
      };

      if (settings.exportTraces && this.queue.length > 0) {
        const batch = this.queue.splice(
          0,
          Math.min(this.maxBatchSize, settings.maxBatchSize),
        );
        const payload = buildOtlpTracePayload(batch, settings.serviceName);
        try {
          const res = await transport(`${base}/v1/traces`, {
            method: "POST",
            headers,
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(5000),
          });
          if (!res.ok) {
            throw new Error(`OTLP trace export failed with HTTP ${res.status}`);
          }
          flushedSpans = batch.length;
          this.exportedSpans += batch.length;
          this.lastFlushAt = new Date().toISOString();
          this.lastError = null;
        } catch (err) {
          flushError = err instanceof Error ? err.message : String(err);
          this.lastError = flushError;
          // Requeue at the front up to maxQueueSize so transient failures are retried without unbounded growth.
          const space = Math.max(0, this.maxQueueSize - this.queue.length);
          const keep = batch.slice(0, space);
          const droppedNow = batch.length - keep.length;
          if (keep.length > 0) this.queue.unshift(...keep);
          if (droppedNow > 0) {
            this.dropped += droppedNow;
            for (let i = 0; i < droppedNow; i++) this.options.onDrop?.();
          }
        }
      }

      if (settings.exportMetrics) {
        const payload = buildOtlpMetricsPayload(
          this.getMetricsSnapshot(),
          settings.serviceName,
          this.startedAtMs,
        );
        try {
          const res = await transport(`${base}/v1/metrics`, {
            method: "POST",
            headers,
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(5000),
          });
          if (!res.ok) {
            throw new Error(
              `OTLP metrics export failed with HTTP ${res.status}`,
            );
          }
          flushedMetrics = true;
          this.exportedMetrics += 1;
          this.lastFlushAt = new Date().toISOString();
          if (!flushError) this.lastError = null;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          flushError = flushError ?? msg;
          this.lastError = flushError;
        }
      }
    };

    this.flushing = run().finally(() => {
      this.flushing = undefined;
    });
    await this.flushing;
    return {
      flushedSpans,
      flushedMetrics,
      ...(flushError ? { error: flushError } : {}),
    };
  }
}

const g = globalThis as typeof globalThis & {
  __toolplaneOtelExporter?: OtlpExporter;
  __toolplaneOtelDropCounter?: () => void;
};

export function setOtelDropReporter(fn: () => void): void {
  g.__toolplaneOtelDropCounter = fn;
}

export function getOtlpExporter(): OtlpExporter {
  if (!g.__toolplaneOtelExporter) {
    g.__toolplaneOtelExporter = new OtlpExporter({
      maxQueueSize: 1000,
      maxBatchSize: 100,
      flushIntervalMs: 5000,
      onDrop: () => g.__toolplaneOtelDropCounter?.(),
    });
    if (process.env.NODE_ENV !== "test") {
      g.__toolplaneOtelExporter.start(getOtlpSettings);
    }
  }
  return g.__toolplaneOtelExporter;
}

export async function enqueueOtlpLogSpan(span: OtelSpanInput): Promise<void> {
  const settings = await getOtlpSettings().catch(() => null);
  if (!settings?.enabled || !settings.endpoint) return;
  const exporter = getOtlpExporter();
  if (
    span.domain === "mcp" &&
    ["gateway.request", "mcp.rpc"].includes(span.eventName)
  ) {
    exporter.recordMcpRequest({
      outcome: span.outcome,
      durationMs: span.durationMs,
    });
  }
  exporter.enqueue(span);
}

export async function flushOtlpNow(): Promise<{
  flushedSpans: number;
  flushedMetrics: boolean;
  error?: string;
}> {
  const settings = await getOtlpSettings();
  return getOtlpExporter().flush(settings);
}
