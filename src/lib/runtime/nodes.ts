import "server-only";
import { randomUUID } from "node:crypto";
import os from "node:os";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { logSystemEvent } from "@/lib/observability/system";
import { getProcessRole } from "./role";

export const RUNTIME_NODE_HEARTBEAT_INTERVAL_MS = 5_000;
export const RUNTIME_NODE_READY_WINDOW_MS = 20_000;
export const RUNTIME_NODE_STALE_OFFLINE_MS = 30_000;

export type RuntimeNodeStatus = "ready" | "draining" | "offline";

export type RuntimeNodeSummary = {
  id: string;
  nodeId: string;
  role: string;
  domain: string;
  endpointUrl: string | null;
  status: string;
  activeOperations: number;
  lastHeartbeatAt: Date;
  startedAt: Date;
  updatedAt: Date;
};

const g = globalThis as typeof globalThis & {
  __toolplaneRuntimeNodeId?: string;
  __toolplaneNodeHeartbeatTimer?: ReturnType<typeof setInterval>;
};

export function getRuntimeNodeId(): string {
  if (!g.__toolplaneRuntimeNodeId) {
    const envId = process.env.TOOLPLANE_RUNTIME_NODE_ID?.trim();
    g.__toolplaneRuntimeNodeId =
      envId || `${os.hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
  }
  return g.__toolplaneRuntimeNodeId;
}

export function getRuntimeDomain(): string {
  return process.env.TOOLPLANE_RUNTIME_DOMAIN?.trim() || "default";
}

export function getRuntimeEndpointUrl(): string | null {
  const explicit = process.env.TOOLPLANE_RUNTIME_ENDPOINT_URL?.trim();
  if (explicit) return explicit;
  const port = Number.parseInt(
    process.env.TOOLPLANE_RUNTIME_DAEMON_PORT || "",
    10,
  );
  if (Number.isInteger(port) && port > 0 && port <= 65535) {
    const host =
      process.env.TOOLPLANE_RUNTIME_ADVERTISE_HOST?.trim() || "127.0.0.1";
    return `http://${host}:${port}`;
  }
  return null;
}

export async function registerRuntimeNode(options?: {
  nodeId?: string;
  role?: string;
  domain?: string;
  endpointUrl?: string | null;
  capabilities?: Record<string, unknown>;
  activeOperations?: number;
}): Promise<RuntimeNodeSummary> {
  const nodeId = options?.nodeId ?? getRuntimeNodeId();
  const role = options?.role ?? getProcessRole();
  const domain = options?.domain ?? getRuntimeDomain();
  const endpointUrl =
    options?.endpointUrl !== undefined
      ? options.endpointUrl
      : getRuntimeEndpointUrl();
  const capabilities = {
    mcp: true,
    sandbox: true,
    work: true,
    a2a: true,
    ...(options?.capabilities ?? {}),
    gracefulShutdown: false,
  } as Prisma.InputJsonValue;
  const now = new Date();
  return db.runtimeNode.upsert({
    where: { nodeId },
    create: {
      nodeId,
      role,
      domain,
      endpointUrl,
      capabilities,
      status: "ready",
      activeOperations: options?.activeOperations ?? 0,
      lastHeartbeatAt: now,
      startedAt: now,
    },
    update: {
      role,
      domain,
      endpointUrl,
      capabilities,
      status: "ready",
      activeOperations: options?.activeOperations ?? 0,
      lastHeartbeatAt: now,
    },
  });
}

export async function heartbeatRuntimeNode(
  nodeId = getRuntimeNodeId(),
  activeOperations = 0,
): Promise<void> {
  await db.runtimeNode.updateMany({
    where: { nodeId, status: "ready" },
    data: {
      activeOperations,
      lastHeartbeatAt: new Date(),
    },
  });
}

export async function setRuntimeNodeStatus(
  status: RuntimeNodeStatus,
  nodeId = getRuntimeNodeId(),
  activeOperations?: number,
  options?: { gracefulShutdown?: boolean },
): Promise<void> {
  if (options?.gracefulShutdown !== undefined) {
    const existing = await db.runtimeNode.findUnique({
      where: { nodeId },
      select: { capabilities: true },
    });
    const baseCaps =
      existing?.capabilities &&
      typeof existing.capabilities === "object" &&
      !Array.isArray(existing.capabilities)
        ? (existing.capabilities as Record<string, unknown>)
        : {};
    await db.runtimeNode.updateMany({
      where: { nodeId },
      data: {
        status,
        ...(activeOperations !== undefined ? { activeOperations } : {}),
        capabilities: {
          ...baseCaps,
          gracefulShutdown: options.gracefulShutdown,
        } as Prisma.InputJsonValue,
        lastHeartbeatAt: new Date(),
      },
    });
    return;
  }
  await db.runtimeNode.updateMany({
    where: { nodeId },
    data: {
      status,
      ...(activeOperations !== undefined ? { activeOperations } : {}),
      lastHeartbeatAt: new Date(),
    },
  });
}

export async function sweepStaleRuntimeNodes(
  domain = getRuntimeDomain(),
  staleMs = RUNTIME_NODE_STALE_OFFLINE_MS,
): Promise<number> {
  const cutoff = new Date(Date.now() - staleMs);
  const stale = await db.runtimeNode.findMany({
    where: {
      domain,
      status: { in: ["ready", "draining"] },
      lastHeartbeatAt: { lt: cutoff },
    },
    select: { id: true, nodeId: true, lastHeartbeatAt: true },
  });
  if (!stale.length) return 0;
  const updated = await db.runtimeNode.updateMany({
    where: {
      id: { in: stale.map((n) => n.id) },
      status: { in: ["ready", "draining"] },
      lastHeartbeatAt: { lt: cutoff },
    },
    data: { status: "offline" },
  });
  if (updated.count > 0) {
    logSystemEvent("runtime.node.offline", {
      domain: "runtime",
      level: "warn",
      errorCode: "RUNTIME_NODE_OFFLINE",
      attributes: {
        count: updated.count,
        nodeIds: stale.map((n) => n.nodeId).slice(0, 20),
      },
    });
  }
  return updated.count;
}

export async function selectActiveRuntimeNode(
  domain = getRuntimeDomain(),
  windowMs = RUNTIME_NODE_READY_WINDOW_MS,
): Promise<RuntimeNodeSummary | null> {
  const cutoff = new Date(Date.now() - windowMs);
  return db.runtimeNode.findFirst({
    where: {
      domain,
      status: "ready",
      lastHeartbeatAt: { gt: cutoff },
    },
    orderBy: [{ activeOperations: "asc" }, { lastHeartbeatAt: "desc" }],
  });
}

export async function hasHealthyRuntimeNode(
  domain = getRuntimeDomain(),
  windowMs = RUNTIME_NODE_READY_WINDOW_MS,
): Promise<boolean> {
  const node = await selectActiveRuntimeNode(domain, windowMs);
  return node !== null;
}

export async function listRuntimeNodes(
  domain?: string,
): Promise<RuntimeNodeSummary[]> {
  return db.runtimeNode.findMany({
    where: domain ? { domain } : undefined,
    orderBy: [{ status: "asc" }, { lastHeartbeatAt: "desc" }],
  });
}

export function startRuntimeNodeHeartbeat(options: {
  getActiveOperations: () => number;
  canHeartbeat: () => boolean;
  domain?: string;
}): () => void {
  if (g.__toolplaneNodeHeartbeatTimer) {
    clearInterval(g.__toolplaneNodeHeartbeatTimer);
  }
  let ticks = 0;
  g.__toolplaneNodeHeartbeatTimer = setInterval(() => {
    if (!options.canHeartbeat()) return;
    ticks += 1;
    void heartbeatRuntimeNode(
      getRuntimeNodeId(),
      options.getActiveOperations(),
    ).catch((error) => {
      logSystemEvent("runtime.node.heartbeat_failed", {
        domain: "runtime",
        level: "warn",
        error,
      });
    });
    if (ticks % 6 === 0) {
      void sweepStaleRuntimeNodes(options.domain).catch(() => undefined);
    }
  }, RUNTIME_NODE_HEARTBEAT_INTERVAL_MS);
  g.__toolplaneNodeHeartbeatTimer.unref?.();
  return () => stopRuntimeNodeHeartbeat();
}

export function stopRuntimeNodeHeartbeat(): void {
  if (g.__toolplaneNodeHeartbeatTimer) {
    clearInterval(g.__toolplaneNodeHeartbeatTimer);
    g.__toolplaneNodeHeartbeatTimer = undefined;
  }
}
