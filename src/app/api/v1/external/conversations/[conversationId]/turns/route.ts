import { authenticateExternalUser } from "@/lib/external-apps/auth";
import { startExternalTurn } from "@/lib/external-apps/conversations";
import {
  collectTurn,
  externalJson,
  externalRoute,
  ExternalTurnSchema,
  externalTurnStream,
  readExternalBody,
} from "@/lib/external-apps/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

export const POST = externalRoute(
  "/api/v1/external/conversations/[conversationId]/turns",
  async (request, context: { params: Promise<{ conversationId: string }> }) => {
    const principal = await authenticateExternalUser(request);
    const { conversationId } = await context.params;
    const body = await readExternalBody(request, ExternalTurnSchema);
    const observer = new AbortController();
    const signal = AbortSignal.any([request.signal, observer.signal]);
    const turn = await startExternalTurn(
      principal,
      conversationId,
      {
        text: body.input,
        idempotencyKey: body.idempotency_key,
        tokens: body.mcp_tokens,
      },
      signal,
    );
    if (body.stream)
      return externalTurnStream(
        principal,
        conversationId,
        turn.turnId,
        turn.events,
        () => observer.abort(),
      );
    const result = await collectTurn(turn.events);
    return externalJson({
      conversation_id: conversationId,
      turn_id: turn.turnId,
      ...(result ?? { status: "running" }),
    });
  },
);
