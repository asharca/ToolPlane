import "server-only";
import { db } from "@/lib/db";
import { getTransportSettings } from "@/lib/admin/transport-settings";
import { accessRevision } from "./store";
import {
  liveMcpRuntimeSnapshot,
  startProcess,
  killProcess,
  type LiveMcpRuntimeSnapshot,
} from "@/lib/process/supervisor";
import type { SpawnSpec } from "@/lib/process/spawn-spec";
import { resolveMcpConnectionSpawnSpec } from "@/lib/process/mcp-credentials";
import { remoteMcpConnectionIdentity } from "@/lib/remote-mcp/classification";
import { runMcpDeploymentCall } from "@/lib/workspace/mcp-operation";

/** A port alone isn't authority: the owner must still hold the same live grant. */
export async function checkedOAuthBridge(
  processId: string,
  deploymentId: string,
) {
  const row = await db.mcpOAuthCredential.findUnique({
    where: { deploymentId },
    select: {
      encryptedAccessToken: true,
      status: true,
      expiresAt: true,
      resource: true,
      issuer: true,
      deployment: {
        select: { source: true, sourceRef: true, installCfg: true },
      },
    },
  });
  if (!row) throw new Error("MCP_CREDENTIAL_REQUIRED");
  if (row.status !== "active") throw new Error("MCP_REAUTH_REQUIRED");
  const live = liveMcpRuntimeSnapshot(processId);
  const cfg = row.deployment.installCfg;
  if (
    (row.expiresAt && row.expiresAt.getTime() <= Date.now()) ||
    row.deployment.source !== "remote" ||
    !row.deployment.sourceRef ||
    new URL(row.deployment.sourceRef).href !== row.resource ||
    !cfg ||
    typeof cfg !== "object" ||
    Array.isArray(cfg) ||
    cfg.authType !== "oauth" ||
    cfg.issuer !== row.issuer ||
    !live?.oauthRevision ||
    live.oauthRevision !== accessRevision(row.encryptedAccessToken)
  ) {
    throw new Error("MCP_CONNECTION_RESTART_REQUIRED");
  }
  if (
    row.resource.startsWith("http:") &&
    cfg.allowUnsafeHttp !== true &&
    !(await getTransportSettings()).allowHttp
  ) {
    throw new Error("MCP_CONNECTION_UNAVAILABLE");
  }
  return live;
}

/** Live-only access for callers that don't already hold the deployment operation lock. */
export async function withCurrentOAuthBridge<T>(
  workspaceId: string,
  deploymentId: string,
  operation: (
    spec: Extract<SpawnSpec, { kind: "remote" }>,
    snapshot: LiveMcpRuntimeSnapshot,
  ) => Promise<T>,
): Promise<T> {
  const result = await runMcpDeploymentCall(
    workspaceId,
    deploymentId,
    async (lease) => {
      const live = liveMcpRuntimeSnapshot(deploymentId);
      if (!live) throw new Error("MCP_CONNECTION_UNAVAILABLE");
      try {
        const { spec } = await resolveMcpConnectionSpawnSpec({
          workspaceId,
          deploymentId,
        });
        if (spec.kind !== "remote" || !spec.oauth)
          throw new Error("MCP_DEFINITION_CHANGED");
        // A rotated token or changed endpoint replaces the running bridge.
        if (
          live.oauthRevision !== spec.oauth.revision ||
          live.remoteConnectionIdentity !== remoteMcpConnectionIdentity(spec)
        )
          await lease.drainCalls();
        await startProcess(deploymentId, spec, { workspaceId });
        const snapshot = await checkedOAuthBridge(deploymentId, deploymentId);
        return { spec, snapshot };
      } catch (error) {
        if (
          error instanceof Error &&
          ["MCP_CREDENTIAL_REQUIRED", "MCP_REAUTH_REQUIRED"].includes(
            error.message,
          )
        ) {
          await lease.drainCalls();
          await killProcess(deploymentId, { finalStatus: "setup_required" });
        }
        throw error;
      }
    },
    ({ spec, snapshot }) => operation(spec, snapshot),
  );
  if (!result.accepted) throw new Error("MCP_CONNECTION_UNAVAILABLE");
  return result.value;
}
