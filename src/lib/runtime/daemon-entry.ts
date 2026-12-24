import "server-only";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { db } from "@/lib/db";
import { logSystemEvent } from "@/lib/observability/system";
import { verifyDaemonAuthHeaders } from "./daemon-auth";
import {
  getRuntimeNodeId,
  registerRuntimeNode,
  setRuntimeNodeStatus,
} from "./nodes";
import { ownership } from "./ownership-state";
import { shutdownRuntimeOwner, startRuntimeOwner } from "./owner";
import { registerNodeOwned } from "./boot";
import { getProcessRole } from "./role";

const MAX_RPC_BODY_BYTES = 2 * 1024 * 1024;

type DaemonServerHandle = {
  server: http.Server;
  port: number;
  host: string;
  close: () => Promise<void>;
};

const g = globalThis as typeof globalThis & {
  __toolplaneDaemonServer?: DaemonServerHandle;
};

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_RPC_BODY_BYTES) {
      throw new Error("RPC_BODY_TOO_LARGE");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()];
  if (Array.isArray(raw)) return raw[0];
  return raw;
}

async function resolveDeploymentSpawn(deploymentId: string) {
  const dep = await db.deployment.findUnique({
    where: { id: deploymentId },
    include: {
      server: { select: { name: true } },
      sandbox: { select: { id: true, kind: true, config: true } },
    },
  });
  if (!dep) throw new Error("DEPLOYMENT_NOT_FOUND");
  if (dep.source === "sandbox") {
    const { resolveSpawnSpec } = await import("@/lib/process/spawn-spec");
    return { dep, spec: resolveSpawnSpec(dep) };
  }
  const { resolveMcpConnectionSpawnSpec } = await import(
    "@/lib/process/mcp-credentials"
  );
  const resolved = await resolveMcpConnectionSpawnSpec({
    workspaceId: dep.workspaceId,
    deploymentId: dep.id,
  });
  return { dep, spec: resolved.spec };
}

export async function dispatchDaemonRpc(
  method: string,
  params: Record<string, unknown>,
  onDrainRequested?: (opts: { timeoutMs: number; exit: boolean }) => void,
): Promise<unknown> {
  switch (method) {
    case "daemon.health":
      return {
        ok: true,
        ready: ownership.status === "ready",
        role: getProcessRole(),
        nodeId: getRuntimeNodeId(),
        status: ownership.status,
        activeOperations: ownership.pending,
        uncertain: ownership.uncertain,
      };

    case "daemon.drain": {
      const timeoutMs =
        typeof params.timeoutMs === "number" && params.timeoutMs > 0
          ? Math.min(120_000, params.timeoutMs)
          : 30_000;
      const exit = params.exit === true;
      await setRuntimeNodeStatus("draining", undefined, ownership.pending);
      const clean = await shutdownRuntimeOwner();
      onDrainRequested?.({ timeoutMs, exit });
      return { clean, status: ownership.status };
    }

    case "supervisor.status": {
      const deploymentId = String(params.deploymentId || "");
      const { liveStatus, getDeploymentRuntimeSnapshot } = await import(
        "@/lib/process/supervisor"
      );
      return {
        status: liveStatus(deploymentId),
        snapshot: getDeploymentRuntimeSnapshot(deploymentId),
      };
    }

    case "supervisor.effectiveStatuses": {
      const deployments = Array.isArray(params.deployments)
        ? (params.deployments as Array<{ id: string; status: string }>)
        : [];
      const { effectiveStatuses } = await import("@/lib/process/supervisor");
      return Object.fromEntries(effectiveStatuses(deployments));
    }

    case "supervisor.logs": {
      const deploymentId = String(params.deploymentId || "");
      const lines =
        typeof params.lines === "number" && params.lines > 0
          ? Math.min(2000, params.lines)
          : 200;
      const { readRuntimeLog } = await import(
        "@/lib/process/supervisor/snapshots"
      );
      const raw = readRuntimeLog(deploymentId);
      const text = raw.split("\n").slice(-lines).join("\n");
      return { text, generation: null };
    }

    case "supervisor.snapshot": {
      const deploymentId = String(params.deploymentId || "");
      const { getDeploymentRuntimeSnapshot } = await import(
        "@/lib/process/supervisor"
      );
      return getDeploymentRuntimeSnapshot(deploymentId);
    }

    case "supervisor.logChunk": {
      const deploymentId = String(params.deploymentId || "");
      const { getDeploymentRuntimeLogChunk } = await import(
        "@/lib/process/supervisor"
      );
      return getDeploymentRuntimeLogChunk(deploymentId, {
        ...(typeof params.generation === "string"
          ? { generation: params.generation }
          : {}),
        ...(typeof params.cursor === "number" ? { cursor: params.cursor } : {}),
        ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
      });
    }

    case "deployment.start": {
      const deploymentId = String(params.deploymentId || "");
      const { startProcess } = await import("@/lib/process/supervisor");
      const { dep, spec } = await resolveDeploymentSpawn(deploymentId);
      await startProcess(dep.id, spec, {
        workspaceId: dep.workspaceId,
        ...(typeof params.awaitReady === "boolean"
          ? { awaitReady: params.awaitReady }
          : {}),
      });
      return { started: true };
    }

    case "deployment.stop": {
      const deploymentId = String(params.deploymentId || "");
      const { stopProcess } = await import("@/lib/process/supervisor");
      await stopProcess(deploymentId);
      return { stopped: true };
    }

    case "deployment.kill": {
      const deploymentId = String(params.deploymentId || "");
      const { killProcess } = await import("@/lib/process/supervisor");
      await killProcess(deploymentId, {
        ...(typeof params.preventRestart === "boolean"
          ? { preventRestart: params.preventRestart }
          : {}),
        ...(typeof params.finalStatus === "string"
          ? { finalStatus: params.finalStatus }
          : {}),
      });
      return { killed: true };
    }

    case "deployment.restart": {
      const deploymentId = String(params.deploymentId || "");
      const { restartProcess } = await import("@/lib/process/supervisor");
      const { dep, spec } = await resolveDeploymentSpawn(deploymentId);
      await restartProcess(dep.id, spec, {
        workspaceId: dep.workspaceId,
      });
      return { restarted: true };
    }

    case "deployment.rebuild": {
      const deploymentId = String(params.deploymentId || "");
      const { restartProcess } = await import("@/lib/process/supervisor");
      const { dep, spec } = await resolveDeploymentSpawn(deploymentId);
      await restartProcess(dep.id, spec, {
        workspaceId: dep.workspaceId,
        awaitReady: true,
      });
      return { rebuilt: true };
    }

    case "mcp.rpc": {
      const deploymentId = String(params.deploymentId || "");
      const rpcMethod = String(params.rpcMethod || "");
      const rpcParams =
        params.params && typeof params.params === "object"
          ? (params.params as Record<string, unknown>)
          : undefined;
      const { mcpRpc } = await import("@/lib/process/mcp-client");
      return mcpRpc(deploymentId, rpcMethod, rpcParams);
    }

    case "mcp.listTools": {
      const deploymentId = String(params.deploymentId || "");
      const { listMcpTools } = await import("@/lib/process/mcp-client");
      return listMcpTools(deploymentId);
    }

    case "work.kick": {
      const { kickWorkCoordinator } = await import("@/lib/work/coordinator");
      kickWorkCoordinator();
      return { kicked: true };
    }

    case "work.cancel": {
      const workSessionId = String(params.workSessionId || "");
      const { abortWorkRun } = await import("@/lib/work/run-control");
      return { cancelled: abortWorkRun(workSessionId) };
    }

    case "a2a.kick": {
      const { wakeAgentWorker } = await import("@/lib/agents/execution/worker");
      wakeAgentWorker();
      return { kicked: true };
    }

    case "liveOutput.snapshot": {
      const taskId = String(params.taskId || "");
      const { taskOutput } = await import("@/lib/agents/execution/live-output");
      return { output: taskOutput(taskId) };
    }

    case "sandbox.pty": {
      const sandboxId = String(params.sandboxId || "");
      const action = String(params.action || "status");
      const { beginAgentConversationSandboxAccess } = await import(
        "@/lib/sandboxes/activity"
      );
      if (action === "activity") {
        const release = beginAgentConversationSandboxAccess(sandboxId);
        release();
      }
      return { ok: true, sandboxId, action };
    }

    case "sandbox.proxy": {
      const sandboxId = String(params.sandboxId || "");
      return { ok: true, sandboxId, status: ownership.status };
    }

    default:
      throw new Error(`UNKNOWN_RPC_METHOD:${method}`);
  }
}

export async function createDaemonControlServer(
  options: {
    host?: string;
    port?: number;
    authSecret?: string;
    onDrainRequested?: (opts: { timeoutMs: number; exit: boolean }) => void;
  } = {},
): Promise<DaemonServerHandle> {
  const host =
    options.host ??
    process.env.TOOLPLANE_RUNTIME_DAEMON_HOST?.trim() ??
    "127.0.0.1";
  const port =
    options.port ??
    (Number.parseInt(process.env.TOOLPLANE_RUNTIME_DAEMON_PORT || "", 10) ||
      3001);

  const server = http.createServer(async (req, res) => {
    const method = (req.method || "GET").toUpperCase();
    const urlPath = req.url || "/";
    const pathname = urlPath.split("?")[0] || "/";

    if (method === "GET" && pathname === "/health") {
      return json(res, 200, {
        ok: true,
        ready: ownership.status === "ready",
        role: getProcessRole(),
        nodeId: getRuntimeNodeId(),
        status: ownership.status,
        activeOperations: ownership.pending,
        uncertain: ownership.uncertain,
      });
    }

    if (method === "GET" && pathname === "/ready") {
      const ready = ownership.status === "ready";
      return json(res, ready ? 200 : 503, {
        ready,
        status: ownership.status,
        nodeId: getRuntimeNodeId(),
      });
    }

    let body = "";
    if (method === "POST") {
      try {
        body = await readBody(req);
      } catch {
        return json(res, 413, { ok: false, error: "Payload too large" });
      }
    }

    const authorized = verifyDaemonAuthHeaders({
      method,
      path: urlPath,
      body,
      authHeader: headerValue(req, "x-toolplane-daemon-auth"),
      tsHeader: headerValue(req, "x-toolplane-daemon-ts"),
      secret: options.authSecret,
    });
    if (!authorized) {
      return json(res, 401, {
        ok: false,
        error: "Unauthorized daemon request",
      });
    }

    if (method === "POST" && pathname === "/drain") {
      let parsed: { timeoutMs?: number; exit?: boolean } = {};
      try {
        parsed = body ? (JSON.parse(body) as typeof parsed) : {};
      } catch {
        return json(res, 400, { ok: false, error: "Invalid JSON" });
      }
      const timeoutMs =
        typeof parsed.timeoutMs === "number" && parsed.timeoutMs > 0
          ? Math.min(120_000, parsed.timeoutMs)
          : 30_000;
      const exit = parsed.exit === true;
      await setRuntimeNodeStatus("draining", undefined, ownership.pending);
      const clean = await shutdownRuntimeOwner();
      options.onDrainRequested?.({ timeoutMs, exit });
      return json(res, 200, { ok: true, clean, status: ownership.status });
    }

    if (method === "GET" && pathname === "/rpc/live-output") {
      const params = new URL(urlPath, "http://127.0.0.1").searchParams;
      const taskId = params.get("taskId") || "";
      if (!taskId) {
        return json(res, 400, { ok: false, error: "taskId is required" });
      }
      const { subscribeTaskOutput, taskOutput } = await import(
        "@/lib/agents/execution/live-output"
      );
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
      const sendSnapshot = () => {
        const snapshot = taskOutput(taskId);
        res.write(
          `event: snapshot\ndata: ${JSON.stringify({ taskId, output: snapshot })}\n\n`,
        );
        return snapshot;
      };
      const initial = sendSnapshot();
      if (initial?.done) {
        res.end();
        return;
      }
      const unsubscribe = subscribeTaskOutput((changedTaskId) => {
        if (changedTaskId !== taskId) return;
        const latest = sendSnapshot();
        if (latest?.done) {
          unsubscribe();
          res.end();
        }
      });
      req.on("close", () => {
        unsubscribe();
      });
      return;
    }

    if (method === "POST" && pathname === "/rpc/mcp-gateway") {
      let parsed: {
        deploymentId?: unknown;
        method?: unknown;
        pathSuffix?: unknown;
        headers?: unknown;
        body?: unknown;
      } = {};
      try {
        parsed = body ? (JSON.parse(body) as typeof parsed) : {};
      } catch {
        return json(res, 400, { ok: false, error: "Invalid JSON" });
      }
      const deploymentId =
        typeof parsed.deploymentId === "string"
          ? parsed.deploymentId.trim()
          : "";
      if (!deploymentId) {
        return json(res, 400, { ok: false, error: "deploymentId is required" });
      }
      const rpcMethod =
        typeof parsed.method === "string" &&
        ["GET", "POST", "DELETE"].includes(parsed.method.toUpperCase())
          ? parsed.method.toUpperCase()
          : "POST";
      const rawSuffix =
        typeof parsed.pathSuffix === "string" ? parsed.pathSuffix : "";
      const pathSuffix = rawSuffix.replace(/^\/+/, "");
      if (
        pathSuffix.includes("..") ||
        pathSuffix.includes("//") ||
        pathSuffix.includes("@")
      ) {
        return json(res, 400, { ok: false, error: "Invalid pathSuffix" });
      }

      const { livePort } = await import("@/lib/process/supervisor");
      const port = livePort(deploymentId);
      if (!port) {
        return json(res, 503, {
          ok: false,
          error: "MCP process is not running",
          code: "DEPLOYMENT_NOT_RUNNING",
        });
      }

      const forwardHeaders: Record<string, string> = {};
      if (
        parsed.headers &&
        typeof parsed.headers === "object" &&
        !Array.isArray(parsed.headers)
      ) {
        for (const [k, v] of Object.entries(parsed.headers)) {
          if (typeof v !== "string") continue;
          const lower = k.toLowerCase();
          if (
            [
              "host",
              "connection",
              "content-length",
              "transfer-encoding",
            ].includes(lower)
          ) {
            continue;
          }
          forwardHeaders[k] = v;
        }
      }

      const abortController = new AbortController();
      req.on("close", () => abortController.abort());
      try {
        const upstreamUrl = `http://127.0.0.1:${port}/${pathSuffix}`;
        const upstreamRes = await fetch(upstreamUrl, {
          method: rpcMethod,
          headers: forwardHeaders,
          ...(typeof parsed.body === "string" &&
          !["GET", "HEAD"].includes(rpcMethod)
            ? { body: parsed.body }
            : {}),
          signal: abortController.signal,
        });
        const responseHeaders: Record<string, string> = {};
        upstreamRes.headers.forEach((value, key) => {
          const lower = key.toLowerCase();
          if (
            ["transfer-encoding", "connection", "content-length"].includes(
              lower,
            )
          ) {
            return;
          }
          responseHeaders[key] = value;
        });
        res.writeHead(upstreamRes.status, responseHeaders);
        if (!upstreamRes.body) {
          res.end();
          return;
        }
        const reader = upstreamRes.body.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) res.write(value);
          }
          res.end();
        } catch {
          res.end();
        }
      } catch (error) {
        if (!res.headersSent) {
          return json(res, 502, {
            ok: false,
            error:
              error instanceof Error
                ? error.message
                : "Upstream gateway failed",
          });
        }
        res.end();
      }
      return;
    }

    if (method === "POST" && pathname === "/rpc") {
      let parsed: { method?: unknown; params?: unknown } = {};
      try {
        parsed = body ? (JSON.parse(body) as typeof parsed) : {};
      } catch {
        return json(res, 400, { ok: false, error: "Invalid JSON" });
      }
      if (typeof parsed.method !== "string" || !parsed.method.trim()) {
        return json(res, 400, { ok: false, error: "RPC method is required" });
      }
      const rpcParams =
        parsed.params &&
        typeof parsed.params === "object" &&
        !Array.isArray(parsed.params)
          ? (parsed.params as Record<string, unknown>)
          : {};
      try {
        const result = await dispatchDaemonRpc(
          parsed.method,
          rpcParams,
          options.onDrainRequested,
        );
        return json(res, 200, { ok: true, result });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const status = message.startsWith("UNKNOWN_RPC_METHOD:")
          ? 400
          : message === "DEPLOYMENT_NOT_FOUND"
            ? 404
            : 500;
        return json(res, status, {
          ok: false,
          error: message,
          code: status === 404 ? "NOT_FOUND" : "RPC_FAILED",
        });
      }
    }

    return json(res, 404, { ok: false, error: "Not found" });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const boundPort =
    address && typeof address === "object" ? address.port : port;
  const handle: DaemonServerHandle = {
    server,
    port: boundPort,
    host,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
  g.__toolplaneDaemonServer = handle;
  return handle;
}

export async function startRuntimeDaemon(): Promise<DaemonServerHandle> {
  if (!process.env.TOOLPLANE_PROCESS_ROLE) {
    process.env.TOOLPLANE_PROCESS_ROLE = "runtime";
  }
  const controlServer = await createDaemonControlServer({
    onDrainRequested: ({ exit }) => {
      if (exit) {
        void controlServer.close().finally(() => process.exit(0));
      }
    },
  });
  if (!process.env.TOOLPLANE_RUNTIME_ENDPOINT_URL) {
    const advertiseHost =
      process.env.TOOLPLANE_RUNTIME_ADVERTISE_HOST?.trim() || "127.0.0.1";
    process.env.TOOLPLANE_RUNTIME_ENDPOINT_URL = `http://${advertiseHost}:${controlServer.port}`;
  }
  await startRuntimeOwner(registerNodeOwned);
  await registerRuntimeNode({
    endpointUrl: process.env.TOOLPLANE_RUNTIME_ENDPOINT_URL,
    activeOperations: ownership.pending,
  });
  logSystemEvent("runtime.daemon.started", {
    domain: "runtime",
    attributes: {
      nodeId: getRuntimeNodeId(),
      port: controlServer.port,
      role: getProcessRole(),
    },
  });
  return controlServer;
}

export async function stopRuntimeDaemon(): Promise<boolean> {
  const clean = await shutdownRuntimeOwner();
  await g.__toolplaneDaemonServer?.close().catch(() => undefined);
  g.__toolplaneDaemonServer = undefined;
  return clean;
}
