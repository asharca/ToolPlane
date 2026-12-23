import "server-only";
import { db } from "@/lib/db";
import { getTransportSettings } from "@/lib/admin/transport-settings";
import { randomUUID } from "node:crypto";
import * as ownershipState from "@/lib/runtime/ownership-state";
import { isWebOnlyRole } from "@/lib/runtime/role";
import { callDaemonRpc, daemonRpc } from "@/lib/runtime/daemon-client";
import {
  liveMcpRuntimeSnapshot,
  livePort,
  liveSandboxInternalToken,
} from "./supervisor";
import { checkedOAuthBridge } from "@/lib/remote-mcp/oauth/live";
import {
  parseMcpToolCatalogResult,
  redactMcpToolCatalogResult,
  type McpToolDefinition,
} from "./mcp-tool-catalog";
import { persistDeploymentMcpToolCatalog } from "./mcp-tool-catalog-store";
import { mcpHeaderSecrets } from "./mcp-header-secrets";
import { recordEvent } from "@/lib/observability/events";
import { getLogContext, withLogContext } from "@/lib/observability/context";
import type { McpCallbackContext } from "./mcp-callbacks";
import { callWithCallbacks } from "./mcp-session-client";
import {
  consumeMcpSseStream,
  createCallWatchdog,
  extractMcpProgressNotification,
  type McpProgressParams,
} from "./call-watchdog";

export type McpTool = McpToolDefinition;

export type McpPromptArgument = {
  name: string;
  title?: string;
  description?: string;
  required: boolean;
};

export type McpPrompt = {
  name: string;
  title?: string;
  description?: string;
  arguments: McpPromptArgument[];
};

export type McpPromptMessage = {
  role: "user" | "assistant";
  content: {
    type: string;
    text?: string;
  };
};

export type McpPromptResult = {
  description?: string;
  messages: McpPromptMessage[];
};

export class McpPayloadTooLargeError extends Error {
  constructor() {
    super("MCP payload exceeded the configured byte limit.");
    this.name = "McpPayloadTooLargeError";
  }
}

export type McpRpcOptions = {
  signal?: AbortSignal;
  callbackContext?: McpCallbackContext;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  onResponseBytes?: (bytes: number) => void;
  /**
   * Platform plumbing (file listing, document storage, sandbox inspection) that merely
   * uses MCP as transport. Logged as `mcp.internal` and listed under its own log tab.
   */
  internal?: boolean;
  /** Per-call sandbox environment variables forwarded with internal token auth. */
  extraSandboxEnv?: Record<string, string>;
  /** Logical Deployment ID for observability when the first argument is a session-scoped process ID. */
  deploymentId?: string;
  /**
   * An external app's end user, sent upstream instead of every credential the
   * remote connection is configured with. Requires `callbackContext`.
   */
  upstreamHeaders?: Readonly<Record<string, string>>;
  /** Optional ceiling for progress-renewed calls; defaults to max(6 * timeoutMs, 30m). */
  maxTimeoutMs?: number;
  /** Explicitly request progress token/SSE streaming for long calls. */
  streamProgress?: boolean;
  /** Invoked when upstream emits notifications/progress frames. */
  onProgress?: (progress: McpProgressParams) => void;
};

export type McpToolCatalogOptions = McpRpcOptions & {
  persistCatalog?: boolean;
  requireValidCatalog?: boolean;
};

const MAX_PROMPT_PAGES = 10;
const MAX_TOOL_PAGES = 10;
const MAX_TOOLS = 1_000;
const MAX_TOOLS_RESPONSE_BYTES = 4_000_000;
const MAX_TOOLS_TOTAL_MS = 15_000;
const MAX_PROMPTS = 200;
const MAX_PROMPT_ARGUMENTS = 50;
const MAX_PROMPT_MESSAGES = 50;
const MAX_PROMPT_NAME_LENGTH = 240;
const MAX_PROMPT_TEXT_LENGTH = 100_000;

function trimmedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text && text.length <= maxLength ? text : undefined;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parsePromptArgument(value: unknown): McpPromptArgument | null {
  const input = record(value);
  const name = trimmedString(input?.name, MAX_PROMPT_NAME_LENGTH);
  if (!name) return null;
  return {
    name,
    ...(trimmedString(input?.title, MAX_PROMPT_NAME_LENGTH)
      ? { title: trimmedString(input?.title, MAX_PROMPT_NAME_LENGTH) }
      : {}),
    ...(trimmedString(input?.description, 2_000)
      ? { description: trimmedString(input?.description, 2_000) }
      : {}),
    required: input?.required === true,
  };
}

function parsePrompt(value: unknown): McpPrompt | null {
  const input = record(value);
  const name = trimmedString(input?.name, MAX_PROMPT_NAME_LENGTH);
  if (!name) return null;
  const argumentsValue = Array.isArray(input?.arguments) ? input.arguments : [];
  if (argumentsValue.length > MAX_PROMPT_ARGUMENTS) return null;
  const argumentsList = argumentsValue.map(parsePromptArgument);
  if (!argumentsList.every((argument) => argument !== null)) return null;
  const names = new Set(argumentsList.map((argument) => argument.name));
  if (names.size !== argumentsList.length) return null;
  return {
    name,
    ...(trimmedString(input?.title, MAX_PROMPT_NAME_LENGTH)
      ? { title: trimmedString(input?.title, MAX_PROMPT_NAME_LENGTH) }
      : {}),
    ...(trimmedString(input?.description, 2_000)
      ? { description: trimmedString(input?.description, 2_000) }
      : {}),
    arguments: argumentsList,
  };
}

function parsePromptResult(value: unknown): McpPromptResult | null {
  const input = record(value);
  const messages = Array.isArray(input?.messages) ? input.messages : null;
  if (!messages || messages.length > MAX_PROMPT_MESSAGES) return null;
  const parsedMessages: McpPromptMessage[] = [];
  for (const message of messages) {
    const inputMessage = record(message);
    const role = inputMessage?.role;
    const content = record(inputMessage?.content);
    const type = trimmedString(content?.type, 80);
    if ((role !== "user" && role !== "assistant") || !type) return null;
    const text =
      typeof content?.text === "string" &&
      content.text.length <= MAX_PROMPT_TEXT_LENGTH
        ? content.text
        : undefined;
    parsedMessages.push({
      role,
      content: { type, ...(text !== undefined ? { text } : {}) },
    });
  }
  return {
    ...(trimmedString(input?.description, 2_000)
      ? { description: trimmedString(input?.description, 2_000) }
      : {}),
    messages: parsedMessages,
  };
}

async function readJsonResponse(
  response: Response,
  maxBytes?: number,
  onResponseBytes?: (bytes: number) => void,
): Promise<unknown> {
  if (!maxBytes && !onResponseBytes) return response.json();
  const byteLimit = maxBytes ?? Number.POSITIVE_INFINITY;
  const announced = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(announced) && announced > byteLimit)
    throw new McpPayloadTooLargeError();
  if (!response.body) {
    onResponseBytes?.(0);
    return null;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > byteLimit) {
        await reader
          .cancel("MCP response byte limit exceeded")
          .catch(() => undefined);
        throw new McpPayloadTooLargeError();
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    onResponseBytes?.(received);
    return JSON.parse(text);
  } finally {
    reader.releaseLock();
  }
}

// Issue a JSON-RPC request straight to a deployment's live process (used for
// server-rendered reads like tools/list). Returns the JSON-RPC `result` or
// null when the process is not reachable.
async function mcpRpcAtPort(
  port: number,
  method: string,
  params?: Record<string, unknown>,
  timeoutMs = 30000,
  options: McpRpcOptions = {},
  internalToken?: string | null,
): Promise<Record<string, unknown> | null> {
  if (isWebOnlyRole()) {
    return callDaemonRpc<Record<string, unknown> | null>(
      "mcp.rpcAtPort",
      {
        port,
        method,
        ...(params === undefined ? {} : { params }),
        timeoutMs,
        ...(options.deploymentId ? { deploymentId: options.deploymentId } : {}),
        ...(options.internal !== undefined
          ? { internal: options.internal }
          : {}),
        ...(options.maxRequestBytes !== undefined
          ? { maxRequestBytes: options.maxRequestBytes }
          : {}),
        ...(options.maxResponseBytes !== undefined
          ? { maxResponseBytes: options.maxResponseBytes }
          : {}),
        ...(options.maxTimeoutMs !== undefined
          ? { maxTimeoutMs: options.maxTimeoutMs }
          : {}),
      },
      { timeoutMs, signal: options.signal },
    );
  }
  if (Object.keys(ownershipState).includes("assertLocalRuntimeDaemon")) {
    ownershipState.assertLocalRuntimeDaemon();
  } else {
    ownershipState.assertRuntimeOwner();
  }
  const actorId = await sessionActorId();
  const caller = actorId ? { actorId } : {};
  const extraSecrets = Object.values(options.extraSandboxEnv ?? {}).filter(
    Boolean,
  );
  const start = performance.now();
  let httpStatus: number | undefined;
  const hasCallerProgressToken =
    params !== undefined &&
    typeof params._meta === "object" &&
    params._meta !== null &&
    "progressToken" in params._meta;
  const enableProgressTracking = Boolean(
    options.onProgress || options.streamProgress,
  );
  const effectiveParams =
    enableProgressTracking &&
    method === "tools/call" &&
    params &&
    !hasCallerProgressToken
      ? {
          ...params,
          _meta: {
            ...(typeof params._meta === "object" && params._meta !== null
              ? (params._meta as Record<string, unknown>)
              : {}),
            progressToken: `tp_${randomUUID()}`,
          },
        }
      : params;
  const request = {
    jsonrpc: "2.0",
    id: Date.now(),
    method,
    ...(effectiveParams === undefined ? {} : { params: effectiveParams }),
  };
  let response: unknown;
  const maxTimeoutMs =
    options.maxTimeoutMs ?? Math.max(timeoutMs * 6, 30 * 60_000);
  const ownerSignal = ownershipState.runtimeAbortSignal();
  const parentSignals = [
    ...(options.signal ? [options.signal] : []),
    ...(ownerSignal ? [ownerSignal] : []),
  ];
  const parentSignal = parentSignals.length
    ? AbortSignal.any(parentSignals)
    : undefined;
  const watchdog = createCallWatchdog({
    idleTimeoutMs: timeoutMs,
    maxTimeoutMs,
    signal: parentSignal,
    label: method,
  });
  try {
    const body = JSON.stringify(request);
    if (
      options.maxRequestBytes &&
      new TextEncoder().encode(body).byteLength > options.maxRequestBytes
    ) {
      throw new McpPayloadTooLargeError();
    }
    const signal = watchdog.signal;
    let json: {
      result?: Record<string, unknown>;
      error?: { code?: number; message?: string };
    } | null;
    if (options.callbackContext) {
      const reply = await callWithCallbacks(
        port,
        options.callbackContext,
        method,
        effectiveParams,
        timeoutMs,
        signal,
        options.maxResponseBytes ?? 16_777_216,
        () => new McpPayloadTooLargeError(),
        options.upstreamHeaders,
        enableProgressTracking
          ? {
              resetTimeoutOnProgress: true,
              maxTotalTimeout: maxTimeoutMs,
              onProgress: (progress) => {
                watchdog.progress();
                options.onProgress?.(progress);
              },
            }
          : undefined,
      );
      options.onResponseBytes?.(reply.bytes);
      json = { result: reply.result };
      httpStatus = 200;
    } else {
      const hasExtraEnv =
        options.extraSandboxEnv &&
        Object.keys(options.extraSandboxEnv).length > 0;
      const wantsProgressStream = Boolean(
        enableProgressTracking || hasCallerProgressToken,
      );
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...(wantsProgressStream
          ? {
              accept: "application/json, text/event-stream",
              "x-toolplane-stream-progress": "true",
            }
          : {}),
      };
      if (hasExtraEnv && internalToken) {
        headers["x-toolplane-internal-token"] = internalToken;
        headers["x-toolplane-sandbox-env"] = Buffer.from(
          JSON.stringify(options.extraSandboxEnv),
          "utf8",
        ).toString("base64");
      }
      const res = await fetch(`http://127.0.0.1:${port}/`, {
        method: "POST",
        headers,
        body,
        signal,
        cache: "no-store",
      });
      httpStatus = res.status;
      if (
        res.body &&
        res.headers.get("content-type")?.includes("text/event-stream")
      ) {
        let terminalJson: typeof json = null;
        await consumeMcpSseStream(res.body, {
          maxBytes: options.maxResponseBytes,
          onBytes: options.onResponseBytes,
          onTooLarge: () => new McpPayloadTooLargeError(),
          onMessage: (msg) => {
            const progress = extractMcpProgressNotification(msg);
            if (progress) {
              watchdog.progress();
              options.onProgress?.(progress);
              return;
            }
            if (
              msg &&
              typeof msg === "object" &&
              !Array.isArray(msg) &&
              !("method" in msg) &&
              ("result" in msg || "error" in msg)
            ) {
              terminalJson = msg as typeof json;
            }
          },
        });
        json = terminalJson;
      } else {
        json = (await readJsonResponse(
          res,
          options.maxResponseBytes,
          options.onResponseBytes,
        )) as typeof json;
      }
    }
    response = json;
    if (httpStatus >= 400 || json?.error) {
      const error = new Error(
        json?.error?.message ?? `MCP upstream HTTP ${httpStatus}`,
      );
      Object.assign(error, { code: json?.error?.code ?? `HTTP_${httpStatus}` });
      throw error;
    }
    await recordEvent({
      ...caller,
      domain: "mcp",
      eventName: options.internal ? "mcp.internal" : "mcp.rpc",
      rpcMethod: method,
      toolName: typeof params?.name === "string" ? params.name : undefined,
      httpStatus,
      outcome: json?.result?.isError === true ? "error" : "success",
      durationMs: Math.round(performance.now() - start),
      ...(extraSecrets.length ? { secrets: extraSecrets } : {}),
      detail: { request, response },
    });
    return json?.result ?? null;
  } catch (error) {
    await recordEvent({
      ...caller,
      domain: "mcp",
      eventName: options.internal ? "mcp.internal" : "mcp.rpc",
      rpcMethod: method,
      toolName: typeof params?.name === "string" ? params.name : undefined,
      httpStatus,
      error,
      durationMs: Math.round(performance.now() - start),
      ...(extraSecrets.length ? { secrets: extraSecrets } : {}),
      detail: { request, response },
    });
    if (error instanceof McpPayloadTooLargeError) throw error;
    return null;
  } finally {
    watchdog.complete();
  }
}

/**
 * Pages and server actions run outside request logging. Attribute their calls to
 * the verified session user; background work has no request scope and stays unattributed.
 */
async function sessionActorId(): Promise<string | undefined> {
  const context = getLogContext();
  if (context?.actorId || context?.agentId || context?.tokenId)
    return undefined;
  try {
    const { getSessionUserId } = await import("@/lib/auth/session");
    return (await getSessionUserId()) ?? undefined;
  } catch {
    return undefined;
  }
}

async function assertCurrentRemoteTransport(
  deploymentId: string,
  allowPortOnly = false,
) {
  const snapshot = liveMcpRuntimeSnapshot(deploymentId);
  if (snapshot?.oauthDeploymentId)
    return checkedOAuthBridge(deploymentId, snapshot.oauthDeploymentId);
  if (
    snapshot
      ? !snapshot.remoteConnectionIdentity
      : !allowPortOnly || !livePort(deploymentId)
  )
    return;
  const deployment = await db.deployment.findUnique({
    where: { id: deploymentId },
    select: { source: true, sourceRef: true, installCfg: true },
  });
  const config = deployment?.installCfg as Record<string, unknown> | null;
  if (config?.authType === "oauth")
    return checkedOAuthBridge(deploymentId, deploymentId);
  if (
    deployment?.source !== "remote" ||
    !deployment.sourceRef?.startsWith("http:")
  )
    return;
  if (
    config?.allowUnsafeHttp !== true &&
    !(await getTransportSettings()).allowHttp
  )
    throw new Error(
      "Remote MCP HTTP requires explicit plaintext-risk approval.",
    );
}

export async function mcpRpc(
  deploymentId: string,
  method: string,
  params?: Record<string, unknown>,
  timeoutMs = 30000,
  options: McpRpcOptions = {},
): Promise<Record<string, unknown> | null> {
  if (
    isWebOnlyRole() &&
    !options.callbackContext &&
    !options.upstreamHeaders &&
    !options.extraSandboxEnv &&
    !options.onProgress
  ) {
    return callDaemonRpc<Record<string, unknown> | null>(
      "mcp.rpc",
      {
        deploymentId,
        rpcMethod: method,
        params: params ?? {},
      },
      { timeoutMs, signal: options.signal },
    );
  }
  const oauth = await assertCurrentRemoteTransport(deploymentId, true);
  const port = oauth?.port ?? livePort(deploymentId);
  const hasExtraEnv =
    options.extraSandboxEnv !== undefined &&
    Object.keys(options.extraSandboxEnv).length > 0;
  // Only a private callback session can carry another account's credential.
  if (options.upstreamHeaders && !options.callbackContext) return null;
  const extraSecrets = [
    ...Object.values(options.extraSandboxEnv ?? {}).filter(Boolean),
    ...(options.upstreamHeaders
      ? mcpHeaderSecrets(options.upstreamHeaders)
      : []),
  ];
  const internalToken = hasExtraEnv
    ? liveSandboxInternalToken(deploymentId)
    : null;
  if (hasExtraEnv && !internalToken) return null;
  const existingSecrets =
    oauth?.redactionValues ??
    liveMcpRuntimeSnapshot(deploymentId)?.redactionValues ??
    [];
  const logDeploymentId = options.deploymentId ?? deploymentId;
  return withLogContext(
    {
      deploymentId: logDeploymentId,
      callId: getLogContext()?.callId ?? randomUUID(),
      secrets: [...existingSecrets, ...extraSecrets],
    },
    async () => {
      if (port)
        return mcpRpcAtPort(
          port,
          method,
          params,
          timeoutMs,
          options,
          internalToken,
        );
      const actorId = await sessionActorId();
      await recordEvent({
        ...(actorId ? { actorId } : {}),
        domain: "mcp",
        eventName: options.internal ? "mcp.internal" : "mcp.rpc",
        rpcMethod: method,
        toolName: typeof params?.name === "string" ? params.name : undefined,
        error: new Error("MCP deployment is not running"),
        errorCode: "deployment_unavailable",
        httpStatus: 503,
        detail: {
          request: {
            jsonrpc: "2.0",
            method,
            ...(params === undefined ? {} : { params }),
          },
          response: null,
        },
      });
      return null;
    },
  );
}

function invalidToolCatalog(options: McpToolCatalogOptions): McpTool[] {
  if (options.requireValidCatalog) throw new Error("MCP_CATALOG_INVALID");
  return [];
}

export async function listMcpTools(
  deploymentId: string,
  options: McpToolCatalogOptions = {},
): Promise<McpTool[]> {
  if (isWebOnlyRole()) {
    const remoteTools = await daemonRpc.mcpListTools(deploymentId);
    const parsed = parseMcpToolCatalogResult(remoteTools);
    return parsed.ok ? parsed.tools : invalidToolCatalog(options);
  }
  const oauth = await assertCurrentRemoteTransport(deploymentId);
  let tools: McpTool[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  const requestRedactionValues = new Set<string>();
  let requestGeneration = oauth?.generation;
  let requestPort = oauth?.port;
  let remainingResponseBytes = MAX_TOOLS_RESPONSE_BYTES;
  const deadline = Date.now() + MAX_TOOLS_TOTAL_MS;
  for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return invalidToolCatalog(options);
    const before = liveMcpRuntimeSnapshot(deploymentId);
    if (
      !before ||
      (requestGeneration !== undefined &&
        before.generation !== requestGeneration) ||
      (requestPort !== undefined && before.port !== requestPort)
    )
      return invalidToolCatalog(options);
    requestGeneration ??= before.generation;
    requestPort ??= before.port;
    for (const secret of before.redactionValues)
      requestRedactionValues.add(secret);
    let result: Record<string, unknown> | null;
    let responseBytes = 0;
    try {
      result = await withLogContext(
        {
          deploymentId: options.deploymentId ?? deploymentId,
          secrets: [...requestRedactionValues],
        },
        () =>
          mcpRpcAtPort(
            before.port,
            "tools/list",
            cursor ? { cursor } : undefined,
            Math.min(5_000, remainingMs),
            {
              ...options,
              maxResponseBytes: Math.min(
                options.maxResponseBytes ?? MAX_TOOLS_RESPONSE_BYTES,
                remainingResponseBytes,
              ),
              onResponseBytes: (bytes) => {
                responseBytes = bytes;
                options.onResponseBytes?.(bytes);
              },
            },
          ),
      );
    } catch (error) {
      if (error instanceof McpPayloadTooLargeError)
        return invalidToolCatalog(options);
      throw error;
    }
    const after = liveMcpRuntimeSnapshot(deploymentId);
    if (
      !after ||
      after.generation !== before.generation ||
      after.port !== before.port
    )
      return invalidToolCatalog(options);
    // Never replace a complete snapshot with a partial pagination result.
    remainingResponseBytes -= responseBytes;
    if (!result || !Array.isArray(result.tools))
      return invalidToolCatalog(options);
    if (result.tools.length > MAX_TOOLS - tools.length)
      return invalidToolCatalog(options);
    const pageCatalog = parseMcpToolCatalogResult(result.tools);
    if (!pageCatalog.ok) return invalidToolCatalog(options);
    const combined = parseMcpToolCatalogResult([
      ...tools,
      ...pageCatalog.tools,
    ]);
    if (!combined.ok) return invalidToolCatalog(options);
    tools = combined.tools;

    if (result.nextCursor === undefined) {
      if (options.persistCatalog === false) {
        const redacted = redactMcpToolCatalogResult(tools, [
          ...requestRedactionValues,
        ]);
        return redacted.ok ? redacted.tools : invalidToolCatalog(options);
      }
      return persistDeploymentMcpToolCatalog(deploymentId, tools, [
        ...requestRedactionValues,
      ]).catch(() => invalidToolCatalog(options));
    }
    const nextCursor = result.nextCursor;
    if (
      typeof nextCursor !== "string" ||
      !nextCursor ||
      nextCursor.length > 4_000 ||
      seenCursors.has(nextCursor) ||
      page === MAX_TOOL_PAGES - 1 ||
      tools.length >= MAX_TOOLS ||
      remainingResponseBytes <= 0
    )
      return invalidToolCatalog(options);
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  return invalidToolCatalog(options);
}

export async function listMcpPrompts(
  deploymentId: string,
  options: McpRpcOptions = {},
): Promise<McpPrompt[]> {
  const prompts: McpPrompt[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;

  for (
    let page = 0;
    page < MAX_PROMPT_PAGES && prompts.length < MAX_PROMPTS;
    page += 1
  ) {
    const result = await mcpRpc(
      deploymentId,
      "prompts/list",
      cursor ? { cursor } : undefined,
      5000,
      options,
    );
    const listed = Array.isArray(result?.prompts) ? result.prompts : [];
    for (const value of listed) {
      const prompt = parsePrompt(value);
      if (prompt && !seen.has(prompt.name)) {
        seen.add(prompt.name);
        prompts.push(prompt);
        if (prompts.length >= MAX_PROMPTS) break;
      }
    }
    const nextCursor = trimmedString(result?.nextCursor, 4_000);
    if (!nextCursor || nextCursor === cursor) break;
    cursor = nextCursor;
  }

  return prompts;
}

export async function getMcpPrompt(
  deploymentId: string,
  name: string,
  argumentsValue: Record<string, string> = {},
  options: McpRpcOptions = {},
): Promise<McpPromptResult | null> {
  const result = await mcpRpc(
    deploymentId,
    "prompts/get",
    {
      name,
      ...(Object.keys(argumentsValue).length
        ? { arguments: argumentsValue }
        : {}),
    },
    30_000,
    options,
  );
  return parsePromptResult(result);
}
