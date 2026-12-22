import {
  resolveWorkspaceScope,
  workspaceAccessWhere,
} from "@/lib/workspace/scope";
import {
  runtimeNotReadyResponse,
  withRequestLogging,
} from "@/lib/observability/http";
import { workspaceAccessResponse } from "@/lib/workspace/access-stream";
import { createUIMessageStreamResponse } from "ai";
import { resolveRequestUser } from "@/lib/auth/request-user";
import { db } from "@/lib/db";
import { AttachmentMessageError } from "@/lib/attachments/messages";
import { parseChatTurn } from "@/lib/chat/schemas";
import { ChatServiceError } from "@/lib/chat/shared";
import { getChatThreadForUser } from "@/lib/chat/threads";
import {
  cancelChatRun,
  chatRunHeaders,
  type ChatRunOutput,
} from "@/lib/chat/run-control";
import { runChatTurn } from "@/lib/chat/turn";
import { RuntimeUnavailableError } from "@/lib/runtime/ownership-state";

export const runtime = "nodejs";
export const maxDuration = 60;

export const POST = withRequestLogging(
  "/api/v1/chat/threads/[threadId]/turns",
  async function POST(
    req: Request,
    { params }: { params: Promise<{ threadId: string }> },
  ) {
    const user = await resolveRequestUser(req);
    if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
    let raw: unknown;
    try {
      raw = await req.json();
    } catch {
      return Response.json({ error: "Bad request" }, { status: 400 });
    }
    const input = parseChatTurn(raw);
    if (!input)
      return Response.json({ error: "Invalid chat turn" }, { status: 400 });

    const { threadId } = await params;
    const authorizedThread = await db.chatThread.findFirst({
      where: { id: threadId, workspace: workspaceAccessWhere(user.id) },
      select: { workspaceId: true },
    });
    const scope =
      authorizedThread &&
      (await resolveWorkspaceScope(
        { id: authorizedThread.workspaceId },
        user.id,
      ));
    if (!scope)
      return Response.json({ error: "Chat thread not found" }, { status: 404 });
    let output: ChatRunOutput | null;
    try {
      output = await runChatTurn(scope, threadId, input);
    } catch (error) {
      if (error instanceof RuntimeUnavailableError)
        return runtimeNotReadyResponse();
      return error instanceof ChatServiceError ||
        error instanceof AttachmentMessageError
        ? Response.json({ error: error.message }, { status: error.status })
        : Response.json({ error: "Chat request failed" }, { status: 500 });
    }
    if (!output) return new Response(null, { status: 204 });
    return workspaceAccessResponse(
      createUIMessageStreamResponse({
        stream: output.stream,
        headers: chatRunHeaders(output),
      }),
      scope,
      req.signal,
    );
  },
);

export const DELETE = withRequestLogging(
  "/api/v1/chat/threads/[threadId]/turns",
  async function DELETE(
    req: Request,
    { params }: { params: Promise<{ threadId: string }> },
  ) {
    const user = await resolveRequestUser(req);
    if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const { threadId } = await params;
    const thread = await getChatThreadForUser(user.id, threadId);
    if (!thread)
      return Response.json({ error: "Chat thread not found" }, { status: 404 });
    let input: unknown;
    try {
      input = await req.json();
    } catch {
      return Response.json({ error: "Bad request" }, { status: 400 });
    }
    if (
      !input ||
      typeof input !== "object" ||
      !("turnId" in input) ||
      typeof input.turnId !== "string" ||
      !input.turnId
    ) {
      return Response.json({ error: "A turn ID is required" }, { status: 400 });
    }
    const scope = await resolveWorkspaceScope(
      { id: thread.workspaceId },
      user.id,
    );
    if (!scope)
      return Response.json({ error: "Chat thread not found" }, { status: 404 });
    // A delayed stop must never cancel a newer turn.
    const requested = await cancelChatRun(scope, threadId, input.turnId);
    return Response.json(
      { stopRequested: requested, turnId: input.turnId },
      { status: requested ? 202 : 200 },
    );
  },
);
