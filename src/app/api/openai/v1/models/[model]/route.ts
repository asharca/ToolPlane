import { authenticateExternalApp } from "@/lib/external-apps/auth";
import { externalJson, externalRoute } from "@/lib/external-apps/http";
import { assertModel } from "@/lib/external-apps/input";
import { externalModel } from "@/lib/external-apps/protocol";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = externalRoute(
  "/models/[model]",
  async (request, { params }: { params: Promise<{ model: string }> }) => {
    await authenticateExternalApp(request);
    assertModel((await params).model);
    return externalJson(externalModel);
  },
);
