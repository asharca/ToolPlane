import { authenticateExternalUser } from "@/lib/external-apps/auth";
import { externalJson, externalRoute } from "@/lib/external-apps/http";
import {
  cancelResponse,
  currentResponse,
  ownedResponse,
} from "@/lib/external-apps/responses";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = externalRoute(
  "/responses/[responseId]/cancel",
  async (request, context: { params: Promise<{ responseId: string }> }) => {
    const principal = await authenticateExternalUser(request);
    const { responseId } = await context.params;
    const response = await ownedResponse(principal, responseId);
    await cancelResponse(principal, response);
    return externalJson(await currentResponse(response));
  },
);
