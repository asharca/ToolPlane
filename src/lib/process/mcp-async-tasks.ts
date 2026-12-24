import "server-only";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { recordEvent } from "@/lib/observability/events";
import { redactText, sanitizeLog } from "@/lib/observability/redaction";
import {
  AGENT_API_SSE_HEADERS,
  encodeSseHeartbeat,
} from "@/lib/agents/public-api/sse";
import * as daemonClient from "@/lib/runtime/daemon-client";
import { isWebOnlyRole } from "@/lib/runtime/role";
import {
  consumeMcpSseStream,
  createCallWatchdog,
  extractMcpProgressNotification,
  type CallWatchdog,
} from "./call-watchdog";
import { gatewayArgumentHash } from "./mcp-gateway-approvals";

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);
const DEFAULT_TASK_TTL_MS = 3_600_000;
const MIN_TASK_TTL_MS = 10_000;
const MAX_TASK_TTL_MS = 86_400_000;

export type McpAsyncTaskScope = {
  workspaceId: string;
  deploymentId: string;
  principalKey: string;
};

type ActiveTaskEntry = {
  controller: AbortController;
  watchdog: CallWatchdog;
  cancelRequested: boolean;
};

export type McpAsyncTaskStreamEvent = {
  taskId: string;
  sequence: number;
  eventType: string;
  payload: unknown;
};

type EventListener = (event: McpAsyncTaskStreamEvent) => void;

const globalState = globalThis as typeof globalThis & {
  __toolplaneMcpAsyncTasks?: Map<string, ActiveTaskEntry>;
  __toolplaneMcpAsyncListeners?: Map<string, Set<EventListener>>;
};

globalState.__toolplaneMcpAsyncTasks ??= new Map();
globalState.__toolplaneMcpAsyncListeners ??= new Map();

const activeTasks = globalState.__toolplaneMcpAsyncTasks;
const eventListeners = globalState.__toolplaneMcpAsyncListeners;

export function subscribeMcpAsyncTaskEvents(
  taskId: string,
  listener: EventListener,
): () => void {
  let set = eventListeners.get(taskId);
  if (!set) {
    set = new Set();
    eventListeners.set(taskId, set);
  }
  set.add(listener);
  return () => {
    const current = eventListeners.get(taskId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) eventListeners.delete(taskId);
  };
}

function notifyTaskEvent(event: McpAsyncTaskStreamEvent) {
  const listeners = eventListeners.get(event.taskId);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch {
      /* ignore listener errors */
    }
  }
}

export function formatMcpTaskSnapshot(task: {
  id: string;
  toolName: string;
  status: string;
  progress: number | null;
  progressTotal: number | null;
  progressMessage: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  lastEventSequence: number;
  expiresAt: Date;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  const ttl = Math.max(0, task.expiresAt.getTime() - Date.now());
  return {
    taskId: task.id,
    toolName: task.toolName,
    status: task.status,
    ...(task.progressMessage ? { statusMessage: task.progressMessage } : {}),
    ...(task.progress !== null ? { progress: task.progress } : {}),
    ...(task.progressTotal !== null
      ? { progressTotal: task.progressTotal }
      : {}),
    ...(task.errorCode ? { errorCode: task.errorCode } : {}),
    ...(task.errorMessage ? { errorMessage: task.errorMessage } : {}),
    lastEventSequence: task.lastEventSequence,
    createdAt: task.createdAt.toISOString(),
    lastUpdatedAt: task.updatedAt.toISOString(),
    ttl,
    pollInterval: 1000,
    ...(task.completedAt
      ? { completedAt: task.completedAt.toISOString() }
      : {}),
  };
}

async function appendMcpAsyncTaskEvent(
  taskId: string,
  eventType: "status" | "progress" | "result" | "error" | "cancelled",
  payload: Record<string, unknown>,
  taskUpdate?: Prisma.McpAsyncTaskUpdateInput,
): Promise<McpAsyncTaskStreamEvent | null> {
  const jsonPayload = JSON.parse(
    JSON.stringify(payload),
  ) as Prisma.InputJsonValue;
  const created = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "McpAsyncTask" WHERE id=${taskId} FOR UPDATE`;
    const current = await tx.mcpAsyncTask.findUnique({
      where: { id: taskId },
      select: { id: true, status: true, lastEventSequence: true },
    });
    if (!current) return null;
    if (TERMINAL_STATUSES.has(current.status)) return null;
    const sequence = current.lastEventSequence + 1;
    await tx.mcpAsyncTaskEvent.create({
      data: {
        taskId,
        sequence,
        eventType,
        payload: jsonPayload,
      },
    });
    await tx.mcpAsyncTask.update({
      where: { id: taskId },
      data: {
        lastEventSequence: sequence,
        ...(taskUpdate ?? {}),
      },
    });
    return {
      taskId,
      sequence,
      eventType,
      payload,
    };
  });
  if (created) {
    notifyTaskEvent(created);
  }
  return created;
}

function clampTtlMs(rawTtl: unknown): number {
  if (typeof rawTtl !== "number" || !Number.isFinite(rawTtl) || rawTtl <= 0) {
    return DEFAULT_TASK_TTL_MS;
  }
  return Math.max(
    MIN_TASK_TTL_MS,
    Math.min(MAX_TASK_TTL_MS, Math.floor(rawTtl)),
  );
}

export async function startMcpAsyncToolTask(input: {
  workspaceId: string;
  deploymentId: string;
  principalKey: string;
  actorId?: string | null;
  tokenId?: string | null;
  toolName: string;
  argumentsObj: Record<string, unknown>;
  port: number | null;
  useSession: boolean;
  headers: Headers;
  rpcMessage: JSONRPCMessage;
  filter: (message: unknown) => JSONRPCMessage | null;
  secrets?: readonly string[];
  ttlMs?: number;
  timeoutMs?: number;
}) {
  const ttlMs = clampTtlMs(input.ttlMs);
  const expiresAt = new Date(Date.now() + ttlMs);
  const argumentHash = gatewayArgumentHash(input.toolName, input.argumentsObj);
  const secrets = input.secrets ?? [];

  const created = await db.$transaction(async (tx) => {
    const task = await tx.mcpAsyncTask.create({
      data: {
        workspaceId: input.workspaceId,
        deploymentId: input.deploymentId,
        principalKey: input.principalKey,
        tokenId: input.tokenId ?? null,
        toolName: input.toolName,
        argumentHash,
        status: "working",
        lastEventSequence: 1,
        expiresAt,
      },
    });
    await tx.mcpAsyncTaskEvent.create({
      data: {
        taskId: task.id,
        sequence: 1,
        eventType: "status",
        payload: {
          status: "working",
          toolName: input.toolName,
        } as Prisma.InputJsonValue,
      },
    });
    return task;
  });

  await recordEvent({
    domain: "mcp",
    eventName: "gateway.async_task_started",
    outcome: "success",
    workspaceId: input.workspaceId,
    deploymentId: input.deploymentId,
    actorId: input.actorId ?? undefined,
    tokenId: input.tokenId ?? undefined,
    toolName: input.toolName,
    secrets,
    attributes: {
      asyncTaskId: created.id,
      ...(input.tokenId ? { tokenId: input.tokenId } : {}),
    },
  });

  const idleTimeoutMs = input.timeoutMs ?? 305_000;
  const maxTimeoutMs = Math.max(idleTimeoutMs * 6, 30 * 60_000);
  const controller = new AbortController();
  const watchdog = createCallWatchdog({
    idleTimeoutMs,
    maxTimeoutMs,
    signal: controller.signal,
    label: `async:${input.toolName}`,
  });
  const entry: ActiveTaskEntry = {
    controller,
    watchdog,
    cancelRequested: false,
  };
  activeTasks.set(created.id, entry);

  // Run upstream execution asynchronously in the background.
  void (async () => {
    try {
      const upstreamHeaders = new Headers(input.headers);
      upstreamHeaders.set("accept", "application/json, text/event-stream");
      upstreamHeaders.set("x-toolplane-stream-progress", "true");

      const rawMsg =
        "method" in input.rpcMessage && input.rpcMessage.method === "tools/call"
          ? {
              ...input.rpcMessage,
              params: {
                ...(input.rpcMessage.params ?? {}),
                _meta: {
                  ...(input.rpcMessage.params &&
                  typeof input.rpcMessage.params === "object" &&
                  "_meta" in input.rpcMessage.params &&
                  input.rpcMessage.params._meta &&
                  typeof input.rpcMessage.params._meta === "object"
                    ? input.rpcMessage.params._meta
                    : {}),
                  progressToken:
                    input.rpcMessage.params &&
                    typeof input.rpcMessage.params === "object" &&
                    "_meta" in input.rpcMessage.params &&
                    input.rpcMessage.params._meta &&
                    typeof input.rpcMessage.params._meta === "object" &&
                    "progressToken" in input.rpcMessage.params._meta &&
                    input.rpcMessage.params._meta.progressToken !== undefined
                      ? input.rpcMessage.params._meta.progressToken
                      : `tp_task_${created.id}`,
                },
              },
            }
          : input.rpcMessage;

      const pathSuffix = input.useSession ? "session" : "";
      const forwarder = (
        daemonClient as unknown as {
          forwardDaemonMcpGatewayFetch?: (
            deploymentId: string,
            init: {
              method: string;
              pathSuffix: string;
              headers: Record<string, string>;
              body?: string;
              signal?: AbortSignal;
            },
          ) => Promise<Response>;
        }
      ).forwardDaemonMcpGatewayFetch;
      const upstream =
        !input.port && isWebOnlyRole()
          ? await (() => {
              if (!forwarder) {
                throw new Error("MCP_DEPLOYMENT_UNAVAILABLE");
              }
              return forwarder(input.deploymentId, {
                method: "POST",
                pathSuffix,
                headers: Object.fromEntries(upstreamHeaders.entries()),
                body: JSON.stringify(rawMsg),
                signal: watchdog.signal,
              });
            })()
          : await fetch(`http://127.0.0.1:${input.port}/${pathSuffix}`, {
              method: "POST",
              headers: upstreamHeaders,
              body: JSON.stringify(rawMsg),
              redirect: "error",
              cache: "no-store",
              signal: watchdog.signal,
            });

      let terminalReply: JSONRPCMessage | null = null;
      if (
        upstream.body &&
        upstream.headers.get("content-type")?.includes("text/event-stream")
      ) {
        await consumeMcpSseStream(upstream.body, {
          onMessage: async (msg) => {
            const progress = extractMcpProgressNotification(msg);
            if (progress) {
              watchdog.progress();
              const safeMessage =
                progress.message !== undefined
                  ? redactText(progress.message, secrets).slice(0, 1000)
                  : undefined;
              await appendMcpAsyncTaskEvent(
                created.id,
                "progress",
                {
                  ...(progress.progress !== undefined
                    ? { progress: progress.progress }
                    : {}),
                  ...(progress.total !== undefined
                    ? { progressTotal: progress.total }
                    : {}),
                  ...(safeMessage !== undefined
                    ? { progressMessage: safeMessage }
                    : {}),
                },
                {
                  ...(progress.progress !== undefined
                    ? { progress: progress.progress }
                    : {}),
                  ...(progress.total !== undefined
                    ? { progressTotal: progress.total }
                    : {}),
                  ...(safeMessage !== undefined
                    ? { progressMessage: safeMessage }
                    : {}),
                },
              );
              return;
            }
            const filtered = input.filter(msg);
            if (filtered && !("method" in filtered)) {
              terminalReply = filtered;
            }
          },
        });
      } else {
        const text = await upstream.text();
        if (!upstream.ok || !text) {
          await appendMcpAsyncTaskEvent(
            created.id,
            "error",
            {
              errorCode: "MCP_UPSTREAM_REJECTED",
              errorMessage: `MCP upstream returned HTTP ${upstream.status}`,
            },
            {
              status: "failed",
              errorCode: "MCP_UPSTREAM_REJECTED",
              errorMessage: `MCP upstream returned HTTP ${upstream.status}`,
              completedAt: new Date(),
            },
          );
          return;
        }
        const parsed = JSON.parse(text) as unknown;
        terminalReply = input.filter(parsed);
      }

      if (entry.cancelRequested) {
        await appendMcpAsyncTaskEvent(
          created.id,
          "cancelled",
          { status: "cancelled" },
          { status: "cancelled", completedAt: new Date() },
        );
        return;
      }

      if (!terminalReply) {
        await appendMcpAsyncTaskEvent(
          created.id,
          "error",
          {
            errorCode: "MCP_EMPTY_RESPONSE",
            errorMessage: "Upstream completed without a JSON-RPC result.",
          },
          {
            status: "failed",
            errorCode: "MCP_EMPTY_RESPONSE",
            errorMessage: "Upstream completed without a JSON-RPC result.",
            completedAt: new Date(),
          },
        );
        return;
      }

      if ("error" in terminalReply) {
        const errData = terminalReply.error.data as
          | { reason?: string }
          | undefined;
        const errorCode =
          typeof errData?.reason === "string"
            ? errData.reason
            : `JSONRPC_${terminalReply.error.code}`;
        const errorMessage = redactText(
          String(terminalReply.error.message || "MCP tool failed"),
          secrets,
        ).slice(0, 2000);
        await appendMcpAsyncTaskEvent(
          created.id,
          "error",
          { errorCode, errorMessage },
          {
            status: "failed",
            errorCode,
            errorMessage,
            completedAt: new Date(),
          },
        );
        return;
      }

      if ("result" in terminalReply) {
        const sanitized = sanitizeLog(terminalReply.result, secrets).data;
        await appendMcpAsyncTaskEvent(
          created.id,
          "result",
          { result: sanitized },
          {
            status: "completed",
            result: sanitized as Prisma.InputJsonValue,
            completedAt: new Date(),
          },
        );
      }
    } catch (error) {
      if (entry.cancelRequested) {
        await appendMcpAsyncTaskEvent(
          created.id,
          "cancelled",
          { status: "cancelled" },
          { status: "cancelled", completedAt: new Date() },
        ).catch(() => undefined);
        return;
      }
      const errorCode =
        watchdog.timedOut === "max"
          ? "MCP_MAX_TIMEOUT"
          : watchdog.timedOut === "idle"
            ? "MCP_IDLE_TIMEOUT"
            : "MCP_TRANSPORT_FAILED";
      const rawMessage =
        error instanceof Error ? error.message : "Async MCP execution failed.";
      const errorMessage = redactText(rawMessage, secrets).slice(0, 2000);
      await appendMcpAsyncTaskEvent(
        created.id,
        "error",
        { errorCode, errorMessage },
        {
          status: "failed",
          errorCode,
          errorMessage,
          completedAt: new Date(),
        },
      ).catch(() => undefined);
    } finally {
      watchdog.complete();
      activeTasks.delete(created.id);
    }
  })();

  return { task: formatMcpTaskSnapshot(created) };
}

export async function getMcpAsyncTask(
  scope: McpAsyncTaskScope,
  taskId: string,
) {
  const row = await db.mcpAsyncTask.findFirst({
    where: {
      id: taskId,
      workspaceId: scope.workspaceId,
      deploymentId: scope.deploymentId,
      principalKey: scope.principalKey,
    },
  });
  if (!row) return null;
  return { task: formatMcpTaskSnapshot(row) };
}

export async function getMcpAsyncTaskResult(
  scope: McpAsyncTaskScope,
  taskId: string,
) {
  const row = await db.mcpAsyncTask.findFirst({
    where: {
      id: taskId,
      workspaceId: scope.workspaceId,
      deploymentId: scope.deploymentId,
      principalKey: scope.principalKey,
    },
  });
  if (!row) return { kind: "not_found" as const };
  if (row.status === "completed") {
    const base =
      row.result && typeof row.result === "object" && !Array.isArray(row.result)
        ? (row.result as Record<string, unknown>)
        : { content: [], structuredContent: row.result };
    return {
      kind: "completed" as const,
      result: {
        ...base,
        _meta: {
          ...(base._meta &&
          typeof base._meta === "object" &&
          !Array.isArray(base._meta)
            ? (base._meta as Record<string, unknown>)
            : {}),
          "io.modelcontextprotocol/related-task": { taskId: row.id },
        },
      },
    };
  }
  if (row.status === "failed" || row.status === "cancelled") {
    return {
      kind: "failed" as const,
      error: {
        code: -32000,
        message:
          row.errorMessage ??
          (row.status === "cancelled" ? "Task cancelled" : "Task failed"),
        data: {
          reason:
            row.errorCode ??
            (row.status === "cancelled"
              ? "MCP_TASK_CANCELLED"
              : "MCP_TASK_FAILED"),
          taskId: row.id,
        },
      },
    };
  }
  return {
    kind: "working" as const,
    task: formatMcpTaskSnapshot(row),
  };
}

export async function cancelMcpAsyncTask(
  scope: McpAsyncTaskScope,
  taskId: string,
) {
  const existing = await db.mcpAsyncTask.findFirst({
    where: {
      id: taskId,
      workspaceId: scope.workspaceId,
      deploymentId: scope.deploymentId,
      principalKey: scope.principalKey,
    },
  });
  if (!existing) return null;
  if (TERMINAL_STATUSES.has(existing.status)) {
    return { task: formatMcpTaskSnapshot(existing) };
  }
  const active = activeTasks.get(taskId);
  if (active) {
    active.cancelRequested = true;
    active.controller.abort(new Error("MCP_TASK_CANCELLED"));
  }
  await appendMcpAsyncTaskEvent(
    taskId,
    "cancelled",
    { status: "cancelled" },
    {
      status: "cancelled",
      completedAt: new Date(),
    },
  );
  const updated = await db.mcpAsyncTask.findUnique({ where: { id: taskId } });
  return {
    task: formatMcpTaskSnapshot(
      updated ?? { ...existing, status: "cancelled" },
    ),
  };
}

export async function listMcpAsyncTasks(
  scope: McpAsyncTaskScope,
  options: { cursor?: string; limit?: number } = {},
) {
  const limit = Math.max(1, Math.min(100, options.limit ?? 25));
  const rows = await db.mcpAsyncTask.findMany({
    where: {
      workspaceId: scope.workspaceId,
      deploymentId: scope.deploymentId,
      principalKey: scope.principalKey,
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
    ...(options.cursor
      ? {
          cursor: { id: options.cursor },
          skip: 1,
        }
      : {}),
  });
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return {
    tasks: page.map(formatMcpTaskSnapshot),
    ...(hasMore && page.length > 0
      ? { nextCursor: page[page.length - 1]?.id }
      : {}),
  };
}

export async function streamMcpAsyncTaskEventsResponse(
  req: Request,
  scope: McpAsyncTaskScope,
  taskId: string,
  afterSequence = 0,
): Promise<Response> {
  const initialTask = await db.mcpAsyncTask.findFirst({
    where: {
      id: taskId,
      workspaceId: scope.workspaceId,
      deploymentId: scope.deploymentId,
      principalKey: scope.principalKey,
    },
    select: { id: true, status: true, lastEventSequence: true },
  });
  if (!initialTask) {
    return Response.json({ error: "not found" }, { status: 404 });
  }

  const encoder = new TextEncoder();
  let cleanup = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let lastSentSequence = Math.max(0, afterSequence);
      let polling = false;
      let initialReplayDone = false;
      const bufferedLiveEvents: McpAsyncTaskStreamEvent[] = [];

      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(pollTimer);
        clearInterval(heartbeatTimer);
        unsubscribe();
        req.signal.removeEventListener("abort", close);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      const sendFrame = (event: McpAsyncTaskStreamEvent) => {
        if (closed || event.sequence <= lastSentSequence) return;
        lastSentSequence = event.sequence;
        const frame = `id: ${event.sequence}\nevent: ${event.eventType}\ndata: ${JSON.stringify(event.payload)}\n\n`;
        try {
          controller.enqueue(encoder.encode(frame));
        } catch {
          close();
        }
      };

      const flushBufferedLiveEvents = () => {
        if (!bufferedLiveEvents.length) return false;
        const pending = bufferedLiveEvents
          .splice(0)
          .sort((a, b) => a.sequence - b.sequence);
        let sawTerminal = false;
        for (const ev of pending) {
          sendFrame(ev);
          if (
            ev.eventType === "result" ||
            ev.eventType === "error" ||
            ev.eventType === "cancelled"
          ) {
            sawTerminal = true;
          }
        }
        return sawTerminal;
      };

      const replayAndCheckTerminal = async () => {
        if (closed || polling) return;
        polling = true;
        try {
          const [taskRow, events] = await Promise.all([
            db.mcpAsyncTask.findUnique({
              where: { id: taskId },
              select: { status: true, lastEventSequence: true },
            }),
            db.mcpAsyncTaskEvent.findMany({
              where: {
                taskId,
                sequence: { gt: lastSentSequence },
              },
              orderBy: { sequence: "asc" },
              take: 500,
            }),
          ]);
          for (const ev of events) {
            sendFrame({
              taskId: ev.taskId,
              sequence: ev.sequence,
              eventType: ev.eventType,
              payload: ev.payload,
            });
          }
          initialReplayDone = true;
          const sawBufferedTerminal = flushBufferedLiveEvents();
          if (
            !taskRow ||
            (TERMINAL_STATUSES.has(taskRow.status) &&
              lastSentSequence >= taskRow.lastEventSequence) ||
            sawBufferedTerminal
          ) {
            close();
          }
        } catch {
          close();
        } finally {
          polling = false;
        }
      };

      const unsubscribe = subscribeMcpAsyncTaskEvents(taskId, (event) => {
        if (!initialReplayDone) {
          if (bufferedLiveEvents.length < 1_000) {
            bufferedLiveEvents.push(event);
          }
          return;
        }
        sendFrame(event);
        if (
          event.eventType === "result" ||
          event.eventType === "error" ||
          event.eventType === "cancelled"
        ) {
          void replayAndCheckTerminal();
        }
      });

      const pollTimer = setInterval(() => {
        if (!initialReplayDone) return;
        void replayAndCheckTerminal();
      }, 500);
      pollTimer.unref?.();

      const heartbeatTimer = setInterval(() => {
        if (!closed && (controller.desiredSize ?? 0) > 0) {
          try {
            controller.enqueue(encodeSseHeartbeat());
          } catch {
            close();
          }
        }
      }, 15_000);
      heartbeatTimer.unref?.();

      cleanup = close;
      req.signal.addEventListener("abort", close, { once: true });
      void replayAndCheckTerminal();
      if (req.signal.aborted) close();
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, { headers: AGENT_API_SSE_HEADERS });
}

export async function reconcileInterruptedMcpAsyncTasks(): Promise<number> {
  const working = await db.mcpAsyncTask.findMany({
    where: { status: "working" },
    select: { id: true },
  });
  let reconciled = 0;
  for (const row of working) {
    if (activeTasks.has(row.id)) continue;
    const event = await appendMcpAsyncTaskEvent(
      row.id,
      "error",
      {
        errorCode: "MCP_TASK_INTERRUPTED",
        errorMessage: "Async MCP task was interrupted by a runtime restart.",
      },
      {
        status: "failed",
        errorCode: "MCP_TASK_INTERRUPTED",
        errorMessage: "Async MCP task was interrupted by a runtime restart.",
        completedAt: new Date(),
      },
    );
    if (event) reconciled += 1;
  }
  return reconciled;
}
