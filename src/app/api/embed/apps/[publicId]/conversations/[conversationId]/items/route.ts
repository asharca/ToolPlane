import { listConversationItems } from "@/lib/external-apps/conversations";
import { externalJson, withExternalAppErrors } from "@/lib/external-apps/http";
import { authenticateWidgetVisitor } from "@/lib/external-apps/widget";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = {
  params: Promise<{ publicId: string; conversationId: string }>;
};

export const GET = withExternalAppErrors<Context>(
  "/api/embed/apps/[publicId]/conversations/[conversationId]/items",
  async (request, context) => {
    const { publicId, conversationId } = await context.params;
    const principal = await authenticateWidgetVisitor(request, publicId);
    const items = await listConversationItems(principal, conversationId);
    return externalJson({ items });
  },
);
