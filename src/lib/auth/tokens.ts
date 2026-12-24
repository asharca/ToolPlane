import "server-only";
import { randomBytes } from "node:crypto";
import { workspaceAccessWhere } from "@/lib/workspace/scope";
import { db } from "@/lib/db";
import {
  generateScopedToken,
  generateToken,
  hashToken,
  isScopedTokenFormat,
  tokenPrefix,
} from "./token-format";
import { writeAudit } from "@/lib/observability/audit";

export {
  SCOPED_TOKEN_PREFIX,
  generateScopedToken,
  generateToken,
  hashToken,
  isScopedTokenFormat,
  tokenPrefix,
} from "./token-format";

export type ApiTokenScopeKind = "personal" | "scoped" | "toolkit";
export type ScopedToolMode = "all" | "readonly" | "allowlist";

export type VerifiedApiToken = {
  id: string;
  toolkitId: string | null;
  installationId: string | null;
  scopeKind: ApiTokenScopeKind;
  workspaceId: string | null;
  deploymentIds: string[];
  agentIds: string[];
  toolMode: ScopedToolMode;
  allowedTools: string[];
  rpmLimit: number | null;
  expiresAt: Date | null;
};

export type ApiTokenSummary = {
  id: string;
  userId: string;
  name: string;
  prefix: string;
  scopeKind: "personal" | "scoped";
  workspaceId: string | null;
  deploymentIds: string[];
  agentIds: string[];
  toolMode: ScopedToolMode;
  allowedTools: string[];
  rpmLimit: number | null;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
};

function normalizeScopedToolMode(
  value: string | null | undefined,
): ScopedToolMode {
  if (value === "readonly" || value === "allowlist") return value;
  return "all";
}

export function serializeApiTokenSummary(record: {
  id: string;
  userId: string;
  name: string;
  prefix: string;
  scopeKind: string;
  workspaceId: string | null;
  deploymentIds: string[];
  agentIds: string[];
  toolMode: string;
  allowedTools: string[];
  rpmLimit: number | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
}): ApiTokenSummary {
  return {
    id: record.id,
    userId: record.userId,
    name: record.name,
    prefix: record.prefix,
    scopeKind: record.scopeKind === "scoped" ? "scoped" : "personal",
    workspaceId: record.workspaceId,
    deploymentIds: record.deploymentIds,
    agentIds: record.agentIds,
    toolMode: normalizeScopedToolMode(record.toolMode),
    allowedTools: record.allowedTools,
    rpmLimit: record.rpmLimit,
    expiresAt: record.expiresAt ? record.expiresAt.toISOString() : null,
    revokedAt: record.revokedAt ? record.revokedAt.toISOString() : null,
    lastUsedAt: record.lastUsedAt ? record.lastUsedAt.toISOString() : null,
    createdAt: record.createdAt.toISOString(),
  };
}

export async function createApiToken(
  userId: string,
  name: string,
  options: { toolkitId?: string; expiresAt?: Date | null } = {},
) {
  const token = generateToken();
  const scopeKind: ApiTokenScopeKind = options.toolkitId
    ? "toolkit"
    : "personal";
  const record = await db.$transaction(async (tx) => {
    const record = await tx.apiToken.create({
      data: {
        userId,
        toolkitId: options.toolkitId,
        scopeKind,
        name: name.trim() || "Default token",
        prefix: tokenPrefix(token),
        tokenHash: hashToken(token),
        ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
      },
    });
    await writeAudit(tx, {
      actorId: userId,
      action: "credential.created",
      targetType: "apiToken",
      targetId: record.id,
    });
    return record;
  });
  return { token, record };
}

export async function createScopedApiToken(input: {
  userId: string;
  workspaceId: string;
  name: string;
  deploymentIds?: readonly string[];
  agentIds?: readonly string[];
  toolMode?: ScopedToolMode;
  allowedTools?: readonly string[];
  rpmLimit?: number | null;
  expiresAt?: Date | null;
}) {
  const token = generateScopedToken();
  const toolMode = normalizeScopedToolMode(input.toolMode);
  const deploymentIds = [...new Set(input.deploymentIds ?? [])];
  const agentIds = [...new Set(input.agentIds ?? [])];
  const allowedTools =
    toolMode === "allowlist" ? [...new Set(input.allowedTools ?? [])] : [];
  const record = await db.$transaction(async (tx) => {
    const created = await tx.apiToken.create({
      data: {
        userId: input.userId,
        workspaceId: input.workspaceId,
        scopeKind: "scoped",
        deploymentIds,
        agentIds,
        toolMode,
        allowedTools,
        rpmLimit: input.rpmLimit ?? null,
        expiresAt: input.expiresAt ?? null,
        name: input.name.trim() || "Scoped token",
        prefix: tokenPrefix(token),
        tokenHash: hashToken(token),
      },
    });
    await writeAudit(tx, {
      actorId: input.userId,
      workspaceId: input.workspaceId,
      action: "credential.created",
      targetType: "apiToken",
      targetId: created.id,
      changes: {
        scopeKind: "scoped",
        toolMode,
        deploymentCount: deploymentIds.length,
        agentCount: agentIds.length,
        rpmLimit: input.rpmLimit ?? null,
      },
    });
    return created;
  });
  return { token, record };
}

export function listApiTokens(userId: string) {
  return db.apiToken.findMany({
    where: { userId, revokedAt: null },
    orderBy: { createdAt: "desc" },
  });
}

export async function listWorkspaceTokens(input: {
  workspaceId: string;
  userId: string;
  includeAllWorkspaceScoped?: boolean;
  scopeKind?: "personal" | "scoped";
  includeRevoked?: boolean;
}) {
  const scopedFilter = {
    workspaceId: input.workspaceId,
    scopeKind: "scoped",
    ...(input.includeAllWorkspaceScoped ? {} : { userId: input.userId }),
  };
  const personalFilter = {
    userId: input.userId,
    scopeKind: "personal",
    workspaceId: null,
    toolkitId: null,
  };
  const scopeWhere =
    input.scopeKind === "personal"
      ? personalFilter
      : input.scopeKind === "scoped"
        ? scopedFilter
        : { OR: [scopedFilter, personalFilter] };

  const rows = await db.apiToken.findMany({
    where: {
      AND: [scopeWhere, ...(input.includeRevoked ? [] : [{ revokedAt: null }])],
    },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      userId: true,
      name: true,
      prefix: true,
      scopeKind: true,
      workspaceId: true,
      deploymentIds: true,
      agentIds: true,
      toolMode: true,
      allowedTools: true,
      rpmLimit: true,
      expiresAt: true,
      revokedAt: true,
      lastUsedAt: true,
      createdAt: true,
    },
  });
  return rows.map(serializeApiTokenSummary);
}

export async function revokeApiToken(
  userId: string,
  id: string,
): Promise<void> {
  await db.$transaction(async (tx) => {
    const result = await tx.apiToken.deleteMany({ where: { id, userId } });
    if (result.count)
      await writeAudit(tx, {
        actorId: userId,
        action: "credential.revoked",
        targetType: "apiToken",
        targetId: id,
      });
  });
}

export async function revokeWorkspaceApiToken(input: {
  workspaceId: string;
  actorUserId: string;
  tokenId: string;
  canManageWorkspaceTokens?: boolean;
}): Promise<{ id: string; revokedAt: Date } | null> {
  return db.$transaction(async (tx) => {
    const existing = await tx.apiToken.findFirst({
      where: {
        id: input.tokenId,
        OR: [
          {
            workspaceId: input.workspaceId,
            scopeKind: "scoped",
            ...(input.canManageWorkspaceTokens
              ? {}
              : { userId: input.actorUserId }),
          },
          {
            userId: input.actorUserId,
            scopeKind: "personal",
            workspaceId: null,
            toolkitId: null,
          },
        ],
      },
      select: { id: true, scopeKind: true, workspaceId: true, revokedAt: true },
    });
    if (!existing) return null;
    const now = existing.revokedAt ?? new Date();
    if (!existing.revokedAt) {
      await tx.apiToken.updateMany({
        where: { id: existing.id, revokedAt: null },
        data: {
          revokedAt: now,
          tokenHash: `revoked:${existing.id}:${randomBytes(16).toString("hex")}`,
        },
      });
      await writeAudit(tx, {
        actorId: input.actorUserId,
        workspaceId: existing.workspaceId ?? input.workspaceId,
        action: "credential.revoked",
        targetType: "apiToken",
        targetId: existing.id,
        changes: { scopeKind: existing.scopeKind },
      });
    }
    return { id: existing.id, revokedAt: now };
  });
}

export async function verifyApiTokenContext(authHeader: string | null) {
  if (!authHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  const token = match?.[1];
  if (!token) return null;

  const record = await db.apiToken.findUnique({
    where: { tokenHash: hashToken(token) },
    include: { user: true, installation: true },
  });
  if (!record) return null;

  const now = new Date();
  if (
    record.revokedAt !== null ||
    record.user.status === "suspended" ||
    (record.expiresAt && record.expiresAt <= now)
  )
    return null;
  if (
    record.installationId &&
    (record.installation?.status !== "active" ||
      record.installation.userId !== record.userId ||
      record.installation.toolkitId !== record.toolkitId)
  )
    return null;
  if (record.toolkitId) {
    const allowed = await db.toolkit.findFirst({
      where: {
        id: record.toolkitId,
        enabled: true,
        workspace: workspaceAccessWhere(record.userId),
      },
      select: { id: true },
    });
    if (!allowed) return null;
  }

  const scopeKind: ApiTokenScopeKind =
    record.toolkitId || record.scopeKind === "toolkit"
      ? "toolkit"
      : record.scopeKind === "scoped" ||
          record.workspaceId !== null ||
          isScopedTokenFormat(token)
        ? "scoped"
        : "personal";

  if (scopeKind === "scoped") {
    if (!record.workspaceId) return null;
    const workspaceAllowed = await db.workspace.findFirst({
      where: {
        id: record.workspaceId,
        ...workspaceAccessWhere(record.userId),
      },
      select: { id: true },
    });
    if (!workspaceAllowed) return null;
  }

  const used = await db.apiToken.updateMany({
    where: {
      id: record.id,
      revokedAt: null,
      user: { status: { not: "suspended" } },
      ...(record.installationId
        ? {
            installation: {
              is: { id: record.installationId, status: "active" },
            },
          }
        : {}),
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    data: { lastUsedAt: now },
  });
  if (used.count !== 1) return null;
  if (record.installationId)
    await db.toolkitInstallation.updateMany({
      where: { id: record.installationId, status: "active" },
      data: { lastUsedAt: now },
    });
  return {
    user: record.user,
    token: {
      id: record.id,
      toolkitId: record.toolkitId,
      installationId: record.installationId,
      scopeKind,
      workspaceId: record.workspaceId,
      deploymentIds: record.deploymentIds,
      agentIds: record.agentIds,
      toolMode: normalizeScopedToolMode(record.toolMode),
      allowedTools: record.allowedTools,
      rpmLimit: record.rpmLimit,
      expiresAt: record.expiresAt,
    } satisfies VerifiedApiToken,
  };
}

export async function verifyApiToken(authHeader: string | null) {
  const context = await verifyApiTokenContext(authHeader);
  // User-only consumers are account-level; scoped consumers must keep context.
  return context &&
    !context.token.toolkitId &&
    context.token.scopeKind === "personal"
    ? context.user
    : null;
}
