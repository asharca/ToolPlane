import { resolveRequestUser } from "@/lib/auth/request-user";
import { getAgentForRequest } from "@/lib/agents/queries";
import { withRequestLogging } from "@/lib/observability/http";
import { logSystemEvent } from "@/lib/observability/system";
import {
  AgentMessageQueueError,
  type QueueItemMutation,
  type QueuedAgentMessage,
  updateAgentMessageQueue,
} from "@/lib/agents/execution/message-queue";

export const runtime = "nodejs";

function isValidTargetId(value: unknown): value is string {
  return (
    typeof value === "string" && value.trim().length > 0 && value.length <= 200
  );
}

function isValidMessageText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 100_000
  );
}

function parseMutationPayload(
  method: string,
  url: string,
  body: unknown,
):
  | {
      ok: true;
      message: Omit<QueuedAgentMessage, "id"> | QueueItemMutation | null;
    }
  | { ok: false } {
  if (method === "DELETE") {
    const queryId = new URL(url, "http://localhost").searchParams.get("id");
    const bodyId =
      body && typeof body === "object" && "id" in body
        ? (body as { id?: unknown }).id
        : undefined;
    const targetId = queryId ?? bodyId;
    if (targetId === null || targetId === undefined) {
      return { ok: true, message: null };
    }
    if (!isValidTargetId(targetId)) return { ok: false };
    return { ok: true, message: { action: "remove", targetId } };
  }

  if (!body || typeof body !== "object") return { ok: false };
  const record = body as Record<string, unknown>;

  if (typeof record.action === "string") {
    if (!isValidTargetId(record.id)) return { ok: false };
    if (record.action === "remove") {
      return { ok: true, message: { action: "remove", targetId: record.id } };
    }
    if (record.action === "send_now") {
      return { ok: true, message: { action: "send_now", targetId: record.id } };
    }
    if (record.action === "edit" && isValidMessageText(record.text)) {
      return {
        ok: true,
        message: { action: "edit", targetId: record.id, text: record.text },
      };
    }
    return { ok: false };
  }

  if (
    (record.mode === "steer" || record.mode === "follow_up") &&
    isValidMessageText(record.text)
  ) {
    return {
      ok: true,
      message: { mode: record.mode, text: record.text },
    };
  }
  return { ok: false };
}

async function handle(
  req: Request,
  { params }: { params: Promise<{ agentId: string; conversationId: string }> },
) {
  const user = await resolveRequestUser(req);
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const { agentId, conversationId } = await params;
  const agent = await getAgentForRequest(agentId, user.id);
  if (!agent)
    return Response.json({ error: "CONVERSATION_NOT_FOUND" }, { status: 404 });
  const body = await req.json().catch(() => null);
  const parsed = parseMutationPayload(req.method, req.url, body);
  if (!parsed.ok)
    return Response.json({ error: "AGENT_QUEUE_INVALID" }, { status: 400 });
  try {
    return Response.json(
      await updateAgentMessageQueue({
        workspaceId: agent.workspaceId,
        agentId,
        conversationId,
        actorId: user.id,
        message: parsed.message,
      }),
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (error instanceof AgentMessageQueueError)
      return Response.json({ error: error.code }, { status: error.status });
    logSystemEvent("agents.conversation.queue_failed", {
      domain: "agent",
      error,
      workspaceId: agent.workspaceId,
      agentId,
      conversationId,
      actorId: user.id,
    });
    return Response.json({ error: "AGENT_QUEUE_FAILED" }, { status: 502 });
  }
}

export const POST = withRequestLogging(
  "/api/v1/agents/[agentId]/conversations/[conversationId]/queue",
  handle,
);
export const DELETE = withRequestLogging(
  "/api/v1/agents/[agentId]/conversations/[conversationId]/queue",
  handle,
);
