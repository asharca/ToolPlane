import { workspaceAccessWhere } from "@/lib/workspace/scope";
import { withRequestLogging } from "@/lib/observability/http";
import { resolveRequestPrincipal } from "@/lib/auth/request-user";
import {
  enforceScopedPrincipal,
  extractBearerSecret,
  logScopedTokenDenied,
  ScopedTokenError,
  scopedTokenErrorResponse,
} from "@/lib/auth/scoped-token";
import { db } from "@/lib/db";
import { livePort } from "@/lib/process/supervisor";
import { findAgentConversationSandbox } from "@/lib/agents/conversation-sandbox";
import {
  proxyConversationWorkspace,
  wakeConversationWorkspace,
} from "@/lib/agents/conversation-workspace-proxy";
import { resolvePinnedAgent } from "@/lib/agents/revisions";
import {
  archivedSandbox,
  migratableArchiveSandbox,
  serveHistoricalSandboxFiles,
} from "@/lib/agents/historical-sandbox";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Params = { params: Promise<{ workSessionId: string; path?: string[] }> };

const SANDBOX_READONLY_TOOLS = new Set([
  "list_dir",
  "read_file",
  "download_file",
]);
const SANDBOX_ALL_KNOWN_TOOLS = new Set([
  "list_dir",
  "read_file",
  "download_file",
  "write_file",
  "delete_file",
  "shell_exec",
  "process_exec",
]);
const SANDBOX_ALLOWED_RPC_METHODS = new Set([
  "initialize",
  "notifications/initialized",
  "ping",
  "tools/list",
  "tools/call",
]);

async function proxy(req: Request, { params }: Params) {
  const { workSessionId, path = [] } = await params;
  const principal = await resolveRequestPrincipal(req);
  if (!principal || principal.credential === "toolkit-token")
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  const user = principal.user;
  const work = await db.workSession.findFirst({
    where: {
      id: workSessionId,
      workspace: workspaceAccessWhere(user.id),
    },
    include: {
      conversation: { include: { sandbox: { include: { deployment: true } } } },
      sandbox: { include: { deployment: true } },
      agent: true,
    },
  });
  if (!work) return Response.json({ error: "Not found" }, { status: 404 });
  const denied = await enforceScopedPrincipal(req, principal, {
    workspaceId: work.workspaceId,
    agentId: work.agentId,
    route: "/api/v1/work-sessions/[workSessionId]/sandbox/[[...path]]",
  });
  if (denied) return denied;
  let filterToolsList: ((name: string) => boolean) | null = null;
  if (
    principal.credential === "scoped-token" &&
    principal.token &&
    (principal.token.toolMode === "readonly" ||
      principal.token.toolMode === "allowlist")
  ) {
    const scopedToken = principal.token;
    const toolMode = scopedToken.toolMode;
    const allowedSet = new Set(scopedToken.allowedTools);
    const isToolAllowed = (name: string) =>
      toolMode === "readonly"
        ? SANDBOX_READONLY_TOOLS.has(name)
        : allowedSet.has(name);
    const denySandbox = async (
      errorCode: "TOKEN_READONLY_FORBIDDEN" | "TOKEN_TOOL_FORBIDDEN",
    ) => {
      await logScopedTokenDenied({
        workspaceId: work.workspaceId,
        agentId: work.agentId,
        actorId: user.id,
        tokenId: scopedToken.id,
        route,
        method: req.method,
        errorCode,
        secrets: extractBearerSecret(req),
      });
      return scopedTokenErrorResponse(new ScopedTokenError(errorCode, 403));
    };

    if (path[0] === "terminal") {
      return denySandbox("TOKEN_TOOL_FORBIDDEN");
    }
    if (path[0] === "wake") {
      if (toolMode === "readonly") {
        return denySandbox("TOKEN_READONLY_FORBIDDEN");
      }
      if (
        !scopedToken.allowedTools.some((t) => SANDBOX_ALL_KNOWN_TOOLS.has(t))
      ) {
        return denySandbox("TOKEN_TOOL_FORBIDDEN");
      }
    } else if (path[0] === "rpc") {
      if (req.method !== "POST") {
        return denySandbox("TOKEN_TOOL_FORBIDDEN");
      }
      let payload: unknown;
      try {
        payload = JSON.parse(await req.clone().text());
      } catch {
        return Response.json(
          { error: "Invalid workspace request" },
          { status: 400 },
        );
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return denySandbox("TOKEN_TOOL_FORBIDDEN");
      }
      const rpc = payload as {
        method?: unknown;
        params?: { name?: unknown } | null;
      };
      const rpcMethod = typeof rpc.method === "string" ? rpc.method : "";
      if (!SANDBOX_ALLOWED_RPC_METHODS.has(rpcMethod)) {
        return denySandbox("TOKEN_TOOL_FORBIDDEN");
      }
      if (rpcMethod === "tools/call") {
        const toolName =
          typeof rpc.params?.name === "string" ? rpc.params.name : "";
        if (!toolName || !isToolAllowed(toolName)) {
          return denySandbox("TOKEN_TOOL_FORBIDDEN");
        }
      } else if (rpcMethod === "tools/list") {
        filterToolsList = isToolAllowed;
      }
    } else if (req.method !== "GET") {
      return denySandbox(
        toolMode === "readonly"
          ? "TOKEN_READONLY_FORBIDDEN"
          : "TOKEN_TOOL_FORBIDDEN",
      );
    }
  }
  const historical =
    work.runtimeKind !== "pi-sdk" ||
    work.agent.runtimeKind !== "pi-sdk" ||
    work.agent.retiredAt ||
    work.legacyRevisionUnresolved ||
    !work.agentRevisionId ||
    work.conversation.legacyRevisionUnresolved ||
    work.conversation.agentRevisionId !== work.agentRevisionId;
  if (historical)
    return serveHistoricalSandboxFiles(
      req,
      path,
      work.conversation.sandbox ?? work.sandbox,
      work.conversationId,
    );
  try {
    await resolvePinnedAgent(work.agent, work.agentRevisionId);
  } catch {
    return Response.json(
      { error: "Session authorization is no longer available." },
      { status: 403 },
    );
  }
  if (
    path.length === 1 &&
    path[0] === "wake" &&
    (!archivedSandbox(work.conversation.sandbox) ||
      migratableArchiveSandbox(work.conversation.sandbox))
  )
    return wakeConversationWorkspace(req, {
      workspaceId: work.workspaceId,
      agentId: work.agentId,
      conversationId: work.conversationId,
    });
  if (archivedSandbox(work.conversation.sandbox))
    return serveHistoricalSandboxFiles(
      req,
      path,
      work.conversation.sandbox,
      work.conversationId,
    );
  const response = await proxyConversationWorkspace(req, path, async () => {
    const current = await db.workSession.findFirst({
      where: {
        id: workSessionId,
        agentId: work.agentId,
        agentRevisionId: work.agentRevisionId,
        legacyRevisionUnresolved: false,
        conversation: {
          agentRevisionId: work.agentRevisionId,
          legacyRevisionUnresolved: false,
        },
        agent: { retiredAt: null, runtimeKind: work.runtimeKind },
        workspace: workspaceAccessWhere(user.id),
      },
    });
    if (!current) return null;
    const mapping = await findAgentConversationSandbox({
      workspaceId: work.workspaceId,
      agentId: work.agentId,
      conversationId: work.conversationId,
    });
    if (
      !mapping ||
      mapping.readOnly ||
      (current.sandboxId && current.sandboxId !== mapping.sandboxId)
    )
      return null;
    const port = livePort(mapping.deploymentId);
    return port
      ? {
          port,
          sandboxId: mapping.sandboxId,
          workspaceRoot: mapping.workspaceRoot,
        }
      : null;
  });
  if (
    filterToolsList &&
    response.status === 200 &&
    response.headers.get("content-type")?.includes("application/json")
  ) {
    try {
      const data = (await response.json()) as {
        result?: { tools?: Array<{ name?: unknown }> };
        [key: string]: unknown;
      };
      if (Array.isArray(data?.result?.tools)) {
        data.result.tools = data.result.tools.filter(
          (tool) =>
            typeof tool?.name === "string" && filterToolsList(tool.name),
        );
      }
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      return Response.json(data, { status: response.status, headers });
    } catch {
      return Response.json(
        { error: "Conversation workspace returned invalid JSON" },
        { status: 502 },
      );
    }
  }
  return response;
}
const route = "/api/v1/work-sessions/[workSessionId]/sandbox/[[...path]]";
export const GET = withRequestLogging(route, proxy);
export const POST = withRequestLogging(route, proxy);
export const DELETE = withRequestLogging(route, proxy);
