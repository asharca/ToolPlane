import { authenticateExternalUser } from "@/lib/external-apps/auth";
import { listConversationItems } from "@/lib/external-apps/conversations";
import { externalPage, externalRoute } from "@/lib/external-apps/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = externalRoute(
  "/conversations/[conversationId]/items",
  async (request, context: { params: Promise<{ conversationId: string }> }) => {
    const principal = await authenticateExternalUser(request);
    const { conversationId } = await context.params;
    return externalPage(
      request,
      await listConversationItems(principal, conversationId),
    );
  },
);
