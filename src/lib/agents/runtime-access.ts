import "server-only";
import { SignJWT, jwtVerify } from "jose";
import { runtimeEnv } from "@/lib/runtime-env";
import { getLogContext, enrichLogContext } from "@/lib/observability/context";
import { AgentModelOverrideSchema, type AgentModelOverride } from "./chat-body";
import { AGENT_TASK_TIMEOUT_BOUNDS } from "./constants";

export const AGENT_RUNTIME_TOKEN_MAX_TTL_SECONDS = 60 * 60;
/** Task-bound tokens die with their lease (assertLocalRuntimeToken), so they may last the longest task. */
export const AGENT_TASK_RUNTIME_TOKEN_MAX_TTL_SECONDS =
  AGENT_TASK_TIMEOUT_BOUNDS.max + 10 * 60;
const maxTokenTtl = (taskBound: boolean) =>
  taskBound
    ? AGENT_TASK_RUNTIME_TOKEN_MAX_TTL_SECONDS
    : AGENT_RUNTIME_TOKEN_MAX_TTL_SECONDS;
export const AGENT_RUNTIME_TOKEN_HEADER = "x-toolplane-runtime-token";

export type AgentRuntimeTokenPayload = {
  workspaceId: string;
  agentId: string;
  agentRevisionId: string;
  sandboxId: string;
  conversationId?: string;
  a2aContextId?: string;
  providerId: string;
  modelOverride?: AgentModelOverride;
  deploymentIds: string[];
  /** Attached sandboxes pinned by the revision; live access is rechecked per call. */
  externalSandboxIds?: string[];
  exp: number;
  a2aTaskId?: string;
  a2aLeaseToken?: string;
  traceId?: string;
  parentSpanId?: string;
};

const TOKEN_ISSUER = "toolplane";
const TOKEN_AUDIENCE = "agent-runtime";
const PLUGIN_PROXY_AUDIENCE = "agent-plugin-proxy";
const MAX_DEPLOYMENTS = 100;

export type AgentPluginProxyTokenPayload = {
  workspaceId: string;
  agentId: string;
  agentRevisionId: string;
  sandboxId: string;
  conversationId?: string;
  a2aContextId?: string;
  a2aTaskId?: string;
  a2aLeaseToken?: string;
  marketInstallId: string;
  releaseId: string;
  proxyKey: string;
  envMode: "platform_preset" | "custom";
  exp: number;
  traceId?: string;
  parentSpanId?: string;
};

function secretKey(): Uint8Array {
  const secret = runtimeEnv("AUTH_SECRET");
  if (!secret) throw new Error("AUTH_SECRET environment variable is not set");
  return new TextEncoder().encode(secret);
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function validDeploymentIds(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_DEPLOYMENTS &&
    value.every(validId)
  );
}

export async function createAgentRuntimeToken(
  payload: AgentRuntimeTokenPayload,
  now = Date.now(),
): Promise<string> {
  const issuedAt = Math.floor(now / 1000);
  if (
    (!payload.conversationId && !payload.a2aContextId) ||
    (payload.conversationId !== undefined &&
      !validId(payload.conversationId)) ||
    (payload.a2aContextId !== undefined && !validId(payload.a2aContextId)) ||
    ((payload.a2aTaskId !== undefined || payload.a2aLeaseToken !== undefined) &&
      (!validId(payload.a2aTaskId) || !validId(payload.a2aLeaseToken))) ||
    !validId(payload.workspaceId) ||
    !validId(payload.agentId) ||
    !validId(payload.agentRevisionId) ||
    !validId(payload.sandboxId) ||
    !validId(payload.providerId) ||
    (payload.modelOverride !== undefined &&
      (!AgentModelOverrideSchema.safeParse(payload.modelOverride).success ||
        payload.modelOverride.providerId !== payload.providerId)) ||
    !validDeploymentIds(payload.deploymentIds) ||
    (payload.externalSandboxIds !== undefined &&
      !validDeploymentIds(payload.externalSandboxIds)) ||
    !Number.isSafeInteger(payload.exp) ||
    payload.exp <= issuedAt ||
    payload.exp > issuedAt + maxTokenTtl(payload.a2aTaskId !== undefined)
  ) {
    throw new Error("Agent runtime token payload is invalid.");
  }

  return new SignJWT({
    ...(payload.a2aTaskId
      ? { a2aTaskId: payload.a2aTaskId, a2aLeaseToken: payload.a2aLeaseToken }
      : {}),
    workspaceId: payload.workspaceId,
    agentId: payload.agentId,
    agentRevisionId: payload.agentRevisionId,
    sandboxId: payload.sandboxId,
    conversationId: payload.conversationId,
    a2aContextId: payload.a2aContextId,
    providerId: payload.providerId,
    ...(payload.modelOverride ? { modelOverride: payload.modelOverride } : {}),
    deploymentIds: [...new Set(payload.deploymentIds)],
    ...(payload.externalSandboxIds?.length
      ? { externalSandboxIds: [...new Set(payload.externalSandboxIds)] }
      : {}),
    traceId: getLogContext()?.traceId,
    parentSpanId: getLogContext()?.spanId,
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(TOKEN_ISSUER)
    .setAudience(TOKEN_AUDIENCE)
    .setIssuedAt(issuedAt)
    .setExpirationTime(payload.exp)
    .sign(secretKey());
}

export async function verifyAgentRuntimeToken(
  token: string,
  now = Date.now(),
): Promise<AgentRuntimeTokenPayload | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, secretKey(), {
      algorithms: ["HS256"],
      issuer: TOKEN_ISSUER,
      audience: TOKEN_AUDIENCE,
      currentDate: new Date(now),
    });
    const issuedAt = payload.iat;
    const expiresAt = payload.exp;
    if (
      (!payload.conversationId && !payload.a2aContextId) ||
      (payload.conversationId !== undefined &&
        !validId(payload.conversationId)) ||
      (payload.a2aContextId !== undefined && !validId(payload.a2aContextId)) ||
      ((payload.a2aTaskId !== undefined ||
        payload.a2aLeaseToken !== undefined) &&
        (!validId(payload.a2aTaskId) || !validId(payload.a2aLeaseToken))) ||
      !validId(payload.workspaceId) ||
      !validId(payload.agentId) ||
      !validId(payload.agentRevisionId) ||
      !validId(payload.sandboxId) ||
      !validId(payload.providerId) ||
      (payload.modelOverride !== undefined &&
        (!AgentModelOverrideSchema.safeParse(payload.modelOverride).success ||
          (payload.modelOverride as AgentModelOverride).providerId !==
            payload.providerId)) ||
      !validDeploymentIds(payload.deploymentIds) ||
      (payload.externalSandboxIds !== undefined &&
        !validDeploymentIds(payload.externalSandboxIds)) ||
      typeof issuedAt !== "number" ||
      typeof expiresAt !== "number" ||
      issuedAt > Math.floor(now / 1000) + 60 ||
      expiresAt - issuedAt > maxTokenTtl(payload.a2aTaskId !== undefined) ||
      (payload.traceId !== undefined &&
        (typeof payload.traceId !== "string" ||
          !/^[a-f0-9]{32}$/.test(payload.traceId))) ||
      (payload.parentSpanId !== undefined &&
        (typeof payload.parentSpanId !== "string" ||
          !/^[a-f0-9]{16}$/.test(payload.parentSpanId)))
    )
      return null;

    return {
      ...(typeof payload.a2aTaskId === "string"
        ? {
            a2aTaskId: payload.a2aTaskId,
            a2aLeaseToken: String(payload.a2aLeaseToken),
          }
        : {}),
      workspaceId: payload.workspaceId,
      agentId: payload.agentId,
      agentRevisionId: payload.agentRevisionId,
      sandboxId: payload.sandboxId,
      ...(typeof payload.conversationId === "string"
        ? { conversationId: payload.conversationId }
        : {}),
      ...(typeof payload.a2aContextId === "string"
        ? { a2aContextId: payload.a2aContextId }
        : {}),
      providerId: payload.providerId,
      ...(payload.modelOverride
        ? {
            modelOverride: AgentModelOverrideSchema.parse(
              payload.modelOverride,
            ),
          }
        : {}),
      deploymentIds: [...new Set(payload.deploymentIds)],
      ...(Array.isArray(payload.externalSandboxIds)
        ? {
            externalSandboxIds: [
              ...new Set(payload.externalSandboxIds as string[]),
            ],
          }
        : {}),
      exp: expiresAt,
      ...(typeof payload.traceId === "string"
        ? { traceId: payload.traceId }
        : {}),
      ...(typeof payload.parentSpanId === "string"
        ? { parentSpanId: payload.parentSpanId }
        : {}),
    };
  } catch {
    return null;
  }
}

export function bindRuntimeLogContext(payload: AgentRuntimeTokenPayload) {
  enrichLogContext({
    workspaceId: payload.workspaceId,
    agentId: payload.agentId,
    providerId: payload.providerId,
    ...(payload.a2aTaskId ? { taskId: payload.a2aTaskId } : {}),
    ...(payload.conversationId
      ? { conversationId: payload.conversationId }
      : {}),
    ...(payload.traceId
      ? { traceId: payload.traceId, parentSpanId: payload.parentSpanId }
      : {}),
  });
}

export async function agentRuntimeTokenFromRequest(
  req: Pick<Request, "headers">,
): Promise<AgentRuntimeTokenPayload | null> {
  const bearer = /^Bearer\s+([^\s]+)$/i.exec(
    req.headers.get("authorization")?.trim() ?? "",
  )?.[1];
  const token =
    req.headers.get(AGENT_RUNTIME_TOKEN_HEADER)?.trim() ||
    bearer ||
    req.headers.get("x-api-key")?.trim() ||
    "";
  return verifyAgentRuntimeToken(token);
}

export function sandboxRuntimeOrigin(): string {
  const developmentOrigin =
    runtimeEnv("NODE_ENV") === "development" && runtimeEnv("PORT")
      ? `http://localhost:${runtimeEnv("PORT")}`
      : undefined;
  const configured =
    runtimeEnv("TOOLPLANE_RUNTIME_ORIGIN") ||
    developmentOrigin ||
    runtimeEnv("NEXT_PUBLIC_APP_URL") ||
    `http://localhost:${runtimeEnv("PORT") || "3000"}`;
  const url = new URL(configured);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("ToolPlane runtime origin must use http or https.");
  }
  if (
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "::1"
  ) {
    url.hostname = "host.docker.internal";
  }
  return url.origin;
}

export function runtimeModelProxyBase(providerId: string): string {
  return `${sandboxRuntimeOrigin()}/api/v1/agent-runtime/model/${encodeURIComponent(providerId)}`;
}

export function runtimeMcpProxyUrl(deploymentId: string): string {
  return `${sandboxRuntimeOrigin()}/api/v1/agent-runtime/mcp/${encodeURIComponent(deploymentId)}/rpc`;
}

export function runtimeExternalSandboxProxyUrl(sandboxId: string): string {
  return `${sandboxRuntimeOrigin()}/api/v1/agent-runtime/sandboxes/${encodeURIComponent(sandboxId)}/rpc`;
}

export function runtimeExternalSandboxFilesUrl(sandboxId: string): string {
  return `${sandboxRuntimeOrigin()}/api/v1/agent-runtime/sandboxes/${encodeURIComponent(sandboxId)}/files`;
}

export function runtimeProviderUrl(
  baseUrl: string,
  path: readonly string[],
  search = "",
): string {
  const url = new URL(baseUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Provider URL must use http or https.");
  }
  if (
    path.some(
      (part) => !part || part === "." || part === ".." || /[/\\]/.test(part),
    )
  ) {
    throw new Error("Provider proxy path is invalid.");
  }
  const prefix = url.pathname.replace(/\/+$/, "");
  const baseLastPart = prefix.split("/").at(-1);
  const appendedPath =
    baseLastPart && path[0] === baseLastPart ? path.slice(1) : path;
  url.pathname =
    `${prefix}/${appendedPath.map(encodeURIComponent).join("/")}`.replace(
      /\/$/,
      appendedPath.length ? "" : "/",
    );
  url.search = search;
  url.hash = "";
  return url.toString();
}

export function runtimePluginProxyBase(
  installId: string,
  proxyKey: string,
): string {
  return `${sandboxRuntimeOrigin()}/api/v1/agent-runtime/plugins/${encodeURIComponent(installId)}/${encodeURIComponent(proxyKey)}`;
}

export function runtimePluginUpstreamUrl(
  baseUrl: string,
  path: readonly string[],
  search = "",
): string {
  const url = new URL(baseUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Plugin proxy upstream URL must use http or https.");
  }
  if (
    path.some(
      (part) => !part || part === "." || part === ".." || /[/\\]/.test(part),
    )
  ) {
    throw new Error("Plugin proxy path is invalid.");
  }
  if (path.length > 0) {
    const prefix = url.pathname.replace(/\/+$/, "");
    url.pathname = `${prefix}/${path.map(encodeURIComponent).join("/")}`;
  }
  url.search = search;
  url.hash = "";
  return url.toString();
}

export async function createAgentPluginProxyToken(
  payload: AgentPluginProxyTokenPayload,
  now = Date.now(),
): Promise<string> {
  const issuedAt = Math.floor(now / 1000);
  if (
    (!payload.conversationId && !payload.a2aContextId) ||
    (payload.conversationId !== undefined &&
      !validId(payload.conversationId)) ||
    (payload.a2aContextId !== undefined && !validId(payload.a2aContextId)) ||
    ((payload.a2aTaskId !== undefined || payload.a2aLeaseToken !== undefined) &&
      (!validId(payload.a2aTaskId) || !validId(payload.a2aLeaseToken))) ||
    !validId(payload.workspaceId) ||
    !validId(payload.agentId) ||
    !validId(payload.agentRevisionId) ||
    !validId(payload.sandboxId) ||
    !validId(payload.marketInstallId) ||
    !validId(payload.releaseId) ||
    !/^[a-z][a-z0-9-]{0,63}$/.test(payload.proxyKey) ||
    (payload.envMode !== "platform_preset" && payload.envMode !== "custom") ||
    !Number.isSafeInteger(payload.exp) ||
    payload.exp <= issuedAt ||
    payload.exp > issuedAt + maxTokenTtl(payload.a2aTaskId !== undefined)
  ) {
    throw new Error("Agent plugin proxy token payload is invalid.");
  }

  return new SignJWT({
    ...(payload.a2aTaskId
      ? { a2aTaskId: payload.a2aTaskId, a2aLeaseToken: payload.a2aLeaseToken }
      : {}),
    workspaceId: payload.workspaceId,
    agentId: payload.agentId,
    agentRevisionId: payload.agentRevisionId,
    sandboxId: payload.sandboxId,
    conversationId: payload.conversationId,
    a2aContextId: payload.a2aContextId,
    marketInstallId: payload.marketInstallId,
    releaseId: payload.releaseId,
    proxyKey: payload.proxyKey,
    envMode: payload.envMode,
    traceId: payload.traceId ?? getLogContext()?.traceId,
    parentSpanId: payload.parentSpanId ?? getLogContext()?.spanId,
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(TOKEN_ISSUER)
    .setAudience(PLUGIN_PROXY_AUDIENCE)
    .setIssuedAt(issuedAt)
    .setExpirationTime(payload.exp)
    .sign(secretKey());
}

export async function verifyAgentPluginProxyToken(
  token: string,
  now = Date.now(),
): Promise<AgentPluginProxyTokenPayload | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, secretKey(), {
      algorithms: ["HS256"],
      issuer: TOKEN_ISSUER,
      audience: PLUGIN_PROXY_AUDIENCE,
      currentDate: new Date(now),
    });
    const issuedAt = payload.iat;
    const expiresAt = payload.exp;
    if (
      (!payload.conversationId && !payload.a2aContextId) ||
      (payload.conversationId !== undefined &&
        !validId(payload.conversationId)) ||
      (payload.a2aContextId !== undefined && !validId(payload.a2aContextId)) ||
      ((payload.a2aTaskId !== undefined ||
        payload.a2aLeaseToken !== undefined) &&
        (!validId(payload.a2aTaskId) || !validId(payload.a2aLeaseToken))) ||
      !validId(payload.workspaceId) ||
      !validId(payload.agentId) ||
      !validId(payload.agentRevisionId) ||
      !validId(payload.sandboxId) ||
      !validId(payload.marketInstallId) ||
      !validId(payload.releaseId) ||
      typeof payload.proxyKey !== "string" ||
      !/^[a-z][a-z0-9-]{0,63}$/.test(payload.proxyKey) ||
      (payload.envMode !== "platform_preset" && payload.envMode !== "custom") ||
      typeof issuedAt !== "number" ||
      typeof expiresAt !== "number" ||
      issuedAt > Math.floor(now / 1000) + 60 ||
      expiresAt - issuedAt > maxTokenTtl(payload.a2aTaskId !== undefined) ||
      (payload.traceId !== undefined &&
        (typeof payload.traceId !== "string" ||
          !/^[a-f0-9]{32}$/.test(payload.traceId))) ||
      (payload.parentSpanId !== undefined &&
        (typeof payload.parentSpanId !== "string" ||
          !/^[a-f0-9]{16}$/.test(payload.parentSpanId)))
    ) {
      return null;
    }

    return {
      ...(typeof payload.a2aTaskId === "string"
        ? {
            a2aTaskId: payload.a2aTaskId,
            a2aLeaseToken: String(payload.a2aLeaseToken),
          }
        : {}),
      workspaceId: payload.workspaceId,
      agentId: payload.agentId,
      agentRevisionId: payload.agentRevisionId,
      sandboxId: payload.sandboxId,
      ...(typeof payload.conversationId === "string"
        ? { conversationId: payload.conversationId }
        : {}),
      ...(typeof payload.a2aContextId === "string"
        ? { a2aContextId: payload.a2aContextId }
        : {}),
      marketInstallId: payload.marketInstallId,
      releaseId: payload.releaseId,
      proxyKey: payload.proxyKey,
      envMode: payload.envMode,
      exp: expiresAt,
      ...(typeof payload.traceId === "string"
        ? { traceId: payload.traceId }
        : {}),
      ...(typeof payload.parentSpanId === "string"
        ? { parentSpanId: payload.parentSpanId }
        : {}),
    };
  } catch {
    return null;
  }
}
