import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { db } from "@/lib/db";
import {
  resolveWorkspaceScope,
  workspaceAccessWhere,
} from "@/lib/workspace/scope";
import { recordEvent } from "@/lib/observability/events";
import { sanitizeLog } from "@/lib/observability/redaction";

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function gatewayArgumentHash(toolName: string, args: unknown): string {
  return createHash("sha256")
    .update(canonical([toolName, args ?? {}]))
    .digest("hex");
}

const approvalSubscribers = new Map<string, Set<() => void>>();

export function subscribeGatewayApproval(
  approvalId: string,
  listener: () => void,
): () => void {
  let set = approvalSubscribers.get(approvalId);
  if (!set) {
    set = new Set();
    approvalSubscribers.set(approvalId, set);
  }
  set.add(listener);
  return () => {
    const current = approvalSubscribers.get(approvalId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) approvalSubscribers.delete(approvalId);
  };
}

export function notifyGatewayApproval(approvalId: string): void {
  const listeners = approvalSubscribers.get(approvalId);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* ignore listener errors */
    }
  }
}

export async function createMcpGatewayApproval(input: {
  workspaceId: string;
  deploymentId: string;
  actorId?: string | null;
  tokenId?: string | null;
  toolName: string;
  argumentsObj: Record<string, unknown>;
  secrets?: readonly string[];
  ttlMs?: number;
}) {
  const argumentHash = gatewayArgumentHash(input.toolName, input.argumentsObj);
  const argumentSummary = JSON.stringify(
    sanitizeLog(input.argumentsObj, input.secrets ?? []).data,
  ).slice(0, 2000);
  const shortCode = randomBytes(5).toString("hex");
  const expiresAt = new Date(Date.now() + (input.ttlMs ?? 120_000));

  const approval = await db.mcpGatewayApproval.create({
    data: {
      workspaceId: input.workspaceId,
      deploymentId: input.deploymentId,
      actorId: input.actorId ?? null,
      tokenId: input.tokenId ?? null,
      toolName: input.toolName,
      argumentHash,
      argumentSummary,
      shortCode,
      status: "pending",
      expiresAt,
    },
  });

  await recordEvent({
    domain: "mcp",
    eventName: "gateway.approval_requested",
    outcome: "success",
    workspaceId: input.workspaceId,
    deploymentId: input.deploymentId,
    actorId: input.actorId ?? undefined,
    tokenId: input.tokenId ?? undefined,
    toolName: input.toolName,
    secrets: input.secrets,
    attributes: {
      approvalId: approval.id,
      shortCode: approval.shortCode,
      argumentHash,
      ...(input.tokenId ? { tokenId: input.tokenId } : {}),
    },
  });

  return approval;
}

export async function consumeMcpGatewayApproval(input: {
  approvalId: string;
  workspaceId: string;
  deploymentId: string;
  actorId?: string | null;
  tokenId?: string | null;
  toolName: string;
  argumentsObj: Record<string, unknown>;
  secrets?: readonly string[];
}): Promise<{ consumed: boolean }> {
  const argumentHash = gatewayArgumentHash(input.toolName, input.argumentsObj);
  const now = new Date();
  const updated = await db.$transaction((tx) =>
    tx.mcpGatewayApproval.updateMany({
      where: {
        id: input.approvalId,
        workspaceId: input.workspaceId,
        deploymentId: input.deploymentId,
        actorId: input.actorId ?? null,
        tokenId: input.tokenId ?? null,
        toolName: input.toolName,
        argumentHash,
        status: "approved",
        consumedAt: null,
        expiresAt: { gt: now },
      },
      data: {
        status: "consumed",
        consumedAt: now,
      },
    }),
  );
  const consumed = updated.count === 1;
  await recordEvent({
    domain: "mcp",
    eventName: consumed
      ? "gateway.approval_consumed"
      : "gateway.approval_denied",
    outcome: consumed ? "success" : "denied",
    ...(consumed ? {} : { errorCode: "TOOL_APPROVAL_DENIED", httpStatus: 403 }),
    workspaceId: input.workspaceId,
    deploymentId: input.deploymentId,
    actorId: input.actorId ?? undefined,
    tokenId: input.tokenId ?? undefined,
    toolName: input.toolName,
    secrets: input.secrets,
    attributes: {
      approvalId: input.approvalId,
      argumentHash,
      ...(input.tokenId ? { tokenId: input.tokenId } : {}),
    },
  });
  return { consumed };
}

export async function waitForMcpGatewayApprovalDecision(
  approvalId: string,
  expiresAt: Date,
  signal?: AbortSignal,
): Promise<"approved" | "denied" | "expired" | "aborted"> {
  let wake: (() => void) | null = null;
  const unsubscribe = subscribeGatewayApproval(approvalId, () => {
    wake?.();
    wake = null;
  });
  try {
    while (true) {
      if (signal?.aborted) return "aborted";
      const row = await db.mcpGatewayApproval.findUnique({
        where: { id: approvalId },
        select: { status: true, expiresAt: true, consumedAt: true },
      });
      if (!row) return "denied";
      if (
        row.status === "approved" &&
        !row.consumedAt &&
        row.expiresAt > new Date()
      ) {
        return "approved";
      }
      if (row.status === "denied" || row.status === "consumed") {
        return "denied";
      }
      const remainingMs = Math.min(
        expiresAt.getTime() - Date.now(),
        row.expiresAt.getTime() - Date.now(),
      );
      if (remainingMs <= 0 || row.status === "expired") {
        return "expired";
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(
          () => {
            wake = null;
            signal?.removeEventListener("abort", onAbort);
            resolve();
          },
          Math.min(500, remainingMs),
        );
        const onAbort = () => {
          clearTimeout(timer);
          wake = null;
          resolve();
        };
        wake = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  } finally {
    unsubscribe();
  }
}

export type GatewayApprovalDecisionResult =
  | { ok: true; id: string; status: "approved" | "denied" }
  | { ok: false; reason: "not_found" | "not_pending" | "expired" };

export async function decideMcpGatewayApproval(input: {
  id: string;
  decision: "approve" | "deny";
  workspaceId: string;
  actorId: string;
  canManageWorkspace?: boolean;
}): Promise<GatewayApprovalDecisionResult> {
  const result = await db.$transaction(async (tx) => {
    const existing = await tx.mcpGatewayApproval.findFirst({
      where: {
        id: input.id,
        workspaceId: input.workspaceId,
        ...(input.canManageWorkspace ? {} : { actorId: input.actorId }),
      },
    });
    if (!existing) return { ok: false, reason: "not_found" } as const;
    const scope = await resolveWorkspaceScope(
      { id: input.workspaceId },
      input.actorId,
      "read",
      tx,
    );
    if (!scope) return { ok: false, reason: "not_found" } as const;
    const capability =
      existing.actorId === input.actorId
        ? "read"
        : scope.permissions.includes("agents")
          ? "agents"
          : "resources";
    const now = new Date();
    if (existing.expiresAt <= now && existing.status === "pending") {
      await tx.mcpGatewayApproval.updateMany({
        where: { id: existing.id, status: "pending" },
        data: { status: "expired" },
      });
      return { ok: false, reason: "expired" } as const;
    }
    if (existing.status !== "pending" || existing.consumedAt) {
      return { ok: false, reason: "not_pending" } as const;
    }
    const nextStatus = input.decision === "approve" ? "approved" : "denied";
    const updated = await tx.mcpGatewayApproval.updateMany({
      where: {
        id: existing.id,
        workspaceId: input.workspaceId,
        deployment: {
          workspaceId: input.workspaceId,
          workspace: workspaceAccessWhere(input.actorId, capability),
        },
        status: "pending",
        consumedAt: null,
        expiresAt: { gt: now },
      },
      data: {
        status: nextStatus,
        decidedAt: now,
        decidedBy: input.actorId,
      },
    });
    if (updated.count !== 1) {
      return { ok: false, reason: "not_pending" } as const;
    }
    await recordEvent({
      domain: "mcp",
      eventName: "gateway.approval_decided",
      outcome: input.decision === "approve" ? "success" : "denied",
      workspaceId: existing.workspaceId,
      deploymentId: existing.deploymentId,
      actorId: input.actorId,
      tokenId: existing.tokenId ?? undefined,
      toolName: existing.toolName,
      attributes: {
        approvalId: existing.id,
        decision: input.decision,
        ...(existing.tokenId ? { tokenId: existing.tokenId } : {}),
      },
    });
    return {
      ok: true,
      id: existing.id,
      status: nextStatus,
    } as const;
  });
  if (result.ok) {
    notifyGatewayApproval(result.id);
  }
  return result;
}
