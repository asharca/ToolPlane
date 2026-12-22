import { authenticateExternalUser } from "@/lib/external-apps/auth";
import { cancelExternalTurn } from "@/lib/external-apps/conversations";
import { externalJson, externalRoute } from "@/lib/external-apps/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = externalRoute(
  "/api/v1/external/conversations/[conversationId]/turns/[turnId]/cancel",
  async (
    request,
    context: { params: Promise<{ conversationId: string; turnId: string }> },
  ) => {
    const principal = await authenticateExternalUser(request);
    const { conversationId, turnId } = await context.params;
    return externalJson({
      cancel_requested: await cancelExternalTurn(
        principal,
        conversationId,
        turnId,
      ),
    });
  },
);
