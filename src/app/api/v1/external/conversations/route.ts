import { authenticateExternalUser } from "@/lib/external-apps/auth";
import {
  createExternalConversation,
  listExternalConversations,
} from "@/lib/external-apps/conversations";
import { externalJson, externalRoute } from "@/lib/external-apps/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const path = "/api/v1/external/conversations";

export const GET = externalRoute(path, async (request) =>
  externalJson({
    conversations: await listExternalConversations(
      await authenticateExternalUser(request),
    ),
  }),
);

export const POST = externalRoute(path, async (request) =>
  externalJson(
    await createExternalConversation(await authenticateExternalUser(request)),
    201,
  ),
);
