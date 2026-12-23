import { externalJson, withExternalAppErrors } from "@/lib/external-apps/http";
import { issueWidgetSession } from "@/lib/external-apps/widget";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ publicId: string }> };

export const POST = withExternalAppErrors<Context>(
  "/api/embed/apps/[publicId]/session",
  async (request, context) => {
    const { publicId } = await context.params;
    return externalJson(await issueWidgetSession(request, publicId));
  },
);
