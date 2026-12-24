import "server-only";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { getLogContext, withLogContext, type LogContext } from "./context";
import { sanitizeLog } from "./redaction";
import { getLogSettings } from "./settings";
import { enqueueOtlpLogSpan, setOtelDropReporter } from "./otel";
import type { PayloadPolicy } from "./payload";
import { version } from "../../../package.json";
import { z } from "zod";
import { ENTRY_KINDS } from "@/lib/agents/entry-kinds";

const logId = z.string().max(200).optional();
export const a2aLogMetadataSchema = z.object({
  direction: z.enum(["inbound", "outbound", "internal"]),
  transport: z.enum(["jsonrpc", "mcp", "entry"]),
  endpointId: logId,
  clientId: logId,
  remoteAgentId: logId,
  taskId: logId,
  contextId: logId,
  rootTaskId: logId,
  parentTaskId: logId,
  entryKind: z.enum(ENTRY_KINDS).optional(),
  taskState: z
    .string()
    .regex(
      /^TASK_STATE_(?:SUBMITTED|WORKING|COMPLETED|FAILED|CANCELED|INPUT_REQUIRED|REJECTED|AUTH_REQUIRED)$/,
    )
    .optional(),
  rpcErrorCode: z.number().int().safe().optional(),
  streamEventCount: z.number().int().safe().nonnegative().optional(),
});
export type A2ALogMetadata = z.infer<typeof a2aLogMetadataSchema>;

export type LogOutcome =
  | "success"
  | "error"
  | "timeout"
  | "cancelled"
  | "denied";
export type LogEntry = Partial<Omit<LogContext, "secrets">> & {
  domain: "http" | "mcp" | "a2a" | "agent" | "runtime" | "channel" | "system";
  eventName: string;
  message?: string;
  level?: "debug" | "info" | "warn" | "error";
  outcome?: LogOutcome;
  occurredAt?: Date;
  durationMs?: number;
  method?: string;
  path?: string;
  httpStatus?: number;
  rpcMethod?: string;
  toolName?: string;
  errorCode?: string;
  error?: unknown;
  attributes?: unknown;
  detail?: unknown;
  a2a?: A2ALogMetadata;
  detailTruncated?: boolean;
  payloadPolicy?: PayloadPolicy;
  secrets?: readonly string[];
};

const state = globalThis as unknown as {
  logHealth?: {
    pending: number;
    failures: number;
    dropped: number;
    stderrDropped: number;
    otelDropped: number;
    lastSuccess: string | null;
  };
};
state.logHealth ??= {
  pending: 0,
  failures: 0,
  dropped: 0,
  stderrDropped: 0,
  otelDropped: 0,
  lastSuccess: null,
};
// Existing development workers may retain the pre-upgrade global health object.
state.logHealth.stderrDropped ??= 0;
state.logHealth.otelDropped ??= 0;
export const logHealth = state.logHealth;
setOtelDropReporter(() => {
  logHealth.otelDropped += 1;
});

export function errorOutcome(error: unknown): LogOutcome {
  return error instanceof Error && error.name === "TimeoutError"
    ? "timeout"
    : error instanceof Error && error.name === "AbortError"
      ? "cancelled"
      : "error";
}

export async function recordEvent(entry: LogEntry): Promise<void> {
  try {
    await persistEvent(entry);
  } catch {
    logHealth.failures += 1;
    emit('{"eventName":"logging.write_failed","level":"error"}');
  }
}

function emit(line: string) {
  try {
    if (process.stderr.writableLength < 1_048_576)
      process.stderr.write(`${line}\n`);
    else logHealth.stderrDropped += 1;
  } catch {
    /* Logging must not interrupt a business request, even with a closed stderr. */
  }
}

// Operational numbers are useful without allowing arbitrary Agent text into metadata.
function agentTelemetry(
  value: unknown,
): Record<string, number | string | boolean> {
  if (!value || typeof value !== "object") return {};
  const input = value as Record<string, unknown>;
  const result: Record<string, number | string | boolean> = {};
  for (const key of [
    "step",
    "firstOutputMs",
    "firstByteMs",
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "totalTokens",
    "reasoningTokens",
    "durationMs",
    "toolCallCount",
    "responseBytes",
    "outputChars",
    "resultCount",
  ]) {
    const number = input[key];
    if (typeof number === "number" && Number.isFinite(number) && number >= 0)
      result[key] = number;
  }
  if (typeof input.stream === "boolean") result.stream = input.stream;
  // Scheduler identity is resolved from the database, never Agent message content.
  if (
    typeof input.triggerId === "string" &&
    /^[A-Za-z0-9_-]{1,200}$/.test(input.triggerId)
  )
    result.triggerId = input.triggerId;
  if (
    typeof input.stopReason === "string" &&
    [
      "stop",
      "length",
      "toolUse",
      "tool-calls",
      "aborted",
      "error",
      "unknown",
    ].includes(input.stopReason)
  )
    result.stopReason = input.stopReason;
  return result;
}

// VM management suppresses request payloads. Admit only these fixed process
// diagnostics, never command lines, paths, daemon output or guest content.
const vmDiagnostic = z.object({
  operation: z.enum([
    "provision",
    "read_allocation",
    "prepare_image",
    "load_ssh_adapter",
    "ssh.sandbox_info",
    "ssh.ready",
    "cloud-init.ready",
    "bridge.ready",
    "cloud-localds",
    "ssh-keygen",
    "virsh.version",
    "virsh.start",
    "virsh.shutdown",
    "virsh.destroy",
    "virsh.domstate",
    "virsh.domuuid",
    "virsh.list",
    "virsh.define",
    "virsh.undefine",
    "virsh.managedsave",
    "virsh.vol-list",
    "virsh.vol-path",
    "virsh.vol-upload",
    "virsh.vol-delete",
    "virsh.vol-create-as",
    "virsh.pool-refresh",
    "virsh.pool-dumpxml",
    "virsh.pool-list",
    "virsh.pool-define-as",
    "virsh.pool-start",
    "virsh.pool-autostart",
    "virsh.pool-build",
    "virsh.net-list",
    "virsh.net-dumpxml",
    "virsh.net-update",
    "virsh.net-define",
    "virsh.net-start",
    "virsh.net-autostart",
    "virsh.nwfilter-define",
    "virsh.nwfilter-list",
    "virsh.nwfilter-dumpxml",
  ]),
  detail: z.enum([
    "failed",
    "permission_denied",
    "unavailable",
    "timed_out",
    "invalid_volume_path",
  ]),
});

async function persistEvent(entry: LogEntry): Promise<void> {
  const currentContext = getLogContext();
  if (!currentContext) return withLogContext({}, () => recordEvent(entry));
  const {
    secrets: contextSecrets,
    suppressPayload: contextSuppressPayload,
    tokenId: contextTokenId,
    ...context
  } = currentContext;
  const {
    error,
    attributes,
    detail,
    a2a,
    detailTruncated,
    payloadPolicy = "metadata-only",
    secrets: extraSecrets,
    suppressPayload,
    tokenId: entryTokenId,
    ...fields
  } = entry;
  const secrets = [...(contextSecrets ?? []), ...(extraSecrets ?? [])];
  // MCP protocol records follow the workspace-visible body policy, so their errors stay readable too.
  const mcpProtocol =
    entry.domain === "mcp" &&
    ["gateway.request", "mcp.rpc", "mcp.internal"].includes(entry.eventName) &&
    !(contextSuppressPayload || suppressPayload) &&
    payloadPolicy !== "forbidden";
  const sensitive =
    !mcpProtocol &&
    Boolean(
      contextSuppressPayload ||
        suppressPayload ||
        payloadPolicy === "request-response" ||
        payloadPolicy === "agent-content" ||
        payloadPolicy === "forbidden" ||
        entry.domain === "agent" ||
        context.agentId ||
        entry.agentId,
    );
  const occurredAt = entry.occurredAt ?? new Date();
  const outcome = fields.outcome ?? (error ? errorOutcome(error) : "success");
  const name =
    error &&
    typeof error === "object" &&
    "name" in error &&
    typeof error.name === "string"
      ? error.name
      : "Error";
  const errorType = error
    ? sensitive
      ? /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name)
        ? name
        : "Error"
      : error instanceof Error
        ? error.name
        : "Error"
    : undefined;
  const errorCode =
    fields.errorCode ??
    (error && typeof error === "object" && "code" in error
      ? String(error.code)
      : undefined);
  const safe = sanitizeLog(
    {
      ...context,
      ...fields,
      message: sensitive
        ? fields.eventName
        : (fields.message ??
          (error instanceof Error ? error.message : fields.eventName)),
      outcome,
      level:
        fields.level ??
        (outcome === "success" || outcome === "cancelled" ? "info" : "error"),
      errorType,
      errorCode: sensitive
        ? errorCode && /^[A-Z][A-Z0-9_]{1,63}$/.test(errorCode)
          ? errorCode
          : undefined
        : errorCode,
    },
    secrets,
  ).data as Record<string, unknown>;
  safe.message = String(safe.message ?? entry.eventName);
  const validatedA2a = a2a
    ? Object.fromEntries(
        Object.entries(a2aLogMetadataSchema.parse(a2a)).filter(
          ([, value]) => value !== undefined,
        ),
      )
    : undefined;
  const tokenId = entryTokenId ?? contextTokenId;
  const vmFailure =
    (entry.domain === "runtime" &&
      ["runtime.vm.provision_failed", "runtime.vm.lifecycle_failed"].includes(
        entry.eventName,
      )) ||
    (entry.domain === "agent" &&
      entry.eventName === "agent.computer.unavailable");
  const attributeData = vmFailure
    ? (vmDiagnostic.safeParse(attributes).data ?? {})
    : validatedA2a
      ? { ...agentTelemetry(attributes), a2a: validatedA2a }
      : sensitive
        ? agentTelemetry(attributes)
        : (attributes ?? {});
  const safeAttributes = sanitizeLog(
    { data: attributeData, instance: process.pid, version },
    secrets,
  ).data;
  // Verified database identity, not a credential. Keep generic token-key redaction strict.
  if (
    tokenId &&
    safeAttributes &&
    typeof safeAttributes === "object" &&
    "data" in safeAttributes
  ) {
    const data = safeAttributes.data;
    if (data && typeof data === "object" && !Array.isArray(data))
      Object.assign(data, { tokenId: tokenId.slice(0, 200) });
  }
  const fallback = {
    ...safe,
    occurredAt: occurredAt.toISOString(),
    attributes: safeAttributes,
    ...(error && !sensitive ? { error: sanitizeLog(error, secrets).data } : {}),
  };
  // All output is already sanitized. Never use console here (it can be captured).
  emit(JSON.stringify(fallback));
  if (logHealth.pending >= 32) {
    logHealth.dropped += 1;
    emit('{"eventName":"logging.dropped","reason":"backpressure"}');
    return;
  }
  logHealth.pending += 1;
  try {
    const settings = await getLogSettings();
    await db.$transaction(
      async (tx) => {
        if (!safe.workspaceId) {
          const resource =
            typeof safe.deploymentId === "string"
              ? await tx.deployment.findUnique({
                  where: { id: safe.deploymentId },
                  select: { workspaceId: true },
                })
              : typeof safe.agentId === "string"
                ? await tx.agent.findUnique({
                    where: { id: safe.agentId },
                    select: { workspaceId: true },
                  })
                : typeof safe.channelId === "string"
                  ? await tx.agentChannelConnection.findUnique({
                      where: { id: safe.channelId },
                      select: { workspaceId: true },
                    })
                  : null;
          if (resource) safe.workspaceId = resource.workspaceId;
        }
        // MCP protocol bodies and Agent tool calls (input/output) are workspace-visible, including
        // calls inside Agent sessions; only explicit suppression (A2A, sandbox OAuth, approvals) or a
        // forbidden policy omits them. The persisted marker keeps its historical `workspaceMcpPayload` key.
        const agentToolCall =
          entry.domain === "agent" &&
          entry.eventName === "sandbox.tool" &&
          !(contextSuppressPayload || suppressPayload) &&
          payloadPolicy !== "forbidden";
        const workspaceMcpPayload =
          typeof safe.workspaceId === "string" &&
          ((mcpProtocol && typeof safe.deploymentId === "string") ||
            agentToolCall);
        const capture =
          workspaceMcpPayload ||
          (!(contextSuppressPayload || suppressPayload) &&
            payloadPolicy !== "forbidden" &&
            payloadPolicy !== "metadata-only" &&
            (payloadPolicy === "request-response" ||
              settings.captures.some(
                (item) =>
                  new Date(item.expiresAt).getTime() > Date.now() &&
                  safe[item.field] === item.id &&
                  (payloadPolicy !== "agent-content" ||
                    item.includeAgentContent === true),
              )));
        const payload =
          capture && typeof detail === "function" ? await detail() : detail;
        const safeError = sensitive
          ? error
            ? { name: errorType }
            : undefined
          : error;
        const details = sanitizeLog(
          {
            ...(safeError ? { error: safeError } : {}),
            ...(capture && detail !== undefined
              ? { workspaceMcpPayload, payload }
              : {}),
          },
          secrets,
        );
        const hasDetail = Boolean(error) || (capture && detail !== undefined);
        await tx.logEvent.create({
          data: {
            ...safe,
            domain: String(safe.domain),
            eventName: String(safe.eventName).slice(0, 128),
            message: String(safe.message),
            traceId: String(safe.traceId),
            spanId: String(safe.spanId),
            taskId: typeof safe.taskId === "string" ? safe.taskId : null,
            occurredAt,
            attributes: safeAttributes as Prisma.InputJsonValue,
            ...(hasDetail
              ? {
                  detail: {
                    create: {
                      data: details.data as Prisma.InputJsonValue,
                      truncated: Boolean(detailTruncated || details.truncated),
                      expiresAt: new Date(
                        Date.now() +
                          Math.min(
                            settings.detailDays,
                            settings.eventDays ?? settings.detailDays,
                            payloadPolicy === "agent-content" &&
                              !workspaceMcpPayload
                              ? 1
                              : settings.detailDays,
                          ) *
                            86_400_000,
                      ),
                    },
                  },
                }
              : {}),
          },
        });
      },
      { maxWait: 500, timeout: 1500 },
    );
    logHealth.lastSuccess = new Date().toISOString();
    void enqueueOtlpLogSpan({
      traceId: String(safe.traceId),
      spanId: String(safe.spanId),
      parentSpanId:
        typeof safe.parentSpanId === "string" ? safe.parentSpanId : null,
      eventName: String(safe.eventName).slice(0, 128),
      domain: String(safe.domain),
      outcome: typeof safe.outcome === "string" ? safe.outcome : outcome,
      workspaceId:
        typeof safe.workspaceId === "string" ? safe.workspaceId : null,
      deploymentId:
        typeof safe.deploymentId === "string" ? safe.deploymentId : null,
      agentId: typeof safe.agentId === "string" ? safe.agentId : null,
      errorCode: typeof safe.errorCode === "string" ? safe.errorCode : null,
      durationMs: typeof safe.durationMs === "number" ? safe.durationMs : null,
      httpStatus: typeof safe.httpStatus === "number" ? safe.httpStatus : null,
      rpcMethod: typeof safe.rpcMethod === "string" ? safe.rpcMethod : null,
      toolName: typeof safe.toolName === "string" ? safe.toolName : null,
      occurredAt,
    }).catch(() => undefined);
    void import("./alerts")
      .then(({ evaluateAlertsForEvent }) =>
        evaluateAlertsForEvent({
          domain: String(safe.domain),
          eventName: String(safe.eventName).slice(0, 128),
          outcome: typeof safe.outcome === "string" ? safe.outcome : outcome,
          workspaceId:
            typeof safe.workspaceId === "string" ? safe.workspaceId : null,
          deploymentId:
            typeof safe.deploymentId === "string" ? safe.deploymentId : null,
          agentId: typeof safe.agentId === "string" ? safe.agentId : null,
          errorCode: typeof safe.errorCode === "string" ? safe.errorCode : null,
          occurredAt,
        }),
      )
      .catch(() => undefined);
  } finally {
    logHealth.pending -= 1;
  }
}

export async function observe<T>(
  entry: LogEntry,
  run: () => Promise<T>,
): Promise<T> {
  return withLogContext(entry, async () => {
    const start = performance.now();
    await recordEvent({ ...entry, eventName: `${entry.eventName}.started` });
    try {
      const result = await run();
      await recordEvent({
        ...entry,
        eventName: `${entry.eventName}.completed`,
        durationMs: Math.round(performance.now() - start),
      });
      return result;
    } catch (error) {
      await recordEvent({
        ...entry,
        eventName: `${entry.eventName}.failed`,
        error,
        durationMs: Math.round(performance.now() - start),
      });
      throw error;
    }
  });
}
