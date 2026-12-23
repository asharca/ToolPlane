import { externalJson, withExternalAppErrors } from "@/lib/external-apps/http";
import {
  cancelResponse,
  currentResponse,
  ownedResponse,
} from "@/lib/external-apps/responses";
import { authenticateWidgetVisitor } from "@/lib/external-apps/widget";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ publicId: string; responseId: string }> };

export const POST = withExternalAppErrors<Context>(
  "/api/embed/apps/[publicId]/responses/[responseId]/cancel",
  async (request, context) => {
    const { publicId, responseId } = await context.params;
    const principal = await authenticateWidgetVisitor(request, publicId);
    const row = await ownedResponse(principal, responseId);
    await cancelResponse(principal, row);
    return externalJson(await currentResponse(row));
  },
);
