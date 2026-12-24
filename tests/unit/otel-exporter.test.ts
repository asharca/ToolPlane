// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildOtlpMetricsPayload,
  buildOtlpTracePayload,
  normalizeSpanId,
  normalizeTraceId,
  OtlpExporter,
  toUnixNanoString,
} from "@/lib/observability/otel";
import {
  envOtlpSettings,
  maskOtlpHeaders,
  otelSettingsSchema,
  parseOtlpHeadersEnv,
} from "@/lib/observability/settings";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("OTLP exporter & payload builders", () => {
  it("normalizes W3C 32-hex traceId and 16-hex spanId", () => {
    const validTrace = "0af7651916cd43dd8448eb211c80319c";
    const validSpan = "b7ad6b7169203331";
    expect(normalizeTraceId(validTrace)).toBe(validTrace);
    expect(normalizeSpanId(validSpan)).toBe(validSpan);

    const uuidTrace = normalizeTraceId("550e8400-e29b-41d4-a716-446655440000");
    expect(uuidTrace).toMatch(/^[0-9a-f]{32}$/);

    const fallbackTrace = normalizeTraceId("not-a-hex-id");
    expect(fallbackTrace).toMatch(/^[0-9a-f]{32}$/);
    expect(normalizeTraceId("not-a-hex-id")).toBe(fallbackTrace);

    const fallbackSpan = normalizeSpanId("short");
    expect(fallbackSpan).toMatch(/^[0-9a-f]{16}$/);
  });

  it("builds ExportTraceServiceRequest with nanosecond timestamps, status codes, and sanitized attributes", () => {
    const occurredAt = new Date("2026-12-23T12:00:01.500Z");
    const payload = buildOtlpTracePayload(
      [
        {
          traceId: "0af7651916cd43dd8448eb211c80319c",
          spanId: "b7ad6b7169203331",
          parentSpanId: "00f067aa0ba902b7",
          eventName: "gateway.request",
          domain: "mcp",
          outcome: "error",
          workspaceId: "ws_123",
          deploymentId: "dep_456",
          errorCode: "TOOL_GOVERNANCE_BLOCKED",
          durationMs: 250,
          httpStatus: 403,
          rpcMethod: "tools/call",
          toolName: "delete_file",
          occurredAt,
        },
      ],
      "toolplane-prod",
    );

    expect(payload.resourceSpans).toHaveLength(1);
    expect(payload.resourceSpans[0].resource.attributes).toEqual([
      { key: "service.name", value: { stringValue: "toolplane-prod" } },
    ]);
    const span = payload.resourceSpans[0].scopeSpans[0].spans[0];
    expect(span.traceId).toBe("0af7651916cd43dd8448eb211c80319c");
    expect(span.spanId).toBe("b7ad6b7169203331");
    expect(span.parentSpanId).toBe("00f067aa0ba902b7");
    expect(span.name).toBe("gateway.request");
    expect(span.status).toEqual({
      code: 2,
      message: "TOOL_GOVERNANCE_BLOCKED",
    });
    expect(span.endTimeUnixNano).toBe(toUnixNanoString(occurredAt));
    expect(span.startTimeUnixNano).toBe(
      toUnixNanoString(occurredAt.getTime() - 250),
    );
    expect(span.attributes).toEqual(
      expect.arrayContaining([
        { key: "service.name", value: { stringValue: "toolplane-prod" } },
        { key: "toolplane.domain", value: { stringValue: "mcp" } },
        {
          key: "toolplane.event_name",
          value: { stringValue: "gateway.request" },
        },
        { key: "toolplane.workspace_id", value: { stringValue: "ws_123" } },
        { key: "toolplane.outcome", value: { stringValue: "error" } },
        {
          key: "toolplane.error_code",
          value: { stringValue: "TOOL_GOVERNANCE_BLOCKED" },
        },
        { key: "toolplane.duration_ms", value: { intValue: "250" } },
      ]),
    );
  });

  it("builds ExportMetricsServiceRequest with all required ToolPlane metrics", () => {
    const payload = buildOtlpMetricsPayload(
      {
        mcpRequests: 42,
        mcpErrors: 3,
        mcpDurationMsSum: 1250.5,
        agentInputTokens: 1500,
        agentOutputTokens: 350,
        agentCostMicros: 9200,
        approvalsPending: 4,
        timestampMs: 1_700_000_000_000,
      },
      "toolplane",
      1_699_999_000_000,
    );

    const metrics = payload.resourceMetrics[0].scopeMetrics[0].metrics;
    const names = metrics.map((m) => m.name);
    expect(names).toEqual([
      "toolplane.mcp.requests",
      "toolplane.mcp.errors",
      "toolplane.mcp.duration_ms",
      "toolplane.agent.tokens",
      "toolplane.agent.cost_micros",
      "toolplane.approvals.pending",
    ]);

    const tokenMetric = metrics.find(
      (m) => m.name === "toolplane.agent.tokens",
    );
    expect(tokenMetric?.sum?.dataPoints).toHaveLength(2);
    expect(tokenMetric?.sum?.dataPoints[0].asInt).toBe("1500");
    expect(tokenMetric?.sum?.dataPoints[1].asInt).toBe("350");

    const approvalsMetric = metrics.find(
      (m) => m.name === "toolplane.approvals.pending",
    );
    expect(approvalsMetric?.gauge?.dataPoints[0].asInt).toBe("4");
  });

  it("enforces bounded ring buffer dropping oldest spans and flushes batches over HTTP", async () => {
    let drops = 0;
    const requests: Array<{
      url: string;
      headers: Record<string, string>;
      body: string;
    }> = [];
    const exporter = new OtlpExporter({
      maxQueueSize: 3,
      maxBatchSize: 2,
      onDrop: () => {
        drops += 1;
      },
      transport: async (url, init) => {
        requests.push({ url, headers: init.headers, body: init.body });
        return { ok: true, status: 200 };
      },
    });

    for (let i = 0; i < 5; i++) {
      exporter.enqueue({
        domain: "mcp",
        eventName: `evt.${i}`,
        outcome: "success",
      });
    }

    expect(drops).toBe(2);
    expect(exporter.getStats().dropped).toBe(2);
    expect(exporter.getStats().queueLength).toBe(3);

    exporter.recordMcpRequest({ outcome: "success", durationMs: 120 });
    exporter.recordMcpRequest({ outcome: "error", durationMs: 80 });
    exporter.recordAgentUsage({
      inputTokens: 100,
      outputTokens: 25,
      costMicros: 500,
    });
    exporter.setPendingApprovals(2);

    const settings = otelSettingsSchema.parse({
      enabled: true,
      endpoint: "https://otel.example.com/otlp",
      headers: { Authorization: "Bearer secret-token" },
      serviceName: "toolplane-test",
    });

    const firstFlush = await exporter.flush(settings);
    expect(firstFlush.flushedSpans).toBe(2);
    expect(firstFlush.flushedMetrics).toBe(true);
    expect(exporter.getStats().queueLength).toBe(1);

    const traceReq = requests.find((r) => r.url.endsWith("/v1/traces"));
    expect(traceReq?.url).toBe("https://otel.example.com/otlp/v1/traces");
    expect(traceReq?.headers.Authorization).toBe("Bearer secret-token");
    const parsedTrace = JSON.parse(traceReq?.body ?? "{}") as {
      resourceSpans: Array<{
        scopeSpans: Array<{ spans: Array<{ name: string }> }>;
      }>;
    };
    // Oldest two (evt.0, evt.1) were dropped, so batch 1 has evt.2, evt.3.
    expect(
      parsedTrace.resourceSpans[0].scopeSpans[0].spans.map((s) => s.name),
    ).toEqual(["evt.2", "evt.3"]);

    const metricsReq = requests.find((r) => r.url.endsWith("/v1/metrics"));
    expect(metricsReq?.url).toBe("https://otel.example.com/otlp/v1/metrics");
  });

  it("drops immediately when maxQueueSize <= 0 without spinning", () => {
    let drops = 0;
    const exporter = new OtlpExporter({
      maxQueueSize: 0,
      onDrop: () => {
        drops += 1;
      },
    });
    exporter.enqueue({
      domain: "mcp",
      eventName: "evt.drop",
      outcome: "success",
    });
    expect(drops).toBe(1);
    expect(exporter.getStats().dropped).toBe(1);
    expect(exporter.getStats().queueLength).toBe(0);
  });

  it("parses env OTLP settings and masks headers safely", () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "https://collector.example.com/");
    vi.stubEnv("OTEL_EXPORTER_OTLP_HEADERS", "x-api-key=abc123,x-org=acme");
    vi.stubEnv("OTEL_SERVICE_NAME", "tp-worker");
    vi.stubEnv("OTEL_EXPORT_ENABLED", "true");

    const settings = envOtlpSettings();
    expect(settings.enabled).toBe(true);
    expect(settings.endpoint).toBe("https://collector.example.com");
    expect(settings.serviceName).toBe("tp-worker");
    expect(settings.headers).toEqual({
      "x-api-key": "abc123",
      "x-org": "acme",
    });
    expect(parseOtlpHeadersEnv("a=1,invalid,b=2=3")).toEqual({
      a: "1",
      b: "2=3",
    });
    expect(maskOtlpHeaders(settings.headers)).toEqual({
      "x-api-key": "[CONFIGURED]",
      "x-org": "[CONFIGURED]",
    });
  });
});
