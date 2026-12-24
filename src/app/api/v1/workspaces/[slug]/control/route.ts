import { z } from "zod";
import { resolveRequestPrincipal } from "@/lib/auth/request-user";
import {
  assertScopedTokenAccess,
  extractBearerSecret,
  intersectScopedToolPolicy,
  isReadOnlyToolCandidate,
  logScopedTokenDenied,
  ScopedTokenError,
  takeScopedTokenRpm,
} from "@/lib/auth/scoped-token";
import { db } from "@/lib/db";
import { readMcpToolCatalog } from "@/lib/process/mcp-tool-catalog";
import {
  isMcpToolExposedToAi,
  mcpToolPolicyFromStored,
} from "@/lib/workspace/mcp-tool-exposure";
import { withRequestLogging } from "@/lib/observability/http";
import {
  CONTROL_DOMAINS,
  type ControlDomain,
  ControlError,
  resolveUserControlCaller,
} from "@/lib/control/types";
import {
  executeControlOperation,
  getControlOperation,
  listControlCatalog,
} from "@/lib/control/registry";
import {
  controlJsonResponse,
  handleControlRouteError,
  readControlJsonBody,
} from "@/lib/control/http";

export const runtime = "nodejs";
export const maxDuration = 300;

type Context = { params: Promise<{ slug: string }> };

const SCOPED_TOKEN_ALLOWED_ACTIONS = new Set([
  "workspace.get",
  "agents.list",
  "agents.get",
  "agents.chat.send",
  "mcp.list",
  "mcp.get",
  "mcp.inspect_tools",
  "mcp.call_tool",
  "logs.agent_runs",
  "logs.mcp_calls",
]);

const ExecuteBodySchema = z
  .object({
    action: z.string().trim().min(1).max(120),
    input: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();

export const GET = withRequestLogging(
  "/api/v1/workspaces/[slug]/control",
  async function GET(req: Request, { params }: Context) {
    const principal = await resolveRequestPrincipal(req);
    if (!principal || principal.credential === "toolkit-token") {
      return controlJsonResponse(
        { error: "unauthorized", message: "Authentication required." },
        401,
      );
    }
    const { slug } = await params;
    const caller = await resolveUserControlCaller(principal.user.id, slug);
    if (!caller) {
      return controlJsonResponse(
        { error: "not_found", message: "Workspace not found." },
        404,
      );
    }
    const scopedToken =
      principal.credential === "scoped-token" ? principal.token : null;
    if (scopedToken) {
      const secrets = extractBearerSecret(req);
      try {
        assertScopedTokenAccess(
          { credential: "scoped-token", token: scopedToken },
          { workspaceId: caller.workspaceId },
        );
      } catch (error) {
        if (error instanceof ScopedTokenError) {
          await logScopedTokenDenied({
            workspaceId: caller.workspaceId,
            actorId: principal.user.id,
            tokenId: scopedToken.id,
            route: "/api/v1/workspaces/[slug]/control",
            method: req.method,
            errorCode: error.code,
            secrets,
          });
          return controlJsonResponse(
            { error: error.code, message: error.message },
            error.status,
          );
        }
        throw error;
      }
      const rpm = await takeScopedTokenRpm(scopedToken, {
        route: "/api/v1/workspaces/[slug]/control",
        secrets,
      });
      if (!rpm.ok) {
        return Response.json(
          { error: rpm.errorCode, message: "Rate limit exceeded." },
          { status: rpm.status, headers: rpm.headers },
        );
      }
    }
    const rawDomain = new URL(req.url).searchParams.get("domain")?.trim();
    let domain: ControlDomain | undefined;
    if (rawDomain) {
      if (!(CONTROL_DOMAINS as readonly string[]).includes(rawDomain)) {
        return controlJsonResponse(
          {
            error: "invalid_domain",
            message: `Unknown domain: ${rawDomain}`,
            domains: CONTROL_DOMAINS,
          },
          400,
        );
      }
      domain = rawDomain as ControlDomain;
    }
    const rawActions = listControlCatalog({ domain, callerKind: "user" });
    const actions = scopedToken
      ? rawActions.filter((action) => {
          if (!SCOPED_TOKEN_ALLOWED_ACTIONS.has(action.name)) return false;
          if (scopedToken.toolMode === "readonly" && !action.readOnly) {
            return false;
          }
          if (
            scopedToken.toolMode === "allowlist" &&
            action.name === "agents.chat.send"
          ) {
            return false;
          }
          return true;
        })
      : rawActions;
    return controlJsonResponse({
      workspaceSlug: caller.workspaceSlug,
      domains: CONTROL_DOMAINS,
      count: actions.length,
      actions,
    });
  },
);

export const POST = withRequestLogging(
  "/api/v1/workspaces/[slug]/control",
  async function POST(req: Request, { params }: Context) {
    const principal = await resolveRequestPrincipal(req);
    if (!principal || principal.credential === "toolkit-token") {
      return controlJsonResponse(
        { error: "unauthorized", message: "Authentication required." },
        401,
      );
    }
    const user = principal.user;
    const { slug } = await params;
    const caller = await resolveUserControlCaller(user.id, slug);
    if (!caller) {
      return controlJsonResponse(
        { error: "not_found", message: "Workspace not found." },
        404,
      );
    }
    try {
      const raw = await readControlJsonBody(req);
      const parsed = ExecuteBodySchema.safeParse(raw);
      if (!parsed.success) {
        throw new ControlError(
          "invalid_arguments",
          "Body must be { action: string, input?: object }.",
          400,
        );
      }
      const scopedToken =
        principal.credential === "scoped-token" ? principal.token : null;
      if (scopedToken) {
        const secrets = extractBearerSecret(req);
        const op = getControlOperation(parsed.data.action);
        const actionInput = parsed.data.input;
        const targetAgentId =
          typeof actionInput.agentId === "string"
            ? actionInput.agentId
            : undefined;
        const targetDeploymentId =
          typeof actionInput.deploymentId === "string"
            ? actionInput.deploymentId
            : undefined;
        const targetDeploymentIds = Array.isArray(actionInput.deploymentIds)
          ? actionInput.deploymentIds.filter(
              (id): id is string => typeof id === "string" && id.length > 0,
            )
          : [];
        const targetAgentIds = Array.isArray(actionInput.agentIds)
          ? actionInput.agentIds.filter(
              (id): id is string => typeof id === "string" && id.length > 0,
            )
          : [];

        const denyScope = async (
          errorCode: string,
          message: string,
          extra?: { agentId?: string; deploymentId?: string },
        ) => {
          await logScopedTokenDenied({
            workspaceId: caller.workspaceId,
            agentId: extra?.agentId ?? targetAgentId,
            deploymentId: extra?.deploymentId ?? targetDeploymentId,
            actorId: user.id,
            tokenId: scopedToken.id,
            route: "/api/v1/workspaces/[slug]/control",
            method: req.method,
            errorCode,
            secrets,
          });
          return controlJsonResponse({ error: errorCode, message }, 403);
        };

        const checkScopedTarget = async (target: {
          agentId?: string;
          deploymentId?: string;
        }): Promise<Response | null> => {
          try {
            assertScopedTokenAccess(
              { credential: "scoped-token", token: scopedToken },
              {
                workspaceId: caller.workspaceId,
                ...target,
              },
            );
            return null;
          } catch (error) {
            if (error instanceof ScopedTokenError) {
              return denyScope(error.code, error.message, target);
            }
            throw error;
          }
        };

        if (!SCOPED_TOKEN_ALLOWED_ACTIONS.has(parsed.data.action)) {
          return denyScope(
            "TOKEN_ACTION_FORBIDDEN",
            "Scoped tokens cannot execute administrative or unpermitted control actions.",
          );
        }

        const directDenied = await checkScopedTarget({
          agentId: targetAgentId,
          deploymentId: targetDeploymentId,
        });
        if (directDenied) return directDenied;

        for (const depId of targetDeploymentIds) {
          const depDenied = await checkScopedTarget({ deploymentId: depId });
          if (depDenied) return depDenied;
        }
        for (const agId of targetAgentIds) {
          const agDenied = await checkScopedTarget({ agentId: agId });
          if (agDenied) return agDenied;
        }

        if (scopedToken.toolMode === "readonly" && !op?.readOnly) {
          return denyScope(
            "TOKEN_READONLY_FORBIDDEN",
            "Readonly scoped token cannot execute mutating operations.",
          );
        }

        if (
          parsed.data.action === "agents.chat.send" &&
          scopedToken.toolMode !== "all"
        ) {
          return denyScope(
            "TOKEN_TOOL_FORBIDDEN",
            "Tool-restricted scoped tokens cannot execute agents.chat.send.",
          );
        }

        if (
          (parsed.data.action === "agents.get" ||
            parsed.data.action === "agents.chat.send") &&
          scopedToken.agentIds.length > 0 &&
          !targetAgentId
        ) {
          return denyScope(
            "TOKEN_AGENT_FORBIDDEN",
            "agentId is required for agent-scoped tokens.",
          );
        }

        if (
          (parsed.data.action === "mcp.get" ||
            parsed.data.action === "mcp.inspect_tools" ||
            parsed.data.action === "mcp.call_tool") &&
          scopedToken.deploymentIds.length > 0 &&
          !targetDeploymentId
        ) {
          return denyScope(
            "TOKEN_DEPLOYMENT_FORBIDDEN",
            "deploymentId is required for deployment-scoped tokens.",
          );
        }

        if (
          scopedToken.agentIds.length > 0 &&
          (parsed.data.action === "agents.create" ||
            parsed.data.action === "agents.clone")
        ) {
          return denyScope(
            "TOKEN_AGENT_FORBIDDEN",
            "Scoped token cannot create or clone agents outside its allowlist.",
          );
        }

        if (
          scopedToken.deploymentIds.length > 0 &&
          parsed.data.action === "mcp.create"
        ) {
          return denyScope(
            "TOKEN_DEPLOYMENT_FORBIDDEN",
            "Scoped token cannot create deployments outside its allowlist.",
          );
        }

        if (
          (parsed.data.action === "agents.clone" ||
            parsed.data.action === "agents.chat.send") &&
          targetAgentId &&
          scopedToken.deploymentIds.length > 0
        ) {
          const boundServers = await db.agentServer.findMany({
            where: {
              agentId: targetAgentId,
              agent: { workspaceId: caller.workspaceId },
            },
            select: { deploymentId: true },
          });
          for (const srv of boundServers) {
            const boundDenied = await checkScopedTarget({
              deploymentId: srv.deploymentId,
            });
            if (boundDenied) return boundDenied;
          }
        }

        if (
          parsed.data.action.startsWith("agents.channels.") &&
          typeof actionInput.connectionId === "string"
        ) {
          const conn = await db.agentChannelConnection.findFirst({
            where: {
              id: actionInput.connectionId,
              workspaceId: caller.workspaceId,
            },
            select: { agentId: true },
          });
          if (conn) {
            const connDenied = await checkScopedTarget({
              agentId: conn.agentId,
            });
            if (connDenied) return connDenied;
          }
        }

        if (parsed.data.action.startsWith("agents.triggers.")) {
          if (typeof actionInput.triggerId === "string") {
            const trig = await db.agentTrigger.findFirst({
              where: {
                id: actionInput.triggerId,
                workspaceId: caller.workspaceId,
              },
              select: { agentId: true, deliveryConnectionId: true },
            });
            if (trig) {
              const trigDenied = await checkScopedTarget({
                agentId: trig.agentId,
              });
              if (trigDenied) return trigDenied;
              if (trig.deliveryConnectionId) {
                const conn = await db.agentChannelConnection.findFirst({
                  where: {
                    id: trig.deliveryConnectionId,
                    workspaceId: caller.workspaceId,
                  },
                  select: { agentId: true },
                });
                if (conn) {
                  const delivDenied = await checkScopedTarget({
                    agentId: conn.agentId,
                  });
                  if (delivDenied) return delivDenied;
                }
              }
            }
          }
          if (typeof actionInput.deliveryConnectionId === "string") {
            const conn = await db.agentChannelConnection.findFirst({
              where: {
                id: actionInput.deliveryConnectionId,
                workspaceId: caller.workspaceId,
              },
              select: { agentId: true },
            });
            if (conn) {
              const delivDenied = await checkScopedTarget({
                agentId: conn.agentId,
              });
              if (delivDenied) return delivDenied;
            }
          }
        }

        if (
          parsed.data.action === "mcp.call_tool" &&
          typeof actionInput.toolName === "string"
        ) {
          const toolName = actionInput.toolName;
          const deployment = targetDeploymentId
            ? await db.deployment.findFirst({
                where: {
                  id: targetDeploymentId,
                  workspaceId: caller.workspaceId,
                  source: { not: "sandbox" },
                },
                select: {
                  id: true,
                  installCfg: true,
                  mcpToolExposure: true,
                  mcpAllowedTools: true,
                },
              })
            : null;
          const catalog = deployment
            ? readMcpToolCatalog(deployment.installCfg)
            : [];
          const catalogEntry = catalog.find((t) => t.name === toolName);
          const basePolicy = deployment
            ? mcpToolPolicyFromStored(deployment)
            : { mode: "all" as const, allowedTools: [] };
          const clipped = intersectScopedToolPolicy(
            basePolicy,
            scopedToken,
            catalog.length > 0 ? catalog : [{ name: toolName }],
          );
          const allowed =
            isMcpToolExposedToAi(basePolicy, toolName) &&
            (scopedToken.toolMode === "readonly"
              ? isReadOnlyToolCandidate({
                  name: toolName,
                  annotations: catalogEntry?.annotations,
                }) &&
                (clipped.mode !== "allowlist" ||
                  clipped.allowedTools.includes(toolName))
              : clipped.mode !== "allowlist" ||
                clipped.allowedTools.includes(toolName));
          if (!allowed) {
            return denyScope(
              "TOKEN_TOOL_FORBIDDEN",
              "Tool is not allowed for this scoped token.",
            );
          }
        }
        const rpm = await takeScopedTokenRpm(scopedToken, {
          route: "/api/v1/workspaces/[slug]/control",
          agentId: targetAgentId,
          deploymentId: targetDeploymentId,
          secrets,
        });
        if (!rpm.ok) {
          return Response.json(
            { error: rpm.errorCode, message: "Rate limit exceeded." },
            { status: rpm.status, headers: rpm.headers },
          );
        }

        if (
          parsed.data.action === "logs.agent_runs" &&
          scopedToken.agentIds.length > 0 &&
          !targetAgentId
        ) {
          const limit =
            typeof actionInput.limit === "number" &&
            Number.isInteger(actionInput.limit) &&
            actionInput.limit >= 1 &&
            actionInput.limit <= 200
              ? actionInput.limit
              : 50;
          const events = await db.logEvent.findMany({
            where: {
              workspaceId: caller.workspaceId,
              domain: "agent",
              agentId: { in: [...scopedToken.agentIds] },
            },
            orderBy: { occurredAt: "desc" },
            take: limit,
            select: {
              id: true,
              occurredAt: true,
              level: true,
              eventName: true,
              message: true,
              outcome: true,
              agentId: true,
              conversationId: true,
              durationMs: true,
            },
          });
          return controlJsonResponse({
            ok: true,
            action: parsed.data.action,
            result: { events },
          });
        }

        if (
          parsed.data.action === "logs.mcp_calls" &&
          scopedToken.deploymentIds.length > 0 &&
          !targetDeploymentId
        ) {
          const limit =
            typeof actionInput.limit === "number" &&
            Number.isInteger(actionInput.limit) &&
            actionInput.limit >= 1 &&
            actionInput.limit <= 200
              ? actionInput.limit
              : 50;
          const events = await db.logEvent.findMany({
            where: {
              workspaceId: caller.workspaceId,
              domain: "mcp",
              deploymentId: { in: [...scopedToken.deploymentIds] },
            },
            orderBy: { occurredAt: "desc" },
            take: limit,
            select: {
              id: true,
              occurredAt: true,
              level: true,
              eventName: true,
              message: true,
              outcome: true,
              deploymentId: true,
              durationMs: true,
            },
          });
          return controlJsonResponse({
            ok: true,
            action: parsed.data.action,
            result: { events },
          });
        }
      }
      const result = await executeControlOperation(
        caller,
        parsed.data.action,
        parsed.data.input,
      );
      if (
        scopedToken &&
        result &&
        typeof result === "object" &&
        !Array.isArray(result)
      ) {
        const record = result as Record<string, unknown>;
        if (
          parsed.data.action === "mcp.inspect_tools" &&
          scopedToken.toolMode !== "all" &&
          Array.isArray(record.tools)
        ) {
          const tools = record.tools.filter(
            (
              item,
            ): item is {
              name: string;
              annotations?: {
                readOnlyHint?: boolean;
                destructiveHint?: boolean;
              };
            } =>
              Boolean(item) &&
              typeof item === "object" &&
              typeof (item as { name?: unknown }).name === "string",
          );
          const clipped = intersectScopedToolPolicy(
            { mode: "all", allowedTools: [] },
            scopedToken,
            tools,
          );
          const filtered =
            clipped.mode === "allowlist"
              ? tools.filter((tool) => clipped.allowedTools.includes(tool.name))
              : tools;
          return controlJsonResponse({
            ok: true,
            action: parsed.data.action,
            result: { ...record, tools: filtered },
          });
        }
        if (scopedToken.agentIds.length > 0 && Array.isArray(record.agents)) {
          const filtered = record.agents.filter(
            (item) =>
              item &&
              typeof item === "object" &&
              typeof (item as { id?: unknown }).id === "string" &&
              scopedToken.agentIds.includes((item as { id: string }).id),
          );
          return controlJsonResponse({
            ok: true,
            action: parsed.data.action,
            result: { ...record, agents: filtered },
          });
        }
        if (
          scopedToken.deploymentIds.length > 0 &&
          Array.isArray(record.deployments)
        ) {
          const filtered = record.deployments.filter(
            (item) =>
              item &&
              typeof item === "object" &&
              typeof (item as { id?: unknown }).id === "string" &&
              scopedToken.deploymentIds.includes((item as { id: string }).id),
          );
          return controlJsonResponse({
            ok: true,
            action: parsed.data.action,
            result: { ...record, deployments: filtered },
          });
        }
      }
      return controlJsonResponse({
        ok: true,
        action: parsed.data.action,
        result,
      });
    } catch (error) {
      return handleControlRouteError(error, {
        route: "/api/v1/workspaces/[slug]/control",
        workspaceSlug: slug,
        actorId: user.id,
      });
    }
  },
);
