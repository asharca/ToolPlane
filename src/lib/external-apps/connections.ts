import "server-only";
import { db } from "@/lib/db";
import type { ExternalAppPrincipal } from "./auth";
import { mcpIdentity, type McpIdentity } from "./mcp-identity";

export const EXTERNAL_APP_MCP_DEPLOYMENT_SELECT = {
  id: true,
  name: true,
  source: true,
  sourceRef: true,
  installCfg: true,
  server: { select: { name: true } },
} as const;

export type ExternalAppMcpDeployment = {
  id: string;
  name: string | null;
  source: string | null;
  sourceRef: string | null;
  installCfg: unknown;
  server: { name: string } | null;
};

export type ExternalAppMcpView = {
  id: string;
  name: string;
  url: string | null;
  identity: McpIdentity;
};

export function mapExternalAppMcp(
  deployments: readonly ExternalAppMcpDeployment[],
  sharedMcpIds: readonly string[],
): ExternalAppMcpView[] {
  return deployments.map((deployment) => ({
    id: deployment.id,
    name: deployment.name || deployment.server?.name || deployment.id,
    url: deployment.source === "remote" ? deployment.sourceRef : null,
    identity: mcpIdentity(deployment, sharedMcpIds),
  }));
}

/** MCP connections of the target and whose account end users act as on each. */
export async function externalAppMcp(
  app: Pick<ExternalAppPrincipal, "target" | "sharedMcpIds">,
): Promise<ExternalAppMcpView[]> {
  const links =
    app.target.kind === "assistant"
      ? await db.chatAssistantMcpGrant.findMany({
          where: { assistantId: app.target.id },
          orderBy: { deploymentId: "asc" },
          select: {
            deployment: { select: EXTERNAL_APP_MCP_DEPLOYMENT_SELECT },
          },
        })
      : await db.agentServer.findMany({
          where: { agentId: app.target.id },
          orderBy: { deploymentId: "asc" },
          select: {
            deployment: { select: EXTERNAL_APP_MCP_DEPLOYMENT_SELECT },
          },
        });
  return mapExternalAppMcp(
    links.map(({ deployment }) => deployment),
    app.sharedMcpIds,
  );
}
