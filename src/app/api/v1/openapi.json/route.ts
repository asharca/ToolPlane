import { agentPublicApiOpenApi } from "@/lib/agents/public-api/openapi";
import { a2aOpenApi } from "@/lib/a2a/openapi";
import { externalAppsOpenApi } from "@/lib/external-apps/openapi";

export const dynamic = "force-static";

export function GET() {
  return Response.json(
    {
      ...agentPublicApiOpenApi,
      tags: [externalAppsOpenApi.tag, ...a2aOpenApi.tags],
      components: {
        ...agentPublicApiOpenApi.components,
        securitySchemes: {
          ...agentPublicApiOpenApi.components.securitySchemes,
          ...a2aOpenApi.securitySchemes,
          ...externalAppsOpenApi.securitySchemes,
        },
        schemas: {
          ...a2aOpenApi.schemas,
          ...externalAppsOpenApi.schemas,
        },
      },
      paths: {
        ...externalAppsOpenApi.paths,
        ...a2aOpenApi.paths,
        ...agentPublicApiOpenApi.paths,
      },
    },
    {
      headers: {
        "cache-control": "public, max-age=300",
        "access-control-allow-origin": "*",
      },
    },
  );
}
