import "server-only";
import { db } from "@/lib/db";
import type { ExternalAppPrincipal } from "./auth";
import { mcpIdentity } from "./mcp-identity";

/** MCP connections of the target and whose account end users act as on each. */
export async function externalAppMcp(
  app: Pick<ExternalAppPrincipal, "target" | "sharedMcpIds">,
) {
  const select = {
    id: true,
    name: true,
    source: true,
    sourceRef: true,
    installCfg: true,
    server: { select: { name: true } },
  } as const;
  const links =
    app.target.kind === "assistant"
      ? await db.chatAssistantMcpGrant.findMany({
          where: { assistantId: app.target.id },
          orderBy: { deploymentId: "asc" },
          select: { deployment: { select } },
        })
      : await db.agentServer.findMany({
          where: { agentId: app.target.id },
          orderBy: { deploymentId: "asc" },
          select: { deployment: { select } },
        });
  return links.map(({ deployment }) => ({
    id: deployment.id,
    name: deployment.name || deployment.server?.name || deployment.id,
    url: deployment.source === "remote" ? deployment.sourceRef : null,
    identity: mcpIdentity(deployment, app.sharedMcpIds),
  }));
}
