import { recordEvent } from "@/lib/observability/events";
import { withRequestLogging } from "@/lib/observability/http";
import { NextResponse } from "next/server";
import {
  agentRuntimeTokenFromRequest,
  bindRuntimeLogContext,
} from "@/lib/agents/runtime-access";
import { resolveAgentRuntimeGrant } from "@/lib/agents/runtime-grant";
import {
  listSessionMcpTools,
  callSessionMcpTool,
} from "@/lib/process/session-mcp";
import { sessionMcpContextFromIdentity } from "@/lib/process/session-mcp-context";
import { z } from "zod";
import { parseJson } from "@/lib/agents/public-api/body";
import {
  assertScopedTokenAccess,
  intersectScopedToolPolicy,
  logScopedTokenDenied,
  ScopedTokenError,
  type ScopedTokenInfo,
  verifyActiveScopedTokenById,
} from "@/lib/auth/scoped-token";
import { db } from "@/lib/db";
import {
  evaluateToolGovernance,
  safeCompileGovernancePolicy,
} from "@/lib/governance/evaluate";
import { readMcpToolCatalog } from "@/lib/process/mcp-tool-catalog";
import {
  consumeMcpGatewayApproval,
  createMcpGatewayApproval,
} from "@/lib/process/mcp-gateway-approvals";
import { PluginError } from "@/lib/plugins/catalog";

const preEffectDenials: Record<string, true> = {
  MCP_SESSION_FORBIDDEN: true,
  MCP_REVISION_FORBIDDEN: true,
  MCP_GRANT_REVOKED: true,
  MCP_TOOL_FORBIDDEN: true,
  MCP_TOOL_UNAVAILABLE: true,
  MCP_DEFINITION_CHANGED: true,
  MCP_RUNTIME_FILES_CHANGED: true,
  MCP_IMMUTABLE_IMAGE_REQUIRED: true,
  MCP_CAPTURE_IDENTITY_MISMATCH: true,
  MCP_PREPARATION_REQUIRED: true,
  MCP_SESSION_RECIPE_UNSUPPORTED: true,
  MCP_AGENT_SANDBOX_UNSUPPORTED: true,
  MCP_EXACT_PACKAGE_VERSION_REQUIRED: true,
  MCP_CONNECTION_RESTART_REQUIRED: true,
  MCP_CONNECTION_UNAVAILABLE: true,
  MCP_CREDENTIAL_MIGRATION_REQUIRED: true,
  MCP_CREDENTIAL_SCOPE_INVALID: true,
  MCP_CREDENTIAL_INVALID: true,
  MCP_CREDENTIAL_REQUIRED: true,
  MCP_REAUTH_REQUIRED: true,
  AGENT_CREDENTIAL_REVOKED: true,
};

export const runtime = "nodejs";
export const maxDuration = 320;
const runtimeRpc = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: z
      .union([z.string().max(200), z.number().finite(), z.null()])
      .optional(),
    method: z.string().min(1).max(80),
    params: z.json().optional(),
  })
  .strict();

export const POST = withRequestLogging(
  "/api/v1/agent-runtime/mcp/[deploymentId]/rpc",
  async function POST(
    req: Request,
    { params }: { params: Promise<{ deploymentId: string }> },
  ) {
    const token = await agentRuntimeTokenFromRequest(req);
    if (!token)
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });

    const { deploymentId } = await params;
    if (!token.deploymentIds.includes(deploymentId)) {
      return NextResponse.json(
        { error: "deployment is outside the runtime grant" },
        { status: 403 },
      );
    }
    const grant = await resolveAgentRuntimeGrant(token);
    if (!grant) {
      return NextResponse.json(
        { error: "runtime grant is no longer valid" },
        { status: 403 },
      );
    }

    bindRuntimeLogContext(token);
    let scopedToken: ScopedTokenInfo | null = null;
    let grantActorId: string | null = null;
    if (token.a2aTaskId && typeof db.a2ATask?.findUnique === "function") {
      const taskRow = await db.a2ATask.findUnique({
        where: { id: token.a2aTaskId },
        select: { grant: true },
      });
      if (
        taskRow?.grant &&
        typeof taskRow.grant === "object" &&
        !Array.isArray(taskRow.grant) &&
        "actorId" in taskRow.grant &&
        typeof (taskRow.grant as { actorId?: unknown }).actorId === "string"
      ) {
        grantActorId = (taskRow.grant as { actorId: string }).actorId;
      }
      const entryPolicy =
        taskRow?.grant &&
        typeof taskRow.grant === "object" &&
        !Array.isArray(taskRow.grant) &&
        "entryPolicy" in taskRow.grant
          ? (taskRow.grant as { entryPolicy?: { scopedTokenId?: unknown } })
              .entryPolicy
          : undefined;
      const scopedTokenId =
        entryPolicy && typeof entryPolicy.scopedTokenId === "string"
          ? entryPolicy.scopedTokenId
          : undefined;
      if (scopedTokenId) {
        scopedToken = await verifyActiveScopedTokenById(
          scopedTokenId,
          token.workspaceId,
        );
        if (!scopedToken) {
          await logScopedTokenDenied({
            workspaceId: token.workspaceId,
            deploymentId,
            agentId: token.agentId,
            tokenId: scopedTokenId,
            route: "/api/v1/agent-runtime/mcp/[deploymentId]/rpc",
            method: "POST",
            errorCode: "TOKEN_REVOKED_OR_EXPIRED",
          });
          return NextResponse.json(
            {
              error: "scoped token is revoked or expired",
              errorCode: "TOKEN_REVOKED_OR_EXPIRED",
            },
            { status: 403 },
          );
        }
        try {
          assertScopedTokenAccess(
            { credential: "scoped-token", token: scopedToken },
            {
              workspaceId: token.workspaceId,
              deploymentId,
              agentId: token.agentId,
            },
          );
        } catch (error) {
          if (error instanceof ScopedTokenError) {
            await logScopedTokenDenied({
              workspaceId: token.workspaceId,
              deploymentId,
              agentId: token.agentId,
              tokenId: scopedToken.id,
              route: "/api/v1/agent-runtime/mcp/[deploymentId]/rpc",
              method: "POST",
              errorCode: error.code,
            });
            return NextResponse.json(
              { error: error.code, errorCode: error.code },
              { status: error.status },
            );
          }
          throw error;
        }
      }
    }
    const context = sessionMcpContextFromIdentity({
      workspaceId: token.workspaceId,
      agentId: token.agentId,
      agentRevisionId: token.agentRevisionId,
      conversationId: token.conversationId,
      a2aContextId: token.a2aContextId,
    });
    const parsed = await parseJson(req, runtimeRpc, 1_048_576);
    if (!parsed.ok) {
      return NextResponse.json(
        { error: "invalid JSON-RPC request" },
        { status: parsed.reason === "too_large" ? 413 : 400 },
      );
    }
    const body = parsed.value;
    const id = body.id ?? null;
    try {
      if (body.method === "initialize") {
        return NextResponse.json({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "ToolPlane session MCP", version: "1.0.0" },
          },
        });
      }
      if (body.method === "notifications/initialized")
        return new Response(null, { status: 202 });
      if (body.method === "ping")
        return NextResponse.json({ jsonrpc: "2.0", id, result: {} });
      if (body.method === "tools/list") {
        const tools = await listSessionMcpTools(context, deploymentId);
        if (!scopedToken) {
          return NextResponse.json({ jsonrpc: "2.0", id, result: { tools } });
        }
        const clipped = intersectScopedToolPolicy(
          { mode: "all", allowedTools: [] },
          scopedToken,
          tools,
        );
        const filtered =
          clipped.mode === "allowlist"
            ? tools.filter((item) => clipped.allowedTools.includes(item.name))
            : tools;
        return NextResponse.json({
          jsonrpc: "2.0",
          id,
          result: { tools: filtered },
        });
      }
      if (body.method === "tools/call") {
        const params = "params" in body ? body.params : null;
        if (
          !params ||
          typeof params !== "object" ||
          !("name" in params) ||
          typeof params.name !== "string"
        ) {
          return NextResponse.json(
            {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: "Invalid tool parameters" },
            },
            { status: 400 },
          );
        }
        const args = "arguments" in params ? params.arguments : {};
        if (!args || typeof args !== "object" || Array.isArray(args)) {
          return NextResponse.json(
            {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: "Invalid tool arguments" },
            },
            { status: 400 },
          );
        }
        let governanceReminder: string | undefined;
        if (scopedToken || typeof db.deployment?.findFirst === "function") {
          const deploymentRow =
            typeof db.deployment?.findFirst === "function"
              ? await db.deployment.findFirst({
                  where: { id: deploymentId, workspaceId: token.workspaceId },
                  select: { installCfg: true, governancePolicy: true },
                })
              : null;
          if (scopedToken) {
            const storedCatalog = readMcpToolCatalog(deploymentRow?.installCfg);
            const effectiveCatalog =
              storedCatalog.length > 0
                ? storedCatalog
                : scopedToken.toolMode === "readonly"
                  ? await listSessionMcpTools(context, deploymentId)
                  : [];
            const clipped = intersectScopedToolPolicy(
              { mode: "all", allowedTools: [] },
              scopedToken,
              effectiveCatalog.length > 0 ? effectiveCatalog : undefined,
            );
            const toolAllowed =
              clipped.mode !== "allowlist" ||
              clipped.allowedTools.includes(params.name);
            if (!toolAllowed) {
              await logScopedTokenDenied({
                workspaceId: token.workspaceId,
                deploymentId,
                agentId: token.agentId,
                tokenId: scopedToken.id,
                route: "/api/v1/agent-runtime/mcp/[deploymentId]/rpc",
                method: "POST",
                errorCode: "MCP_TOOL_FORBIDDEN",
              });
              return NextResponse.json(
                {
                  jsonrpc: "2.0",
                  id,
                  error: {
                    code: -32003,
                    message: "Tool call denied by scoped token policy",
                    data: { reason: "MCP_TOOL_FORBIDDEN" },
                  },
                },
                { status: 403 },
              );
            }
          }
          if (deploymentRow?.governancePolicy) {
            const policy = safeCompileGovernancePolicy({
              governancePolicy: deploymentRow.governancePolicy,
            });
            const gov = evaluateToolGovernance(policy, {
              target: "tool_call",
              toolName: params.name,
              deploymentId,
              argumentsObj: args as Record<string, unknown>,
              entryKind: "mcp_gateway",
            });
            if (gov.action === "block") {
              await recordEvent({
                domain: "mcp",
                eventName: "mcp.rpc",
                workspaceId: token.workspaceId,
                deploymentId,
                rpcMethod: "tools/call",
                toolName: params.name,
                httpStatus: 403,
                outcome: "denied",
                errorCode: "TOOL_GOVERNANCE_BLOCKED",
                actorId: grantActorId ?? undefined,
                tokenId: scopedToken?.id ?? undefined,
                attributes: {
                  ruleId: gov.matchedRules[0]?.ruleId,
                  ...(scopedToken ? { tokenId: scopedToken.id } : {}),
                },
              });
              return NextResponse.json(
                {
                  jsonrpc: "2.0",
                  id,
                  error: {
                    code: -32602,
                    message:
                      gov.reason ??
                      "Tool call blocked by deployment governance",
                    data: {
                      reason: "TOOL_GOVERNANCE_BLOCKED",
                      ruleId: gov.matchedRules[0]?.ruleId,
                    },
                  },
                },
                { status: 403 },
              );
            }
            if (gov.action === "ask") {
              const approvalIdHeader = req.headers
                .get("x-toolplane-approval-id")
                ?.trim();
              if (approvalIdHeader) {
                const { consumed } = await consumeMcpGatewayApproval({
                  approvalId: approvalIdHeader,
                  workspaceId: token.workspaceId,
                  deploymentId,
                  actorId: grantActorId,
                  tokenId: scopedToken?.id ?? null,
                  toolName: params.name,
                  argumentsObj: args as Record<string, unknown>,
                });
                if (!consumed) {
                  return NextResponse.json(
                    {
                      jsonrpc: "2.0",
                      id,
                      error: {
                        code: -32005,
                        message:
                          "Tool approval denied, expired, or mismatched.",
                        data: {
                          reason: "TOOL_APPROVAL_DENIED",
                          approvalId: approvalIdHeader,
                        },
                      },
                    },
                    { status: 403 },
                  );
                }
              } else {
                const approval = await createMcpGatewayApproval({
                  workspaceId: token.workspaceId,
                  deploymentId,
                  actorId: grantActorId,
                  tokenId: scopedToken?.id ?? null,
                  toolName: params.name,
                  argumentsObj: args as Record<string, unknown>,
                });
                return NextResponse.json(
                  {
                    jsonrpc: "2.0",
                    id,
                    error: {
                      code: -32005,
                      message: gov.reason ?? "Approval required",
                      data: {
                        reason: "TOOL_APPROVAL_REQUIRED",
                        approvalId: approval.id,
                        shortCode: approval.shortCode,
                        expiresAt: approval.expiresAt.toISOString(),
                      },
                    },
                  },
                  { status: 200 },
                );
              }
            }
            if (gov.action === "remind" && gov.reminderMessage) {
              governanceReminder = gov.reminderMessage;
              await recordEvent({
                domain: "mcp",
                eventName: "gateway.governance_reminder",
                workspaceId: token.workspaceId,
                deploymentId,
                rpcMethod: "tools/call",
                toolName: params.name,
                outcome: "success",
                actorId: grantActorId ?? undefined,
                tokenId: scopedToken?.id ?? undefined,
                attributes: {
                  ruleIds: gov.matchedRules
                    .filter((m) => m.action === "remind")
                    .map((m) => m.ruleId),
                  ...(scopedToken ? { tokenId: scopedToken.id } : {}),
                },
              });
            }
          }
        }
        const result = await callSessionMcpTool(
          context,
          deploymentId,
          params.name,
          args as Record<string, unknown>,
          { token, signal: req.signal },
        );
        return NextResponse.json(
          { jsonrpc: "2.0", id, result },
          governanceReminder
            ? {
                headers: {
                  "x-toolplane-governance-reminder": governanceReminder
                    .replace(/[\r\n]+/g, " ")
                    .slice(0, 500),
                },
              }
            : undefined,
        );
      }
      const forbiddenResponse = {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32601,
          message: "Method not allowed",
          data: { reason: "MCP_METHOD_FORBIDDEN" },
        },
      };
      await recordEvent({
        domain: "mcp",
        eventName: "mcp.rpc",
        workspaceId: context.workspaceId,
        deploymentId,
        rpcMethod: body.method,
        httpStatus: 403,
        outcome: "denied",
        errorCode: "MCP_METHOD_FORBIDDEN",
        detail: { request: body, response: forbiddenResponse },
      });
      return NextResponse.json(forbiddenResponse, { status: 403 });
    } catch (error) {
      const errorKey =
        error instanceof Error
          ? "code" in error && typeof error.code === "string"
            ? error.code
            : error.message
          : null;
      const reason =
        errorKey && Object.hasOwn(preEffectDenials, errorKey)
          ? errorKey
          : error instanceof PluginError && error.code === "listing_unavailable"
            ? "MCP_LISTING_UNAVAILABLE"
            : null;
      const unknown = body.method === "tools/call" && !reason;
      const toolName =
        body.method === "tools/call" &&
        "params" in body &&
        body.params &&
        typeof body.params === "object" &&
        !Array.isArray(body.params) &&
        "name" in body.params &&
        typeof body.params.name === "string"
          ? body.params.name
          : undefined;
      const errorResponse = {
        jsonrpc: "2.0",
        id,
        error: {
          code: unknown ? -32004 : -32003,
          message: unknown
            ? "Tool execution outcome is unknown; do not retry automatically"
            : "Session tool unavailable or grant revoked",
          // Denial codes are fixed policy identifiers, never secrets or tool output.
          data: unknown
            ? { status: "execution_unknown" }
            : reason
              ? { reason }
              : undefined,
        },
      };
      await recordEvent({
        domain: "mcp",
        eventName: "mcp.rpc",
        workspaceId: context.workspaceId,
        deploymentId,
        rpcMethod: body.method,
        ...(toolName ? { toolName } : {}),
        httpStatus: unknown ? 502 : 403,
        outcome: reason ? "denied" : "error",
        errorCode:
          reason ??
          (unknown ? "MCP_TOOL_EXECUTION_UNKNOWN" : "MCP_SESSION_UNAVAILABLE"),
        detail: { request: body, response: errorResponse },
      });
      return NextResponse.json(errorResponse, { status: unknown ? 502 : 403 });
    }
  },
);
