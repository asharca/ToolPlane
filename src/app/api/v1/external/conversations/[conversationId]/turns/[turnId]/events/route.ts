import { authenticateExternalUser } from "@/lib/external-apps/auth";
import { resumeExternalTurn } from "@/lib/external-apps/conversations";
import { externalRoute, externalTurnStream } from "@/lib/external-apps/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

/** Replays the turn from its start, then follows it live. */
export const GET = externalRoute(
  "/api/v1/external/conversations/[conversationId]/turns/[turnId]/events",
  async (
    request,
    context: { params: Promise<{ conversationId: string; turnId: string }> },
  ) => {
    const principal = await authenticateExternalUser(request);
    const { conversationId, turnId } = await context.params;
    const observer = new AbortController();
    const events = await resumeExternalTurn(
      principal,
      conversationId,
      turnId,
      AbortSignal.any([request.signal, observer.signal]),
    );
    return externalTurnStream(principal, conversationId, turnId, events, () =>
      observer.abort(),
    );
  },
);
