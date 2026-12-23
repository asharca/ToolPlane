import "server-only";
import { createHash, randomUUID } from "node:crypto";
import {
  JSONRPCMessageSchema,
  type JSONRPCMessage,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { parseJson } from "@/lib/agents/public-api/body";
import { recordEvent } from "@/lib/observability/events";
import {
  filterGatewayReply,
  gatewayDenial,
  gatewayEventStream,
} from "./mcp-message-policy";
import { withLogContext } from "@/lib/observability/context";
import { NextResponse } from "next/server";
import * as daemonClient from "@/lib/runtime/daemon-client";
import { isWebOnlyRole } from "@/lib/runtime/role";
import { livePort, liveRedactionValues } from "@/lib/process/supervisor";
import { withCurrentOAuthBridge } from "@/lib/remote-mcp/oauth/live";
import { withDeploymentSandboxAccess } from "./deployment-gateway";
import {
  mcpToolPolicyFromStored,
  type StoredMcpToolPolicy,
} from "@/lib/workspace/mcp-tool-exposure";
import { readMcpToolCatalog } from "./mcp-tool-catalog";
import {
  intersectScopedToolPolicy,
  type ScopedTokenInfo,
} from "@/lib/auth/scoped-token";
import {
  evaluateToolGovernance,
  safeCompileGovernancePolicy,
} from "@/lib/governance/evaluate";
import {
  consumeMcpGatewayApproval,
  createMcpGatewayApproval,
  waitForMcpGatewayApprovalDecision,
} from "./mcp-gateway-approvals";
import {
  createCallWatchdog,
  extractMcpProgressNotification,
} from "./call-watchdog";
import {
  cancelMcpAsyncTask,
  getMcpAsyncTask,
  getMcpAsyncTaskResult,
  listMcpAsyncTasks,
  startMcpAsyncToolTask,
} from "./mcp-async-tasks";

export type McpGatewayDeployment = StoredMcpToolPolicy & {
  id: string;
  workspaceId: string;
  installCfg?: unknown;
  governancePolicy?: unknown;
  scopedToken?: ScopedTokenInfo | null;
  actorId?: string | null;
  tokenId?: string | null;
  redactionSecrets?: readonly string[];
  toolsOnly?: boolean;
  principalKey?: string;
  timeoutMs?: number;
  oauth?: boolean;
  sandbox?: { id: string } | null;
};

async function fetchUpstreamGateway(
  port: number | null,
  deploymentId: string,
  pathSuffix: string,
  init: {
    method: string;
    headers: Headers;
    body?: string;
    signal?: AbortSignal;
  },
): Promise<Response> {
  if (!port && isWebOnlyRole()) {
    const forwarder = (
      daemonClient as unknown as {
        forwardDaemonMcpGatewayFetch?: (
          deploymentId: string,
          opts: {
            method: string;
            pathSuffix: string;
            headers: Record<string, string>;
            body?: string;
            signal?: AbortSignal;
          },
        ) => Promise<Response>;
      }
    ).forwardDaemonMcpGatewayFetch;
    if (!forwarder) {
      throw new Error("MCP_DEPLOYMENT_UNAVAILABLE");
    }
    return forwarder(deploymentId, {
      method: init.method,
      pathSuffix,
      headers: Object.fromEntries(init.headers.entries()),
      ...(init.body !== undefined ? { body: init.body } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    });
  }
  return fetch(`http://127.0.0.1:${port}/${pathSuffix}`, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    redirect: "error",
    cache: "no-store",
    signal: init.signal,
  });
}

async function proxyRpcRequest(
  req: Request,
  deployment: McpGatewayDeployment,
  checkedPort?: number,
): Promise<Response> {
  const start = Date.now();
  const basePolicy = mcpToolPolicyFromStored(deployment);
  const catalogTools = readMcpToolCatalog(deployment.installCfg);
  const readonlyMode =
    deployment.scopedToken?.scopeKind === "scoped" &&
    deployment.scopedToken.toolMode === "readonly";
  const policy = deployment.scopedToken
    ? readonlyMode && catalogTools.length === 0
      ? basePolicy
      : intersectScopedToolPolicy(
          basePolicy,
          deployment.scopedToken,
          catalogTools.length > 0 ? catalogTools : undefined,
        )
    : basePolicy;
  const policyOptions = { readonlyMode, catalogTools };
  const only = deployment.toolsOnly === true;
  const port = checkedPort ?? livePort(deployment.id);
  const session = req.headers.get("mcp-session-id");
  const version = req.headers.get("mcp-protocol-version");
  const approvalIdHeader = req.headers.get("x-toolplane-approval-id")?.trim();
  const asyncHeader =
    req.headers.get("x-toolplane-async")?.toLowerCase() === "true";
  const wantsDownstreamSse = Boolean(
    req.headers.get("accept")?.includes("text/event-stream"),
  );
  const wantsSseWait =
    wantsDownstreamSse ||
    req.headers.get("x-toolplane-wait-approval") === "true";
  const calls = new Map<string | number, string>();
  const deniedReplies: JSONRPCMessage[] = [];
  const governanceReminders: Array<{ toolName: string; message: string }> = [];
  let rpcMethod: string | undefined;
  let toolName: string | undefined;
  let body: JSONRPCMessage | JSONRPCMessage[] | undefined;
  let terminal: JSONRPCMessage | JSONRPCMessage[] | null = null;
  let asyncToolCall: {
    message: JSONRPCMessage;
    toolName: string;
    argumentsObj: Record<string, unknown>;
    ttlMs?: number;
  } | null = null;
  let pendingSseApproval: {
    approval: Awaited<ReturnType<typeof createMcpGatewayApproval>>;
    message: JSONRPCMessage;
    toolName: string;
    argumentsObj: Record<string, unknown>;
  } | null = null;
  const secrets = [
    ...(liveRedactionValues(deployment.id) ?? []),
    ...(deployment.redactionSecrets ?? []),
  ];
  const log = (
    status: number,
    reason?: string,
    failed = false,
    denied = false,
    extraAttributes?: Record<string, unknown>,
  ) =>
    recordEvent({
      workspaceId: deployment.workspaceId,
      deploymentId: deployment.id,
      actorId: deployment.actorId ?? undefined,
      tokenId: deployment.tokenId ?? undefined,
      domain: "mcp",
      eventName: "gateway.request",
      method: req.method,
      path: `/mcp/${deployment.id}/rpc`,
      rpcMethod,
      toolName,
      httpStatus: status,
      errorCode: reason ?? (failed ? "MCP_RPC_ERROR" : undefined),
      durationMs: Date.now() - start,
      outcome: denied
        ? "denied"
        : reason || failed || status >= 400
          ? "error"
          : "success",
      secrets,
      payloadPolicy: "diagnostic",
      ...(extraAttributes || deployment.tokenId
        ? {
            attributes: {
              ...(extraAttributes ?? {}),
              ...(deployment.tokenId ? { tokenId: deployment.tokenId } : {}),
            },
          }
        : {}),
      ...(body !== undefined || terminal !== null
        ? { detail: () => ({ request: body ?? null, response: terminal }) }
        : {}),
    });
  const reject = async (
    status: number,
    code: number,
    reason: string,
    id: string | number | null = null,
    message = reason,
    dataExtra?: Record<string, unknown>,
    denied = false,
  ) => {
    await log(status, reason, false, denied, dataExtra);
    return Response.json(
      {
        jsonrpc: "2.0",
        id,
        error: { code, message, data: { reason, ...(dataExtra ?? {}) } },
      },
      { status },
    );
  };
  const compiledGovernance =
    deployment.governancePolicy !== undefined &&
    deployment.governancePolicy !== null
      ? safeCompileGovernancePolicy({
          governancePolicy: deployment.governancePolicy,
        })
      : null;

  if (req.method === "POST") {
    const parsed = await parseJson(req, z.unknown(), 1_048_576);
    if (!parsed.ok)
      return reject(
        parsed.reason === "too_large" ? 413 : 400,
        -32700,
        "MCP_INVALID_BODY",
      );
    const batch = Array.isArray(parsed.value);
    if (
      batch &&
      (!session ||
        version !== "2025-03-26" ||
        !(parsed.value as unknown[]).length ||
        (parsed.value as unknown[]).length > 64)
    )
      return reject(400, -32600, "MCP_BATCH_FORBIDDEN");
    const messages: JSONRPCMessage[] = [];
    for (const raw of batch ? (parsed.value as unknown[]) : [parsed.value]) {
      const validation = JSONRPCMessageSchema.safeParse(raw);
      if (!validation.success)
        return reject(400, -32600, "MCP_INVALID_MESSAGE");
      const m = validation.data;
      rpcMethod = "method" in m ? m.method : "response";
      toolName =
        rpcMethod === "tools/call" &&
        "params" in m &&
        typeof m.params?.name === "string"
          ? m.params.name
          : undefined;
      if ("method" in m && "id" in m) {
        if (calls.has(m.id))
          return reject(400, -32600, "MCP_DUPLICATE_REQUEST_ID");
        calls.set(m.id, m.method);
      }
      const denied = gatewayDenial(m, only, policy, policyOptions);
      if (denied) {
        if (!batch && "id" in m)
          return reject(
            200,
            denied.code,
            denied.data.reason,
            m.id ?? null,
            denied.message,
            undefined,
            true,
          );
        await log(403, denied.data.reason, false, true);
        if ("id" in m)
          deniedReplies.push({ jsonrpc: "2.0", id: m.id, error: denied });
        continue;
      }

      if (
        "method" in m &&
        m.method === "tools/call" &&
        toolName &&
        (compiledGovernance || approvalIdHeader)
      ) {
        const rawArgs =
          "params" in m &&
          m.params &&
          typeof m.params === "object" &&
          "arguments" in m.params
            ? m.params.arguments
            : undefined;
        const argumentsObj =
          rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : {};
        const evaluation = compiledGovernance
          ? evaluateToolGovernance(compiledGovernance, {
              target: "tool_call",
              toolName,
              deploymentId: deployment.id,
              argumentsObj,
              entryKind: "mcp_gateway",
            })
          : { action: "allow" as const, matchedRules: [] };

        if (evaluation.action === "block") {
          const hit = evaluation.matchedRules.find((r) => r.action === "block");
          const blockExtra = hit ? { ruleId: hit.ruleId } : undefined;
          const blockMessage =
            evaluation.reason ?? "Tool call blocked by governance policy.";
          if (!batch && "id" in m) {
            return reject(
              403,
              -32602,
              "TOOL_GOVERNANCE_BLOCKED",
              m.id ?? null,
              blockMessage,
              blockExtra,
              true,
            );
          }
          await log(403, "TOOL_GOVERNANCE_BLOCKED", false, true, blockExtra);
          if ("id" in m) {
            deniedReplies.push({
              jsonrpc: "2.0",
              id: m.id,
              error: {
                code: -32602,
                message: blockMessage,
                data: {
                  reason: "TOOL_GOVERNANCE_BLOCKED",
                  ...(blockExtra ?? {}),
                },
              },
            });
          }
          continue;
        }

        if (evaluation.action === "remind" && evaluation.reminderMessage) {
          governanceReminders.push({
            toolName,
            message: evaluation.reminderMessage,
          });
        }

        if (evaluation.action === "ask") {
          if (batch) {
            await log(403, "TOOL_APPROVAL_REQUIRED", false, true);
            if ("id" in m) {
              deniedReplies.push({
                jsonrpc: "2.0",
                id: m.id,
                error: {
                  code: -32005,
                  message: "Approval required",
                  data: { reason: "TOOL_APPROVAL_REQUIRED" },
                },
              });
            }
            continue;
          }
          if (approvalIdHeader) {
            const { consumed } = await consumeMcpGatewayApproval({
              approvalId: approvalIdHeader,
              workspaceId: deployment.workspaceId,
              deploymentId: deployment.id,
              actorId: deployment.actorId,
              tokenId: deployment.tokenId,
              toolName,
              argumentsObj,
              secrets,
            });
            if (!consumed) {
              return reject(
                403,
                -32005,
                "TOOL_APPROVAL_DENIED",
                "id" in m ? (m.id ?? null) : null,
                "Tool approval denied, expired, or mismatched.",
                { approvalId: approvalIdHeader },
                true,
              );
            }
          } else {
            if (!port && !isWebOnlyRole()) {
              return reject(503, -32000, "MCP_DEPLOYMENT_UNAVAILABLE");
            }
            const checkSession = Boolean(session) || req.method !== "POST";
            if (checkSession && !deployment.principalKey)
              return reject(403, -32000, "MCP_SESSION_FORBIDDEN");
            const approval = await createMcpGatewayApproval({
              workspaceId: deployment.workspaceId,
              deploymentId: deployment.id,
              actorId: deployment.actorId,
              tokenId: deployment.tokenId,
              toolName,
              argumentsObj,
              secrets,
            });
            if (!wantsSseWait) {
              return reject(
                200,
                -32005,
                "TOOL_APPROVAL_REQUIRED",
                "id" in m ? (m.id ?? null) : null,
                "Approval required",
                {
                  approvalId: approval.id,
                  shortCode: approval.shortCode,
                  expiresAt: approval.expiresAt.toISOString(),
                },
                true,
              );
            }
            pendingSseApproval = {
              approval,
              message: m,
              toolName,
              argumentsObj,
            };
          }
        }
      }

      if (
        !batch &&
        "method" in m &&
        "id" in m &&
        ["tasks/get", "tasks/result", "tasks/cancel", "tasks/list"].includes(
          m.method,
        )
      ) {
        if (!deployment.principalKey) {
          return reject(403, -32000, "MCP_SESSION_FORBIDDEN", m.id ?? null);
        }
        const taskScope = {
          workspaceId: deployment.workspaceId,
          deploymentId: deployment.id,
          principalKey: deployment.principalKey,
        };
        const paramsObj =
          "params" in m &&
          m.params &&
          typeof m.params === "object" &&
          !Array.isArray(m.params)
            ? (m.params as Record<string, unknown>)
            : {};
        if (m.method === "tasks/list") {
          const cursor =
            typeof paramsObj.cursor === "string" ? paramsObj.cursor : undefined;
          const limit =
            typeof paramsObj.limit === "number" ? paramsObj.limit : undefined;
          const result = await listMcpAsyncTasks(taskScope, { cursor, limit });
          terminal = { jsonrpc: "2.0", id: m.id, result };
          await log(200);
          return Response.json(terminal);
        }
        const taskId =
          typeof paramsObj.taskId === "string" ? paramsObj.taskId.trim() : "";
        if (!taskId) {
          return reject(
            400,
            -32602,
            "MCP_INVALID_TASK_ID",
            m.id ?? null,
            "taskId is required",
          );
        }
        if (m.method === "tasks/get") {
          const found = await getMcpAsyncTask(taskScope, taskId);
          if (!found) {
            return reject(
              404,
              -32001,
              "MCP_TASK_NOT_FOUND",
              m.id ?? null,
              "Task not found",
            );
          }
          terminal = { jsonrpc: "2.0", id: m.id, result: found };
          await log(200);
          return Response.json(terminal);
        }
        if (m.method === "tasks/cancel") {
          const cancelled = await cancelMcpAsyncTask(taskScope, taskId);
          if (!cancelled) {
            return reject(
              404,
              -32001,
              "MCP_TASK_NOT_FOUND",
              m.id ?? null,
              "Task not found",
            );
          }
          terminal = { jsonrpc: "2.0", id: m.id, result: cancelled };
          await log(200);
          return Response.json(terminal);
        }
        if (m.method === "tasks/result") {
          const taskResult = await getMcpAsyncTaskResult(taskScope, taskId);
          if (taskResult.kind === "not_found") {
            return reject(
              404,
              -32001,
              "MCP_TASK_NOT_FOUND",
              m.id ?? null,
              "Task not found",
            );
          }
          if (taskResult.kind === "failed") {
            terminal = {
              jsonrpc: "2.0",
              id: m.id,
              error: taskResult.error,
            };
            await log(200, taskResult.error.data.reason, true);
            return Response.json(terminal);
          }
          if (taskResult.kind === "working") {
            terminal = {
              jsonrpc: "2.0",
              id: m.id,
              result: { task: taskResult.task },
            };
            await log(200);
            return Response.json(terminal);
          }
          terminal = {
            jsonrpc: "2.0",
            id: m.id,
            result: taskResult.result,
          };
          await log(200);
          return Response.json(terminal);
        }
      }

      if (
        !batch &&
        "method" in m &&
        m.method === "tools/call" &&
        toolName &&
        !pendingSseApproval
      ) {
        const paramsObj =
          "params" in m &&
          m.params &&
          typeof m.params === "object" &&
          !Array.isArray(m.params)
            ? (m.params as Record<string, unknown>)
            : {};
        const metaObj =
          paramsObj._meta &&
          typeof paramsObj._meta === "object" &&
          !Array.isArray(paramsObj._meta)
            ? (paramsObj._meta as Record<string, unknown>)
            : undefined;
        const taskMeta = metaObj?.["modelcontextprotocol.io/task"];
        const wantsAsyncTask = asyncHeader || Boolean(taskMeta);
        if (wantsAsyncTask) {
          const rawArgs = paramsObj.arguments;
          const argumentsObj =
            rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
              ? (rawArgs as Record<string, unknown>)
              : {};
          const ttlMs =
            taskMeta &&
            typeof taskMeta === "object" &&
            !Array.isArray(taskMeta) &&
            typeof (taskMeta as Record<string, unknown>).ttl === "number"
              ? ((taskMeta as Record<string, unknown>).ttl as number)
              : undefined;
          asyncToolCall = {
            message: m,
            toolName,
            argumentsObj,
            ttlMs,
          };
        }
      }

      if (only && "method" in m && m.method === "initialize")
        m.params = { ...m.params, capabilities: {} };
      messages.push(m);
    }
    if (!messages.length)
      return deniedReplies.length
        ? Response.json(deniedReplies)
        : new Response(null, { status: 202 });
    body = batch ? messages : messages[0];
    if (batch) rpcMethod = "batch";
  }
  if (!port && !isWebOnlyRole()) {
    return reject(503, -32000, "MCP_DEPLOYMENT_UNAVAILABLE");
  }
  const useSession =
    Boolean(session) ||
    req.method !== "POST" ||
    (rpcMethod === "initialize" &&
      req.headers.get("accept")?.includes("text/event-stream"));
  if (useSession && !deployment.principalKey)
    return reject(403, -32000, "MCP_SESSION_FORBIDDEN");
  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  });
  // A retained session is not authority. Bind its upstream connection to the
  // resolved principal and current grant, never to caller-supplied headers.
  headers.set(
    "x-toolplane-mcp-owner",
    createHash("sha256")
      .update(
        JSON.stringify([
          deployment.id,
          deployment.principalKey,
          only,
          policy,
          readonlyMode,
        ]),
      )
      .digest("hex"),
  );
  if (session) headers.set("mcp-session-id", session);
  if (version) headers.set("mcp-protocol-version", version);
  const filter = (message: unknown) =>
    filterGatewayReply(message, calls, only, policy, { readonlyMode });

  const reminderHeaderValue = governanceReminders.length
    ? governanceReminders
        .map((r) => r.message.replace(/[\r\n]+/g, " ").trim())
        .join(" | ")
        .slice(0, 1000)
    : undefined;
  const reminderNotifications: JSONRPCMessage[] = governanceReminders.map(
    (item) =>
      ({
        jsonrpc: "2.0",
        method: "notifications/toolplane_governance_reminder",
        params: { toolName: item.toolName, message: item.message },
      }) as JSONRPCMessage,
  );

  if (asyncToolCall && !pendingSseApproval) {
    if (!deployment.principalKey) {
      return reject(403, -32000, "MCP_SESSION_FORBIDDEN");
    }
    const taskReply = await startMcpAsyncToolTask({
      workspaceId: deployment.workspaceId,
      deploymentId: deployment.id,
      principalKey: deployment.principalKey,
      actorId: deployment.actorId,
      tokenId: deployment.tokenId,
      toolName: asyncToolCall.toolName,
      argumentsObj: asyncToolCall.argumentsObj,
      port,
      useSession: Boolean(useSession),
      headers,
      rpcMessage: asyncToolCall.message,
      filter,
      secrets,
      ttlMs: asyncToolCall.ttlMs,
      timeoutMs: deployment.timeoutMs,
    });
    const msgId =
      "id" in asyncToolCall.message && asyncToolCall.message.id !== undefined
        ? asyncToolCall.message.id
        : 0;
    terminal = {
      jsonrpc: "2.0",
      id: msgId,
      result: taskReply,
    } as JSONRPCMessage;
    const outHeaders = new Headers({
      "cache-control": "private, no-store, no-transform",
    });
    if (reminderHeaderValue) {
      outHeaders.set("x-toolplane-governance-reminder", reminderHeaderValue);
    }
    await log(200, undefined, false, false, {
      asyncTaskId: taskReply.task.taskId,
    });
    return Response.json(terminal, { status: 200, headers: outHeaders });
  }

  if (pendingSseApproval) {
    const pending = pendingSseApproval;
    const enc = new TextEncoder();
    const msgId = "id" in pending.message ? (pending.message.id ?? null) : null;
    const outHeaders = new Headers({
      "content-type": "text/event-stream",
      "cache-control": "private, no-store, no-transform",
    });
    if (reminderHeaderValue) {
      outHeaders.set("x-toolplane-governance-reminder", reminderHeaderValue);
    }
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const sendEvent = (payload: unknown) => {
          controller.enqueue(
            enc.encode(`event: message\ndata: ${JSON.stringify(payload)}\n\n`),
          );
        };
        try {
          sendEvent({
            jsonrpc: "2.0",
            method: "notifications/toolplane_approval_required",
            params: {
              approvalId: pending.approval.id,
              shortCode: pending.approval.shortCode,
              toolName: pending.toolName,
              expiresAt: pending.approval.expiresAt.toISOString(),
            },
          });
          const decision = await waitForMcpGatewayApprovalDecision(
            pending.approval.id,
            pending.approval.expiresAt,
            req.signal,
          );
          if (decision !== "approved") {
            await log(403, "TOOL_APPROVAL_DENIED", false, true, {
              approvalId: pending.approval.id,
              decision,
            });
            sendEvent({
              jsonrpc: "2.0",
              id: msgId,
              error: {
                code: -32005,
                message:
                  decision === "expired"
                    ? "Approval expired"
                    : "Approval denied",
                data: {
                  reason: "TOOL_APPROVAL_DENIED",
                  approvalId: pending.approval.id,
                },
              },
            });
            controller.close();
            return;
          }
          const { consumed } = await consumeMcpGatewayApproval({
            approvalId: pending.approval.id,
            workspaceId: deployment.workspaceId,
            deploymentId: deployment.id,
            actorId: deployment.actorId,
            tokenId: deployment.tokenId,
            toolName: pending.toolName,
            argumentsObj: pending.argumentsObj,
            secrets,
          });
          if (!consumed) {
            await log(403, "TOOL_APPROVAL_DENIED", false, true, {
              approvalId: pending.approval.id,
            });
            sendEvent({
              jsonrpc: "2.0",
              id: msgId,
              error: {
                code: -32005,
                message: "Tool approval denied, expired, or mismatched.",
                data: {
                  reason: "TOOL_APPROVAL_DENIED",
                  approvalId: pending.approval.id,
                },
              },
            });
            controller.close();
            return;
          }
          for (const notice of reminderNotifications) {
            sendEvent(notice);
          }
          const idleMs = deployment.timeoutMs ?? 305_000;
          const watchdog = createCallWatchdog({
            idleTimeoutMs: idleMs,
            maxTimeoutMs: Math.max(idleMs * 6, 30 * 60_000),
            signal: req.signal,
            label: `gateway:${pending.toolName}`,
          });
          const upstreamHeaders = new Headers(headers);
          upstreamHeaders.set("x-toolplane-stream-progress", "true");
          const upstream = await fetchUpstreamGateway(
            port,
            deployment.id,
            useSession ? "session" : "",
            {
              method: "POST",
              headers: upstreamHeaders,
              body: JSON.stringify(pending.message),
              signal: watchdog.signal,
            },
          );
          if (
            upstream.body &&
            upstream.headers.get("content-type")?.includes("text/event-stream")
          ) {
            let failed = false;
            const filteredStream = gatewayEventStream(
              upstream.body,
              (m) => {
                if (extractMcpProgressNotification(m)) {
                  watchdog.progress();
                }
                const value = filter(m);
                if (value && !("method" in value)) terminal = value;
                if (
                  value &&
                  ("error" in value ||
                    ("result" in value && value.result.isError === true))
                )
                  failed = true;
                return value;
              },
              (reason) => {
                watchdog.complete();
                void log(upstream.status, reason, failed);
              },
              [],
            );
            const reader = filteredStream.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              controller.enqueue(value);
            }
            controller.close();
            return;
          }
          const text = await upstream.text();
          watchdog.complete();
          if (!upstream.ok || !text) {
            await log(upstream.status, "MCP_UPSTREAM_REJECTED", true);
            sendEvent({
              jsonrpc: "2.0",
              id: msgId,
              error: {
                code: -32000,
                message: "MCP_UPSTREAM_REJECTED",
                data: { reason: "MCP_UPSTREAM_REJECTED" },
              },
            });
            controller.close();
            return;
          }
          const result = filter(JSON.parse(text));
          terminal = result;
          const failed = Boolean(
            result &&
              ("error" in result ||
                ("result" in result && result.result.isError === true)),
          );
          await log(upstream.status, undefined, failed);
          if (result) sendEvent(result);
          controller.close();
        } catch {
          await log(
            502,
            req.signal.aborted
              ? "MCP_REQUEST_CANCELLED"
              : "MCP_TRANSPORT_FAILED",
            true,
          );
          try {
            sendEvent({
              jsonrpc: "2.0",
              id: msgId,
              error: {
                code: -32000,
                message: req.signal.aborted
                  ? "MCP_REQUEST_CANCELLED"
                  : "MCP_TRANSPORT_FAILED",
                data: {
                  reason: req.signal.aborted
                    ? "MCP_REQUEST_CANCELLED"
                    : "MCP_TRANSPORT_FAILED",
                },
              },
            });
            controller.close();
          } catch {
            /* stream already closed */
          }
        }
      },
    });
    return new Response(stream, { status: 200, headers: outHeaders });
  }

  const idleMs = deployment.timeoutMs ?? 305_000;
  const watchdog = createCallWatchdog({
    idleTimeoutMs: idleMs,
    maxTimeoutMs: Math.max(idleMs * 6, 30 * 60_000),
    signal: req.signal,
    label: `gateway:${rpcMethod ?? req.method}`,
  });
  try {
    const hasProgressMeta =
      body &&
      !Array.isArray(body) &&
      "params" in body &&
      body.params &&
      typeof body.params === "object" &&
      "_meta" in body.params &&
      body.params._meta &&
      typeof body.params._meta === "object" &&
      "progressToken" in body.params._meta;
    if (wantsDownstreamSse || hasProgressMeta) {
      headers.set("x-toolplane-stream-progress", "true");
    }
    const upstream = await fetchUpstreamGateway(
      port,
      deployment.id,
      useSession ? "session" : "",
      {
        method: req.method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: watchdog.signal,
      },
    );
    const outHeaders = new Headers({
      "cache-control": "private, no-store, no-transform",
    });
    if (reminderHeaderValue) {
      outHeaders.set("x-toolplane-governance-reminder", reminderHeaderValue);
    }
    const sid = upstream.headers.get("mcp-session-id");
    if (sid) outHeaders.set("mcp-session-id", sid);
    if (
      upstream.body &&
      upstream.headers.get("content-type")?.includes("text/event-stream")
    ) {
      outHeaders.set("content-type", "text/event-stream");
      let failed = false;
      const stream = gatewayEventStream(
        upstream.body,
        (m) => {
          if (extractMcpProgressNotification(m)) {
            watchdog.progress();
          }
          const value = filter(m);
          if (value && !("method" in value) && !Array.isArray(body))
            terminal = value;
          if (
            value &&
            ("error" in value ||
              ("result" in value && value.result.isError === true))
          )
            failed = true;
          return value;
        },
        (reason) => {
          watchdog.complete();
          void log(
            upstream.status,
            reason,
            failed,
            false,
            governanceReminders.length
              ? {
                  governanceReminders: governanceReminders.map(
                    (r) => r.toolName,
                  ),
                }
              : undefined,
          );
        },
        [...deniedReplies, ...reminderNotifications],
      );
      return new Response(stream, {
        status: upstream.status,
        headers: outHeaders,
      });
    }
    const text = await upstream.text();
    watchdog.complete();
    if (!text) {
      await log(upstream.status);
      if (upstream.ok && deniedReplies.length)
        return Response.json(deniedReplies, { headers: outHeaders });
      return new Response(null, {
        status: upstream.status,
        headers: outHeaders,
      });
    }
    const raw = JSON.parse(text);
    if (!upstream.ok)
      return reject(upstream.status, -32000, "MCP_UPSTREAM_REJECTED");
    const result = Array.isArray(raw)
      ? [
          ...deniedReplies,
          ...raw.flatMap((m) => {
            const value = filter(m);
            return value ? [value] : [];
          }),
        ]
      : filter(raw);
    terminal = result;
    const failed = (Array.isArray(result) ? result : [result]).some(
      (m) =>
        m && ("error" in m || ("result" in m && m.result.isError === true)),
    );
    await log(
      upstream.status,
      undefined,
      failed,
      false,
      governanceReminders.length
        ? {
            governanceReminders: governanceReminders.map((r) => r.toolName),
          }
        : undefined,
    );
    return Response.json(result, {
      status: upstream.status,
      headers: outHeaders,
    });
  } catch {
    watchdog.complete();
    return reject(
      502,
      -32000,
      req.signal.aborted
        ? "MCP_REQUEST_CANCELLED"
        : watchdog.timedOut === "max"
          ? "MCP_MAX_TIMEOUT"
          : watchdog.timedOut === "idle"
            ? "MCP_IDLE_TIMEOUT"
            : "MCP_TRANSPORT_FAILED",
    );
  }
}

export function proxyMcpRpcRequest(
  req: Request,
  deployment: McpGatewayDeployment,
): Promise<Response> {
  if (deployment.oauth && !isWebOnlyRole()) {
    return withCurrentOAuthBridge(
      deployment.workspaceId,
      deployment.id,
      (_spec, snapshot) =>
        withLogContext(
          {
            callId: randomUUID(),
            workspaceId: deployment.workspaceId,
            deploymentId: deployment.id,
            secrets: [
              ...snapshot.redactionValues,
              ...(deployment.redactionSecrets ?? []),
            ],
          },
          () => proxyRpcRequest(req, deployment, snapshot.port),
        ),
    ).catch(() =>
      NextResponse.json({ error: "deployment unavailable" }, { status: 503 }),
    );
  }
  return withLogContext(
    {
      callId: randomUUID(),
      workspaceId: deployment.workspaceId,
      deploymentId: deployment.id,
    },
    () =>
      withDeploymentSandboxAccess(deployment.sandbox?.id, req.signal, () =>
        proxyRpcRequest(req, deployment),
      ),
  );
}
