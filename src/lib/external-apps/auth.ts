import "server-only";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { AgentApiError } from "@/lib/agents/public-api/errors";
import {
  takeAgentApiAuthAttemptLimit,
  takeAgentApiAuthFailureLimit,
  takeUsageCounters,
} from "@/lib/agents/public-api/rate-limit";
import { db } from "@/lib/db";
import { enrichLogContext } from "@/lib/observability/context";
import { runtimeEnv } from "@/lib/runtime-env";
import { resolveWorkspaceScope } from "@/lib/workspace/scope";
import type { WorkspaceScope } from "@/lib/workspace/scope";
import { ExternalAppError } from "./errors";

const KEY_PREFIX = "tp_app_";
const KEY_PATTERN = /^tp_app_[A-Za-z0-9_-]{43}$/;
const END_USER_HEADER = "x-toolplane-end-user";

export type ExternalAppTarget =
  | { kind: "assistant"; id: string }
  | { kind: "agent"; id: string };

export type ExternalAppAuth =
  | { kind: "key" }
  | {
      kind: "widget";
      publicId: string;
      widgetMaxConcurrent: number;
      visitorRpm: number;
      visitorDaily: number;
      visitorKey: string;
    };

/** One authenticated app. Its scope is the live authority turns run with. */
export type ExternalAppPrincipal = {
  appId: string;
  name: string;
  target: ExternalAppTarget;
  scope: WorkspaceScope;
  sharedMcpIds: string[];
  requireUserMcpTokens: boolean;
  dailyTurnLimit: number;
  maxConcurrent: number;
  auth: ExternalAppAuth;
};

/** The app acting for exactly one of its end users. */
export type ExternalUserPrincipal = ExternalAppPrincipal & {
  subjectHash: string;
};

export function generateExternalAppKey() {
  const token = `${KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  return {
    token,
    tokenHash: hashExternalAppKey(token),
    prefix: token.slice(0, KEY_PREFIX.length + 8),
  };
}

function hashExternalAppKey(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** The raw end-user ID is never stored, and cannot be linked across apps. */
function hashEndUser(appId: string, endUser: string): string {
  const secret = runtimeEnv("AUTH_SECRET");
  if (!secret) throw new Error("AUTH_SECRET environment variable is not set");
  return createHmac("sha256", secret)
    .update(`toolplane:external-app:end-user\0${appId}\0${endUser}`)
    .digest("base64url");
}

/** Strictly disjoint from server-API end-user hashes. */
export function hashWidgetVisitor(
  appId: string,
  publicId: string,
  visitorId: string,
): string {
  const secret = runtimeEnv("AUTH_SECRET");
  if (!secret) throw new Error("AUTH_SECRET environment variable is not set");
  return createHmac("sha256", secret)
    .update(
      `toolplane:external-app:widget-visitor\0${appId}\0${publicId}\0${visitorId}`,
    )
    .digest("base64url");
}

export function externalAppTarget(app: {
  assistantId: string | null;
  agentId: string | null;
}): ExternalAppTarget {
  if (app.assistantId) return { kind: "assistant", id: app.assistantId };
  if (app.agentId) return { kind: "agent", id: app.agentId };
  throw new Error("External app has no target");
}

async function limited<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof AgentApiError && error.status === 429)
      throw new ExternalAppError("rate_limited", {}, error.retryAfter);
    throw error;
  }
}

/** Keys are server credentials: a request with a browser Origin is refused. */
export async function authenticateExternalApp(
  request: Request,
): Promise<ExternalAppPrincipal> {
  await limited(() => takeAgentApiAuthAttemptLimit(request));
  const token = /^Bearer (\S+)$/i.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  const key =
    token && KEY_PATTERN.test(token) && !request.headers.has("origin")
      ? await db.externalAppKey.findUnique({
          where: { tokenHash: hashExternalAppKey(token) },
          select: { id: true, app: true },
        })
      : null;
  if (!key) {
    await limited(() => takeAgentApiAuthFailureLimit(request));
    throw new ExternalAppError("invalid_api_key");
  }
  const { app } = key;
  const scope =
    app.status === "active" && app.actorId
      ? await resolveWorkspaceScope({ id: app.workspaceId }, app.actorId)
      : null;
  if (!scope) throw new ExternalAppError("app_disabled");
  enrichLogContext({
    workspaceId: app.workspaceId,
    actorId: scope.actorUserId,
  });
  await limited(() =>
    takeUsageCounters([
      {
        key: `external-app:${app.id}:minute`,
        limit: app.rpmLimit,
        seconds: 60,
      },
    ]),
  );
  // Revoked while this request was checked: the update finds no row.
  const used = await db.externalAppKey.updateMany({
    where: { id: key.id },
    data: { lastUsedAt: new Date() },
  });
  if (!used.count) throw new ExternalAppError("invalid_api_key");
  return {
    appId: app.id,
    name: app.name,
    target: externalAppTarget(app),
    scope,
    sharedMcpIds: app.sharedMcpIds,
    requireUserMcpTokens: app.requireUserMcpTokens,
    dailyTurnLimit: app.dailyTurnLimit,
    maxConcurrent: app.maxConcurrent,
    auth: { kind: "key" },
  };
}

export async function authenticateExternalUser(
  request: Request,
): Promise<ExternalUserPrincipal> {
  const app = await authenticateExternalApp(request);
  const endUser = request.headers.get(END_USER_HEADER)?.trim();
  if (!endUser || endUser.length > 200)
    throw new ExternalAppError("end_user_required");
  return { ...app, subjectHash: hashEndUser(app.appId, endUser) };
}

export function takeDailyTurn(principal: ExternalAppPrincipal) {
  const counters =
    principal.auth.kind === "widget"
      ? [
          {
            key: `external-app-widget:${principal.appId}:visitor:${principal.auth.visitorKey}:turns`,
            limit: principal.auth.visitorDaily,
            seconds: 86_400,
          },
          {
            key: `external-app:${principal.appId}:turns`,
            limit: principal.dailyTurnLimit,
            seconds: 86_400,
          },
        ]
      : [
          {
            key: `external-app:${principal.appId}:turns`,
            limit: principal.dailyTurnLimit,
            seconds: 86_400,
          },
        ];
  return limited(() => takeUsageCounters(counters));
}
