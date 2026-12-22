import { authenticateExternalApp } from "@/lib/external-apps/auth";
import { externalAppMcp } from "@/lib/external-apps/conversations";
import { externalJson, externalRoute } from "@/lib/external-apps/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = externalRoute("/api/v1/external", async (request) => {
  const app = await authenticateExternalApp(request);
  return externalJson({
    id: app.appId,
    name: app.name,
    target: app.target.kind,
    mcp: await externalAppMcp(app),
  });
});
