import "server-only";
import type { McpToolDefinition } from "@/lib/process/mcp-tool-catalog";
import type { McpToolPolicy } from "@/lib/workspace/mcp-tool-exposure";
import type { RequestPrincipal } from "./request-user";
import type { ScopedToolMode } from "./tokens";

export type ScopedTokenInfo = {
  id: string;
  scopeKind: "personal" | "scoped" | "toolkit";
  workspaceId: string | null;
  deploymentIds: readonly string[];
  agentIds: readonly string[];
  toolMode: ScopedToolMode;
  allowedTools: readonly string[];
  rpmLimit: number | null;
  expiresAt?: Date | null;
};

export type ScopedTokenAccessTarget = {
  workspaceId: string;
  deploymentId?: string;
  agentId?: string;
};

export class ScopedTokenError extends Error {
  constructor(
    readonly code: string,
    readonly status: 403 | 429 = 403,
    readonly retryAfterSeconds?: number,
  ) {
    super(code);
    this.name = "ScopedTokenError";
  }
}

const READONLY_PREFIXES = new Set([
  "read",
  "get",
  "list",
  "search",
  "find",
  "grep",
  "ls",
  "describe",
  "inspect",
  "fetch",
  "view",
  "query",
  "check",
]);

const MUTATION_VERBS = new Set([
  "write",
  "writes",
  "edit",
  "edits",
  "delete",
  "deletes",
  "remove",
  "removes",
  "rm",
  "create",
  "creates",
  "update",
  "updates",
  "upsert",
  "upserts",
  "modify",
  "modifies",
  "invoke",
  "invokes",
  "set",
  "sets",
  "put",
  "puts",
  "post",
  "posts",
  "patch",
  "patches",
  "exec",
  "execute",
  "executes",
  "run",
  "runs",
  "shell",
  "bash",
  "eval",
  "drop",
  "drops",
  "insert",
  "inserts",
  "alter",
  "alters",
  "send",
  "sends",
  "publish",
  "publishes",
  "approve",
  "approves",
  "cancel",
  "cancels",
  "kill",
  "kills",
  "destroy",
  "destroys",
  "apply",
  "applies",
  "stop",
  "stops",
  "start",
  "starts",
  "restart",
  "restarts",
]);

export function isReadOnlyToolCandidate(tool: {
  name: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}): boolean {
  if (tool.annotations?.destructiveHint === true) return false;
  if (tool.annotations?.readOnlyHint === true) return true;
  if (tool.annotations?.readOnlyHint === false) return false;
  const segments = tool.name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (segments.length === 0) return false;
  return (
    READONLY_PREFIXES.has(segments[0]) &&
    !segments.some((segment) => MUTATION_VERBS.has(segment))
  );
}

export function assertScopedTokenAccess(
  principal: Pick<RequestPrincipal, "credential"> & {
    token: ScopedTokenInfo | null;
  },
  target: ScopedTokenAccessTarget,
): void {
  if (
    principal.credential === "session" ||
    principal.credential === "personal-token"
  ) {
    return;
  }
  if (principal.credential === "toolkit-token") {
    throw new ScopedTokenError("TOOLKIT_TOKEN_FORBIDDEN", 403);
  }
  const token = principal.token;
  if (token?.scopeKind !== "scoped" || !token.workspaceId) {
    throw new ScopedTokenError("TOKEN_WORKSPACE_FORBIDDEN", 403);
  }
  if (token.workspaceId !== target.workspaceId) {
    throw new ScopedTokenError("TOKEN_WORKSPACE_FORBIDDEN", 403);
  }
  if (
    target.deploymentId !== undefined &&
    token.deploymentIds.length > 0 &&
    !token.deploymentIds.includes(target.deploymentId)
  ) {
    throw new ScopedTokenError("TOKEN_DEPLOYMENT_FORBIDDEN", 403);
  }
  if (
    target.agentId !== undefined &&
    token.agentIds.length > 0 &&
    !token.agentIds.includes(target.agentId)
  ) {
    throw new ScopedTokenError("TOKEN_AGENT_FORBIDDEN", 403);
  }
}

function isExposed(policy: McpToolPolicy, name: string): boolean {
  return policy.mode === "all" || policy.allowedTools.includes(name);
}

export function intersectScopedToolPolicy(
  basePolicy: McpToolPolicy,
  token:
    | Pick<ScopedTokenInfo, "scopeKind" | "toolMode" | "allowedTools">
    | null
    | undefined,
  catalogTools?: readonly Pick<McpToolDefinition, "name" | "annotations">[],
): McpToolPolicy {
  if (token?.scopeKind !== "scoped" || token.toolMode === "all") {
    return basePolicy;
  }
  if (token.toolMode === "allowlist") {
    const allowedSet = new Set(token.allowedTools);
    if (basePolicy.mode === "all") {
      return {
        ...basePolicy,
        mode: "allowlist",
        allowedTools: [...allowedSet],
      };
    }
    return {
      ...basePolicy,
      mode: "allowlist",
      allowedTools: basePolicy.allowedTools.filter((name) =>
        allowedSet.has(name),
      ),
    };
  }
  // toolMode === "readonly"
  if (catalogTools !== undefined) {
    const allowed = catalogTools
      .filter(
        (tool) =>
          isExposed(basePolicy, tool.name) && isReadOnlyToolCandidate(tool),
      )
      .map((tool) => tool.name);
    return {
      ...basePolicy,
      mode: "allowlist",
      allowedTools: [...new Set(allowed)],
    };
  }
  if (basePolicy.mode === "allowlist") {
    const allowed = basePolicy.allowedTools.filter((name) =>
      isReadOnlyToolCandidate({ name }),
    );
    return {
      ...basePolicy,
      mode: "allowlist",
      allowedTools: [...new Set(allowed)],
    };
  }
  return {
    ...basePolicy,
    mode: "allowlist",
    allowedTools: [],
  };
}

export type ScopedTokenRpmResult =
  | {
      ok: true;
      limit?: number;
      remaining?: number;
      reset?: number;
      headers?: Headers;
    }
  | {
      ok: false;
      status: 429;
      errorCode: "TOKEN_RATE_LIMITED";
      headers: Headers;
    };

export async function takeScopedTokenRpm(
  token:
    | Pick<ScopedTokenInfo, "id" | "workspaceId" | "rpmLimit">
    | null
    | undefined,
  context?: {
    route?: string;
    deploymentId?: string;
    agentId?: string;
    secrets?: readonly string[];
  },
): Promise<ScopedTokenRpmResult> {
  if (
    !token ||
    token.rpmLimit === null ||
    token.rpmLimit === undefined ||
    !Number.isInteger(token.rpmLimit) ||
    token.rpmLimit <= 0
  ) {
    return { ok: true };
  }
  const { db } = await import("@/lib/db");
  const { recordEvent } = await import("@/lib/observability/events");
  const limit = token.rpmLimit;
  const seconds = 60;
  const nowMs = Date.now();
  const sizeMs = seconds * 1_000;
  const start = new Date(Math.floor(nowMs / sizeMs) * sizeMs);
  const expiresAt = new Date(start.getTime() + seconds * 2_000);
  const reset = Math.ceil((start.getTime() + sizeMs) / 1_000);
  const key = `scoped_token:${token.id}`;

  const rows = await db.$queryRaw<Array<{ count: number }>>`
    INSERT INTO "AgentApiUsageBucket" ("key", "windowStart", "windowSeconds", "count", "expiresAt")
    VALUES (${key}, ${start}, ${seconds}, 1, ${expiresAt})
    ON CONFLICT ("key", "windowStart", "windowSeconds") DO UPDATE
    SET "count" = "AgentApiUsageBucket"."count" + 1,
        "expiresAt" = EXCLUDED."expiresAt"
    WHERE "AgentApiUsageBucket"."count" < ${limit}
    RETURNING "count"
  `;

  if (!rows[0]) {
    const headers = new Headers({
      "retry-after": "60",
      "ratelimit-limit": String(limit),
      "ratelimit-remaining": "0",
      "ratelimit-reset": String(reset),
      "cache-control": "private, no-store",
    });
    await recordEvent({
      domain: context?.deploymentId
        ? "mcp"
        : context?.agentId
          ? "agent"
          : "http",
      eventName: "token.rate_limited",
      outcome: "denied",
      httpStatus: 429,
      errorCode: "TOKEN_RATE_LIMITED",
      path: context?.route,
      workspaceId: token.workspaceId ?? undefined,
      deploymentId: context?.deploymentId,
      tokenId: token.id,
      secrets: context?.secrets,
      attributes: {
        tokenId: token.id,
        rpmLimit: limit,
        ...(context?.agentId ? { agentId: context.agentId } : {}),
      },
    });
    return {
      ok: false,
      status: 429,
      errorCode: "TOKEN_RATE_LIMITED",
      headers,
    };
  }

  const count = Number(rows[0].count);
  const remaining = Math.max(0, limit - count);
  return {
    ok: true,
    limit,
    remaining,
    reset,
    headers: new Headers({
      "ratelimit-limit": String(limit),
      "ratelimit-remaining": String(remaining),
      "ratelimit-reset": String(reset),
    }),
  };
}

export async function logScopedTokenDenied(input: {
  workspaceId?: string;
  deploymentId?: string;
  agentId?: string;
  actorId?: string;
  tokenId?: string;
  route: string;
  method: string;
  errorCode: string;
  secrets?: readonly string[];
}): Promise<void> {
  const { recordEvent } = await import("@/lib/observability/events");
  await recordEvent({
    domain: input.deploymentId ? "mcp" : input.agentId ? "agent" : "http",
    eventName: "token.scope_denied",
    outcome: "denied",
    httpStatus: 403,
    errorCode: input.errorCode,
    method: input.method,
    path: input.route,
    workspaceId: input.workspaceId,
    deploymentId: input.deploymentId,
    actorId: input.actorId,
    tokenId: input.tokenId,
    secrets: input.secrets,
    attributes: {
      ...(input.tokenId ? { tokenId: input.tokenId } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
    },
  });
}

export async function verifyActiveScopedTokenById(
  tokenId: string,
  workspaceId: string,
): Promise<ScopedTokenInfo | null> {
  const { db } = await import("@/lib/db");
  const { workspaceAccessWhere } = await import("@/lib/workspace/scope");
  const now = new Date();
  const token = await db.apiToken.findFirst({
    where: {
      id: tokenId,
      scopeKind: "scoped",
      workspaceId,
      revokedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      user: { status: "active" },
    },
    select: {
      id: true,
      userId: true,
      scopeKind: true,
      workspaceId: true,
      deploymentIds: true,
      agentIds: true,
      toolMode: true,
      allowedTools: true,
      rpmLimit: true,
      expiresAt: true,
    },
  });
  if (!token?.workspaceId) return null;
  const ws = await db.workspace.findFirst({
    where: {
      id: token.workspaceId,
      ...workspaceAccessWhere(token.userId),
    },
    select: { id: true },
  });
  if (!ws) return null;
  const toolMode: ScopedToolMode =
    token.toolMode === "readonly" || token.toolMode === "allowlist"
      ? token.toolMode
      : "all";
  return {
    id: token.id,
    scopeKind: "scoped",
    workspaceId: token.workspaceId,
    deploymentIds: token.deploymentIds,
    agentIds: token.agentIds,
    toolMode,
    allowedTools: token.allowedTools,
    rpmLimit: token.rpmLimit,
    expiresAt: token.expiresAt,
  };
}

export function extractBearerSecret(req: Pick<Request, "headers">): string[] {
  const auth = req.headers.get("authorization");
  if (!auth) return [];
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match?.[1] ? [match[1]] : [];
}

export function scopedTokenErrorResponse(error: ScopedTokenError): Response {
  return Response.json(
    {
      error: error.code,
      errorCode: error.code,
    },
    {
      status: error.status,
      headers: {
        "cache-control": "private, no-store",
        ...(error.retryAfterSeconds
          ? { "retry-after": String(error.retryAfterSeconds) }
          : {}),
      },
    },
  );
}

export async function enforceScopedPrincipal(
  req: Request,
  principal: {
    credential: string;
    user: { id: string };
    token?: ScopedTokenInfo | { id: string; scopeKind?: string } | null;
  },
  target: {
    workspaceId: string;
    deploymentId?: string;
    agentId?: string;
    route: string;
    takeRpm?: boolean;
    requireToolMode?: "all" | "non-readonly";
  },
): Promise<Response | null> {
  if (principal.credential !== "scoped-token" || !principal.token) {
    return null;
  }
  const token = principal.token as ScopedTokenInfo;
  const secrets = extractBearerSecret(req);
  try {
    assertScopedTokenAccess(
      { credential: "scoped-token", token },
      {
        workspaceId: target.workspaceId,
        deploymentId: target.deploymentId,
        agentId: target.agentId,
      },
    );
  } catch (error) {
    if (error instanceof ScopedTokenError) {
      await logScopedTokenDenied({
        workspaceId: target.workspaceId,
        deploymentId: target.deploymentId,
        agentId: target.agentId,
        actorId: principal.user.id,
        tokenId: token.id,
        route: target.route,
        method: req.method,
        errorCode: error.code,
        secrets,
      });
      return scopedTokenErrorResponse(error);
    }
    throw error;
  }
  if (target.requireToolMode === "all" && token.toolMode !== "all") {
    const errorCode =
      token.toolMode === "readonly"
        ? "TOKEN_READONLY_FORBIDDEN"
        : "TOKEN_TOOL_FORBIDDEN";
    await logScopedTokenDenied({
      workspaceId: target.workspaceId,
      deploymentId: target.deploymentId,
      agentId: target.agentId,
      actorId: principal.user.id,
      tokenId: token.id,
      route: target.route,
      method: req.method,
      errorCode,
      secrets,
    });
    return scopedTokenErrorResponse(new ScopedTokenError(errorCode, 403));
  }
  if (
    target.requireToolMode === "non-readonly" &&
    token.toolMode === "readonly"
  ) {
    await logScopedTokenDenied({
      workspaceId: target.workspaceId,
      deploymentId: target.deploymentId,
      agentId: target.agentId,
      actorId: principal.user.id,
      tokenId: token.id,
      route: target.route,
      method: req.method,
      errorCode: "TOKEN_READONLY_FORBIDDEN",
      secrets,
    });
    return scopedTokenErrorResponse(
      new ScopedTokenError("TOKEN_READONLY_FORBIDDEN", 403),
    );
  }
  if (target.takeRpm !== false) {
    const rpm = await takeScopedTokenRpm(token, {
      route: target.route,
      deploymentId: target.deploymentId,
      agentId: target.agentId,
      secrets,
    });
    if (!rpm.ok) {
      return Response.json(
        { error: rpm.errorCode, errorCode: rpm.errorCode },
        { status: rpm.status, headers: rpm.headers },
      );
    }
  }
  return null;
}
