import { authenticateExternalUser } from "@/lib/external-apps/auth";
import {
  deleteExternalConversation,
  readExternalConversation,
} from "@/lib/external-apps/conversations";
import { externalJson, externalRoute } from "@/lib/external-apps/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const path = "/api/v1/external/conversations/[conversationId]";
type Context = { params: Promise<{ conversationId: string }> };

export const GET = externalRoute(path, async (request, context: Context) => {
  const principal = await authenticateExternalUser(request);
  const { conversationId } = await context.params;
  return externalJson(
    await readExternalConversation(principal, conversationId),
  );
});

export const DELETE = externalRoute(path, async (request, context: Context) => {
  const principal = await authenticateExternalUser(request);
  const { conversationId } = await context.params;
  await deleteExternalConversation(principal, conversationId);
  return new Response(null, { status: 204 });
});
