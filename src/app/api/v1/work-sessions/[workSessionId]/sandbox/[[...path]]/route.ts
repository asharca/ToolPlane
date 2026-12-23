import { workspaceAccessWhere } from "@/lib/workspace/scope";
import { withRequestLogging } from "@/lib/observability/http";
import { resolveRequestPrincipal } from "@/lib/auth/request-user";
import { enforceScopedPrincipal } from "@/lib/auth/scoped-token";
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
  return proxyConversationWorkspace(req, path, async () => {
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
}
const route = "/api/v1/work-sessions/[workSessionId]/sandbox/[[...path]]";
export const GET = withRequestLogging(route, proxy);
export const POST = withRequestLogging(route, proxy);
export const DELETE = withRequestLogging(route, proxy);
