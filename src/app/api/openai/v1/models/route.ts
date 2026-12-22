import { authenticateExternalApp } from "@/lib/external-apps/auth";
import { externalPage, externalRoute } from "@/lib/external-apps/http";
import { externalModel } from "@/lib/external-apps/protocol";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = externalRoute("/models", async (request) => {
  await authenticateExternalApp(request);
  return externalPage(request, [externalModel]);
});
