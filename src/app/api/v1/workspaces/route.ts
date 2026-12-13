import { db } from "@/lib/db";
import { resolveRequestUser } from "@/lib/auth/request-user";
import { workspaceAccessWhere } from "@/lib/workspace/scope";
import { withRequestLogging } from "@/lib/observability/http";
import { controlJsonResponse } from "@/lib/control/http";

export const runtime = "nodejs";

export const GET = withRequestLogging(
  "/api/v1/workspaces",
  async function GET(req: Request) {
    const user = await resolveRequestUser(req);
    if (!user) {
      return controlJsonResponse(
        { error: "unauthorized", message: "Authentication required." },
        401,
      );
    }
    const workspaces = await db.workspace.findMany({
      where: workspaceAccessWhere(user.id, "read"),
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        slug: true,
        name: true,
        status: true,
        defaultModelProviderId: true,
        defaultModel: true,
        createdAt: true,
        updatedAt: true,
        _count: {
          select: {
            agents: true,
            modelProviders: true,
            deployments: true,
            installedSkills: true,
            sandboxes: true,
            knowledgeBases: true,
          },
        },
      },
    });
    return controlJsonResponse({ workspaces });
  },
);
