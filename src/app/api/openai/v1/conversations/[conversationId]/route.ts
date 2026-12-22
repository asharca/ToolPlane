import { z } from "zod";
import { authenticateExternalUser } from "@/lib/external-apps/auth";
import {
  deleteExternalConversation,
  readExternalConversation,
  updateExternalConversation,
} from "@/lib/external-apps/conversations";
import {
  externalJson,
  externalRoute,
  readExternalBody,
} from "@/lib/external-apps/http";
import { MetadataSchema } from "@/lib/external-apps/input";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const path = "/conversations/[conversationId]";
type Context = { params: Promise<{ conversationId: string }> };
const BodySchema = z.object({ metadata: MetadataSchema }).strict();

export const GET = externalRoute(path, async (request, context: Context) => {
  const principal = await authenticateExternalUser(request);
  const { conversationId } = await context.params;
  return externalJson(
    await readExternalConversation(principal, conversationId),
  );
});

export const POST = externalRoute(path, async (request, context: Context) => {
  const principal = await authenticateExternalUser(request);
  const { conversationId } = await context.params;
  const { metadata } = await readExternalBody(request, BodySchema);
  return externalJson(
    await updateExternalConversation(principal, conversationId, metadata),
  );
});

export const DELETE = externalRoute(path, async (request, context: Context) => {
  const principal = await authenticateExternalUser(request);
  const { conversationId } = await context.params;
  return externalJson(
    await deleteExternalConversation(principal, conversationId),
  );
});
