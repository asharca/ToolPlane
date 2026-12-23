import "server-only";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { normalizedOrigin } from "@/lib/agents/public-api/cors";
import { AgentApiError } from "@/lib/agents/public-api/errors";
import {
  requestIpBucket,
  takeAgentApiAuthAttemptLimit,
  takeAgentApiAuthFailureLimit,
  takeUsageCounters,
} from "@/lib/agents/public-api/rate-limit";
import { db } from "@/lib/db";
import { isSameOriginRequest } from "@/lib/http/origin";
import { enrichLogContext } from "@/lib/observability/context";
import { runtimeEnv } from "@/lib/runtime-env";
import { resolveWorkspaceScope } from "@/lib/workspace/scope";
import {
  externalAppTarget,
  hashWidgetVisitor,
  type ExternalUserPrincipal,
} from "./auth";
import { ExternalAppError } from "./errors";

export const WIDGET_PUBLIC_ID_PREFIX = "tpw_";
export const WIDGET_PUBLIC_ID_PATTERN = /^tpw_[A-Za-z0-9_-]{24}$/;
export const WIDGET_TOKEN_PREFIX = "tpv1.";
export const WIDGET_TOKEN_TTL_SECONDS = 86_400;
export const WIDGET_AGENT_MAX_CONCURRENT = 2;
export const WIDGET_ASSISTANT_MAX_CONCURRENT = 20;
export const WIDGET_MAX_ORIGINS = 20;

const ACCENT_HEX_PATTERN = /^#[0-9a-fA-F]{6}$/;
const VISITOR_ID_PATTERN = /^[A-Za-z0-9_-]{22,48}$/;

export const ExternalAppWidgetConfigSchema = z.object({
  title: z.string().trim().max(60).default(""),
  welcomeMessage: z.string().trim().max(400).default(""),
  placeholder: z.string().trim().max(120).default(""),
  starterPrompts: z.array(z.string().trim().min(1).max(120)).max(4).default([]),
  accentColor: z
    .string()
    .trim()
    .refine((value) => value === "" || ACCENT_HEX_PATTERN.test(value), {
      message: "Must be a 6-digit hex color or empty.",
    })
    .default(""),
  position: z.enum(["bottom-right", "bottom-left"]).default("bottom-right"),
  theme: z.enum(["auto", "light", "dark"]).default("auto"),
});

export type ExternalAppWidgetConfig = z.infer<
  typeof ExternalAppWidgetConfigSchema
>;

export type PublicWidgetView = {
  publicId: string;
  title: string;
  welcomeMessage: string;
  placeholder: string;
  starterPrompts: string[];
  accentColor: string;
  position: "bottom-right" | "bottom-left";
  theme: "auto" | "light" | "dark";
};

export function parseWidgetConfig(raw: unknown): ExternalAppWidgetConfig {
  const parsed = ExternalAppWidgetConfigSchema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  return ExternalAppWidgetConfigSchema.parse({});
}

export function normalizeWidgetOrigins(
  origins: readonly string[],
): string[] | null {
  const normalized = new Set<string>();
  for (const raw of origins) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes("*")) return null;
    const origin = normalizedOrigin(trimmed);
    if (!origin || origin.includes("*")) return null;
    normalized.add(origin);
  }
  if (normalized.size > WIDGET_MAX_ORIGINS) return null;
  return [...normalized];
}

export function generateWidgetPublicId(): string {
  return `${WIDGET_PUBLIC_ID_PREFIX}${randomBytes(18).toString("base64url")}`;
}

function widgetSigningSecret(): string {
  const secret = runtimeEnv("AUTH_SECRET");
  if (!secret) throw new Error("AUTH_SECRET environment variable is not set");
  return secret;
}

function signPayload(encodedPayload: string): string {
  return createHmac("sha256", widgetSigningSecret())
    .update(`toolplane:external-app:widget-token\0${encodedPayload}`)
    .digest("base64url");
}

type VisitorTokenPayload = {
  p: string;
  v: string;
  exp: number;
};

export function signWidgetVisitorToken(
  publicId: string,
  visitorId: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): { token: string; expiresAt: Date } {
  const exp = nowSeconds + WIDGET_TOKEN_TTL_SECONDS;
  const payload: VisitorTokenPayload = { p: publicId, v: visitorId, exp };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const signature = signPayload(encoded);
  return {
    token: `${WIDGET_TOKEN_PREFIX}${encoded}.${signature}`,
    expiresAt: new Date(exp * 1000),
  };
}

export function verifyWidgetVisitorToken(
  token: string | null | undefined,
  expectedPublicId: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): { visitorId: string; exp: number } | null {
  if (!token?.startsWith(WIDGET_TOKEN_PREFIX)) return null;
  const rest = token.slice(WIDGET_TOKEN_PREFIX.length);
  const dot = rest.indexOf(".");
  if (dot <= 0 || dot !== rest.lastIndexOf(".")) return null;
  const encoded = rest.slice(0, dot);
  const providedSig = rest.slice(dot + 1);
  if (!encoded || !providedSig) return null;
  const expectedSig = signPayload(encoded);
  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (
    providedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(providedBuf, expectedBuf)
  )
    return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return null;
  const { p, v, exp } = parsed as Partial<VisitorTokenPayload>;
  if (p !== expectedPublicId) return null;
  if (typeof v !== "string" || !VISITOR_ID_PATTERN.test(v)) return null;
  if (typeof exp !== "number" || !Number.isInteger(exp) || exp <= nowSeconds)
    return null;
  return { visitorId: v, exp };
}

function bearerToken(request: Request): string | null {
  return (
    /^Bearer (\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ??
    null
  );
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

async function loadActiveWidgetApp(publicId: string) {
  if (!WIDGET_PUBLIC_ID_PATTERN.test(publicId)) return null;
  const app = await db.externalApp.findFirst({
    where: {
      widgetPublicId: publicId,
      widgetEnabled: true,
      status: "active",
    },
  });
  if (!app?.actorId) return null;
  const allowedOrigins = normalizeWidgetOrigins(app.widgetAllowedOrigins);
  if (!allowedOrigins || allowedOrigins.length === 0) return null;
  const scope = await resolveWorkspaceScope(
    { id: app.workspaceId },
    app.actorId,
  );
  if (!scope) return null;
  return { app, allowedOrigins, scope };
}

export async function getWidgetFrameAncestors(
  publicId: string,
): Promise<string[] | null> {
  const loaded = await loadActiveWidgetApp(publicId);
  return loaded ? loaded.allowedOrigins : null;
}

export async function getPublicWidgetView(
  publicId: string,
): Promise<PublicWidgetView | null> {
  const loaded = await loadActiveWidgetApp(publicId);
  if (!loaded) return null;
  const config = parseWidgetConfig(loaded.app.widgetConfig);
  return {
    publicId,
    title: config.title || loaded.app.name,
    welcomeMessage: config.welcomeMessage,
    placeholder: config.placeholder,
    starterPrompts: config.starterPrompts,
    accentColor: config.accentColor,
    position: config.position,
    theme: config.theme,
  };
}

function assertWidgetRequestOrigin(request: Request) {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    if (!isSameOriginRequest(request))
      throw new ExternalAppError("origin_not_allowed");
    return;
  }
  if (request.headers.has("origin") && !isSameOriginRequest(request))
    throw new ExternalAppError("origin_not_allowed");
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin")
    throw new ExternalAppError("origin_not_allowed");
}

export async function issueWidgetSession(
  request: Request,
  publicId: string,
): Promise<{ token: string; expires_at: string }> {
  assertWidgetRequestOrigin(request);
  const ipHash = requestIpBucket(request);
  await limited(() =>
    takeUsageCounters([
      ...(ipHash
        ? [{ key: `widget-session:ip:${ipHash}`, limit: 20, seconds: 60 }]
        : []),
      { key: "widget-session:global", limit: 10_000, seconds: 60 },
    ]),
  );
  const loaded = await loadActiveWidgetApp(publicId);
  if (!loaded) throw new ExternalAppError("widget_not_found");
  const existing = verifyWidgetVisitorToken(bearerToken(request), publicId);
  let visitorId: string;
  if (existing) {
    visitorId = existing.visitorId;
  } else {
    if (ipHash) {
      await limited(() =>
        takeUsageCounters([
          {
            key: `widget-session-new:${loaded.app.id}:ip:${ipHash}`,
            limit: 60,
            seconds: 86_400,
          },
        ]),
      );
    }
    visitorId = randomBytes(18).toString("base64url");
  }
  const signed = signWidgetVisitorToken(publicId, visitorId);
  return {
    token: signed.token,
    expires_at: signed.expiresAt.toISOString(),
  };
}

/** Authenticates an anonymous iframe visitor; never reads console session cookies. */
export async function authenticateWidgetVisitor(
  request: Request,
  publicId: string,
): Promise<ExternalUserPrincipal> {
  assertWidgetRequestOrigin(request);
  await limited(() => takeAgentApiAuthAttemptLimit(request));
  const verified = verifyWidgetVisitorToken(bearerToken(request), publicId);
  if (!verified) {
    await limited(() => takeAgentApiAuthFailureLimit(request));
    throw new ExternalAppError("invalid_api_key");
  }
  const loaded = await loadActiveWidgetApp(publicId);
  if (!loaded) throw new ExternalAppError("widget_not_found");
  const { app, scope } = loaded;
  const target = externalAppTarget(app);
  const subjectHash = hashWidgetVisitor(app.id, publicId, verified.visitorId);
  const ipHash = requestIpBucket(request);
  enrichLogContext({
    workspaceId: app.workspaceId,
    actorId: scope.actorUserId,
  });
  // Visitor first, then IP, then app-wide so one visitor hitting their cap
  // never consumes an app-wide slot.
  await limited(() =>
    takeUsageCounters([
      {
        key: `external-app-widget:${app.id}:visitor:${subjectHash}:minute`,
        limit: app.widgetVisitorRpm,
        seconds: 60,
      },
      ...(ipHash
        ? [
            {
              key: `external-app-widget:${app.id}:ip:${ipHash}:minute`,
              limit: Math.max(app.widgetVisitorRpm * 3, 30),
              seconds: 60,
            },
          ]
        : []),
      {
        key: `external-app:${app.id}:minute`,
        limit: app.rpmLimit,
        seconds: 60,
      },
    ]),
  );
  return {
    appId: app.id,
    name: app.name,
    target,
    scope,
    sharedMcpIds: app.sharedMcpIds,
    requireUserMcpTokens: app.requireUserMcpTokens,
    dailyTurnLimit: app.dailyTurnLimit,
    maxConcurrent: app.maxConcurrent,
    subjectHash,
    auth: {
      kind: "widget",
      publicId,
      widgetMaxConcurrent:
        target.kind === "agent"
          ? Math.min(app.widgetMaxConcurrent, WIDGET_AGENT_MAX_CONCURRENT)
          : app.widgetMaxConcurrent,
      visitorRpm: app.widgetVisitorRpm,
      visitorDaily: app.widgetVisitorDaily,
      visitorKey: subjectHash,
    },
  };
}
