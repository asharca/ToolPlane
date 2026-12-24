import { getTranslations } from "next-intl/server";
import { resolveWorkspaceScope } from "@/lib/workspace/scope";
import { logSystemEvent } from "@/lib/observability/system";
import { resolveRequestUser } from "@/lib/auth/request-user";

import { getProvider } from "@/lib/agents/queries";
import { withRequestLogging } from "@/lib/observability/http";
import {
  refreshProviderModels,
  revalidateProviderViews,
} from "@/lib/agents/provider-model-refresh";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withRequestLogging(
  "/api/v1/workspaces/[slug]/providers/[providerId]/models",
  async function POST(
    req: Request,
    { params }: { params: Promise<{ slug: string; providerId: string }> },
  ) {
    const user = await resolveRequestUser(req);
    if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const { slug, providerId } = await params;
    const workspace = await resolveWorkspaceScope({ slug }, user.id);
    if (!workspace)
      return Response.json({ error: "Workspace not found" }, { status: 404 });
    const provider = await getProvider(workspace.id, providerId);
    if (!provider)
      return Response.json({ error: "Provider not found" }, { status: 404 });
    try {
      const failure = await refreshProviderModels(
        workspace.id,
        providerId,
        provider,
      );
      if (failure) {
        const t = await getTranslations("console.agents.modelsFetchErrors");
        return Response.json(
          {
            error:
              failure.reason === "status"
                ? t("status", { status: failure.status })
                : t(failure.reason),
          },
          { status: 502 },
        );
      }
      revalidateProviderViews(slug);
      return Response.json({
        savedAt: Date.now(),
      });
    } catch (error) {
      logSystemEvent("providers.models.refresh_failed", {
        error,
        workspaceId: workspace.id,
        providerId,
        actorId: user.id,
      });
      return Response.json(
        { error: "Could not refresh provider models." },
        { status: 502 },
      );
    }
  },
);
