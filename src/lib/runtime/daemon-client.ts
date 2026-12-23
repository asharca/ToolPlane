import "server-only";
import { db } from "@/lib/db";
import { buildDaemonAuthHeaders } from "./daemon-auth";
import { selectActiveRuntimeNode } from "./nodes";

export class DaemonClientError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
  ) {
    super(message);
    this.name = "DaemonClientError";
  }
}

export async function resolveDaemonEndpointUrl(
  explicitUrl?: string,
): Promise<string> {
  if (explicitUrl) return explicitUrl.replace(/\/+$/, "");
  const envUrl = process.env.TOOLPLANE_RUNTIME_DAEMON_URL?.trim();
  if (envUrl) return envUrl.replace(/\/+$/, "");
  try {
    const node = await selectActiveRuntimeNode();
    if (node?.endpointUrl) return node.endpointUrl.replace(/\/+$/, "");
  } catch {
    // Fall back to default loopback port when DB lookup is unavailable.
  }
  const port =
    Number.parseInt(process.env.TOOLPLANE_RUNTIME_DAEMON_PORT || "", 10) ||
    3001;
  return `http://127.0.0.1:${port}`;
}

async function daemonFetch(
  method: "GET" | "POST",
  path: string,
  options: {
    endpointUrl?: string;
    body?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<Response> {
  const baseUrl = await resolveDaemonEndpointUrl(options.endpointUrl);
  const url = `${baseUrl}${path}`;
  const headers = buildDaemonAuthHeaders({
    method,
    path,
    body: options.body,
  });
  const signals: AbortSignal[] = [];
  if (options.signal) signals.push(options.signal);
  if (options.timeoutMs !== 0) {
    signals.push(AbortSignal.timeout(options.timeoutMs ?? 15_000));
  }
  return fetch(url, {
    method,
    headers: {
      ...headers,
      ...(options.body !== undefined
        ? { "content-type": "application/json" }
        : {}),
    },
    ...(options.body !== undefined ? { body: options.body } : {}),
    signal: signals.length > 0 ? AbortSignal.any(signals) : undefined,
  });
}

export async function daemonHealth(endpointUrl?: string): Promise<{
  ok: boolean;
  ready: boolean;
  role: string;
  nodeId: string;
  status: string;
  activeOperations: number;
  uncertain: boolean;
}> {
  const res = await daemonFetch("GET", "/health", {
    endpointUrl,
    timeoutMs: 3_000,
  });
  if (!res.ok) {
    throw new DaemonClientError(
      `Daemon health check failed (${res.status})`,
      res.status,
    );
  }
  return (await res.json()) as {
    ok: boolean;
    ready: boolean;
    role: string;
    nodeId: string;
    status: string;
    activeOperations: number;
    uncertain: boolean;
  };
}

export async function daemonReady(endpointUrl?: string): Promise<boolean> {
  try {
    const res = await daemonFetch("GET", "/ready", {
      endpointUrl,
      timeoutMs: 2_000,
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function daemonDrain(options?: {
  endpointUrl?: string;
  timeoutMs?: number;
  exit?: boolean;
}): Promise<{ clean: boolean; status: string }> {
  const body = JSON.stringify({
    timeoutMs: options?.timeoutMs ?? 30_000,
    exit: options?.exit ?? false,
  });
  const res = await daemonFetch("POST", "/drain", {
    endpointUrl: options?.endpointUrl,
    body,
    timeoutMs: (options?.timeoutMs ?? 30_000) + 5_000,
  });
  if (!res.ok) {
    throw new DaemonClientError(
      `Daemon drain failed (${res.status})`,
      res.status,
    );
  }
  return (await res.json()) as { clean: boolean; status: string };
}

export async function callDaemonRpc<T = unknown>(
  method: string,
  params: Record<string, unknown> = {},
  options: {
    endpointUrl?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const body = JSON.stringify({ method, params });
  const res = await daemonFetch("POST", "/rpc", {
    endpointUrl: options.endpointUrl,
    body,
    timeoutMs: options.timeoutMs ?? 30_000,
    signal: options.signal,
  });
  const text = await res.text();
  let parsed: { ok?: boolean; result?: T; error?: string; code?: string } = {};
  try {
    parsed = text ? (JSON.parse(text) as typeof parsed) : {};
  } catch {
    throw new DaemonClientError(
      `Invalid daemon RPC response (${res.status})`,
      res.status,
    );
  }
  if (!res.ok || parsed.ok === false) {
    throw new DaemonClientError(
      parsed.error || `Daemon RPC failed (${res.status})`,
      res.status,
      parsed.code,
    );
  }
  return parsed.result as T;
}

export const daemonRpc = {
  health: (endpointUrl?: string) =>
    callDaemonRpc<{
      ok: boolean;
      ready: boolean;
      role: string;
      nodeId: string;
      status: string;
      activeOperations: number;
    }>("daemon.health", {}, { endpointUrl }),

  drain: (options?: {
    timeoutMs?: number;
    exit?: boolean;
    endpointUrl?: string;
  }) =>
    callDaemonRpc<{ clean: boolean; status: string }>(
      "daemon.drain",
      {
        timeoutMs: options?.timeoutMs ?? 30_000,
        exit: options?.exit ?? false,
      },
      {
        endpointUrl: options?.endpointUrl,
        timeoutMs: (options?.timeoutMs ?? 30_000) + 5_000,
      },
    ),

  supervisorStatus: (deploymentId: string) =>
    callDaemonRpc<{ status: string | null; snapshot: unknown }>(
      "supervisor.status",
      { deploymentId },
    ),

  supervisorEffectiveStatuses: (
    deployments: Array<{ id: string; status: string }>,
  ) =>
    callDaemonRpc<Record<string, string>>("supervisor.effectiveStatuses", {
      deployments,
    }),

  supervisorLogs: (deploymentId: string, lines = 200) =>
    callDaemonRpc<{ text: string; generation: string | null }>(
      "supervisor.logs",
      { deploymentId, lines },
    ),

  supervisorSnapshot: (deploymentId: string) =>
    callDaemonRpc<{
      status: string;
      phase: string;
      generation: string;
      containerName?: string;
      containerState?: string;
      imageState?: string;
      startedAt?: string;
      lastActivityAt?: string;
      updatedAt?: string;
    } | null>("supervisor.snapshot", { deploymentId }),

  supervisorLogChunk: (
    deploymentId: string,
    options?: { generation?: string; cursor?: number; limit?: number },
  ) =>
    callDaemonRpc<{
      generation: string | null;
      cursor: number;
      nextCursor: number;
      reset: boolean;
      text: string;
      truncated?: boolean;
    }>("supervisor.logChunk", { deploymentId, ...(options ?? {}) }),

  deploymentStart: (
    deploymentId: string,
    workspaceId?: string,
    awaitReady?: boolean,
  ) =>
    callDaemonRpc<{ started: boolean }>("deployment.start", {
      deploymentId,
      ...(workspaceId ? { workspaceId } : {}),
      ...(awaitReady !== undefined ? { awaitReady } : {}),
    }),

  deploymentStop: (deploymentId: string) =>
    callDaemonRpc<{ stopped: boolean }>("deployment.stop", { deploymentId }),

  deploymentKill: (
    deploymentId: string,
    options?: { preventRestart?: boolean; finalStatus?: string },
  ) =>
    callDaemonRpc<{ killed: boolean }>("deployment.kill", {
      deploymentId,
      ...(options ?? {}),
    }),

  deploymentRestart: (deploymentId: string, workspaceId?: string) =>
    callDaemonRpc<{ restarted: boolean }>("deployment.restart", {
      deploymentId,
      ...(workspaceId ? { workspaceId } : {}),
    }),

  deploymentRebuild: (deploymentId: string, workspaceId?: string) =>
    callDaemonRpc<{ rebuilt: boolean }>("deployment.rebuild", {
      deploymentId,
      ...(workspaceId ? { workspaceId } : {}),
    }),

  mcpRpc: (
    deploymentId: string,
    rpcMethod: string,
    params?: Record<string, unknown>,
  ) =>
    callDaemonRpc<Record<string, unknown> | null>(
      "mcp.rpc",
      { deploymentId, rpcMethod, params: params ?? {} },
      { timeoutMs: 120_000 },
    ),

  mcpListTools: (deploymentId: string) =>
    callDaemonRpc<
      Array<{ name: string; description?: string; inputSchema?: unknown }>
    >("mcp.listTools", { deploymentId }),

  workKick: () => callDaemonRpc<{ kicked: boolean }>("work.kick", {}),

  workCancel: (workSessionId: string) =>
    callDaemonRpc<{ cancelled: boolean }>("work.cancel", { workSessionId }),

  a2aKick: () => callDaemonRpc<{ kicked: boolean }>("a2a.kick", {}),

  liveOutputSnapshot: (taskId: string) =>
    callDaemonRpc<{ output: unknown }>("liveOutput.snapshot", { taskId }),

  sandboxPty: (
    sandboxId: string,
    action: string,
    params?: Record<string, unknown>,
  ) =>
    callDaemonRpc<unknown>("sandbox.pty", {
      sandboxId,
      action,
      ...(params ?? {}),
    }),

  sandboxProxy: (sandboxId: string, params?: Record<string, unknown>) =>
    callDaemonRpc<unknown>("sandbox.proxy", { sandboxId, ...(params ?? {}) }),
};

export async function streamDaemonLiveOutput(
  taskId: string,
  options: {
    endpointUrl?: string;
    signal?: AbortSignal;
    turnId?: string;
  } = {},
): Promise<Response> {
  const path = `/rpc/live-output?taskId=${encodeURIComponent(taskId)}`;
  try {
    const res = await daemonFetch("GET", path, {
      endpointUrl: options.endpointUrl,
      timeoutMs: 0,
      signal: options.signal,
    });
    if (res.ok && res.body) {
      return new Response(res.body, {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache, no-transform",
          connection: "keep-alive",
        },
      });
    }
  } catch {
    // Fall back to persisted DB event replay if daemon stream is unavailable.
  }

  const [a2aEvents, chatEvents] = await Promise.all([
    db.a2AEvent.findMany({
      where: { taskId },
      orderBy: { sequence: "asc" },
      take: 200,
    }),
    options.turnId
      ? db.chatRunEvent.findMany({
          where: { turnId: options.turnId },
          orderBy: { sequence: "asc" },
          take: 200,
        })
      : Promise.resolve([]),
  ]);

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const evt of a2aEvents) {
        controller.enqueue(
          encoder.encode(
            `id: ${evt.sequence}\nevent: replay\ndata: ${JSON.stringify(evt.payload)}\n\n`,
          ),
        );
      }
      for (const evt of chatEvents) {
        controller.enqueue(
          encoder.encode(
            `id: ${evt.sequence}\nevent: replay\ndata: ${JSON.stringify(evt.payload)}\n\n`,
          ),
        );
      }
      controller.enqueue(
        encoder.encode(
          `event: replay_end\ndata: ${JSON.stringify({ taskId, count: a2aEvents.length + chatEvents.length })}\n\n`,
        ),
      );
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      "x-toolplane-replay-fallback": "database",
    },
  });
}

export async function forwardDaemonMcpGatewayFetch(
  deploymentId: string,
  init: {
    method: string;
    pathSuffix: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    endpointUrl?: string;
  },
): Promise<Response> {
  const payload = JSON.stringify({
    deploymentId,
    method: init.method,
    pathSuffix: init.pathSuffix,
    headers: init.headers,
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
  return daemonFetch("POST", "/rpc/mcp-gateway", {
    endpointUrl: init.endpointUrl,
    body: payload,
    timeoutMs: 0,
    signal: init.signal,
  });
}
