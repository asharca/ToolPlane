import "server-only";

import {
  type WorkspaceScope,
  workspaceScopeWhere,
} from "@/lib/workspace/scope";
import { PluginError } from "@/lib/plugins/catalog";
import { db } from "@/lib/db";
import {
  AgentRevisionError,
  pinCurrentAgentRevision,
  publishAgentRevisionInTransaction,
} from "@/lib/agents/revisions";
import { visiblePluginWhere } from "@/lib/plugins/catalog";

/** Apply exactly one reviewed package over the applied revision, never the mutable draft. */
export async function applyPiPackageToAgent(
  scope: WorkspaceScope<"plugins">,
  input: {
    agentId: string;
    expectedRevisionId: string;
    package: { marketInstallId: string; releaseId: string; integrity: string };
    syncTarget?: { releaseId: string; requestedById: string };
  },
) {
  return db.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id=${scope.id} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "Agent" WHERE id=${input.agentId} AND "workspaceId"=${scope.id} FOR UPDATE`;
      if (
        !(await tx.workspace.findFirst({
          where: workspaceScopeWhere(scope),
          select: { id: true },
        }))
      )
        throw new PluginError(
          "not_authorized",
          "Workspace access denied.",
          403,
        );
      if (input.syncTarget) {
        const pending = await tx.agentPiPackage.findFirst({
          where: {
            agentId: input.agentId,
            marketInstallId: input.package.marketInstallId,
            targetReleaseId: input.syncTarget.releaseId,
            syncRequestedById: input.syncTarget.requestedById,
            syncStatus: "pending",
            agent: { workspaceId: scope.id },
            marketInstall: {
              targetWorkspaceId: scope.id,
              currentReleaseId: input.syncTarget.releaseId,
              status: "ready",
            },
          },
          select: { agentId: true },
        });
        if (!pending)
          throw new AgentRevisionError("PI_PACKAGE_SYNC_SUPERSEDED");
      }
      const agent = await tx.agent.findFirst({
        where: {
          id: input.agentId,
          workspaceId: scope.id,
          runtimeKind: "pi-sdk",
          retiredAt: null,
          publicRuntimeAllocation: null,
        },
        select: { id: true },
      });
      if (!agent) throw new AgentRevisionError("AGENT_NOT_FOUND");
      const current = await pinCurrentAgentRevision(tx, input.agentId);
      if (current.id !== input.expectedRevisionId)
        throw new AgentRevisionError("AGENT_REVISION_CONFLICT");
      // The revision validator intersects the existing Agent grants with the
      // live deployment catalog. A plugin update never creates an AgentServer.
      const install = await tx.marketInstall.findFirst({
        where: {
          id: input.package.marketInstallId,
          targetWorkspaceId: scope.id,
          currentReleaseId: input.package.releaseId,
          status: "ready",
          listing: {
            ...visiblePluginWhere(scope.id),
            status: "published",
            releases: {
              some: {
                id: input.package.releaseId,
                checksum: input.package.integrity,
                reviewStatus: "approved",
              },
            },
          },
        },
        select: { id: true },
      });
      if (!install) throw new AgentRevisionError("PI_PACKAGE_UNAVAILABLE");
      await tx.agentPiPackage.upsert({
        where: {
          agentId_marketInstallId: {
            agentId: input.agentId,
            marketInstallId: input.package.marketInstallId,
          },
        },
        create: {
          agentId: input.agentId,
          marketInstallId: input.package.marketInstallId,
          releaseId: input.package.releaseId,
        },
        update: {
          releaseId: input.package.releaseId,
          syncStatus: "synced",
          targetReleaseId: null,
          syncRequestedById: null,
          syncError: null,
        },
      });
      return publishAgentRevisionInTransaction(tx, scope.id, input.agentId, {
        expectedRevisionId: input.expectedRevisionId,
        config: {
          ...current.config,
          packages: [
            ...current.config.packages.filter(
              (pin) => pin.marketInstallId !== input.package.marketInstallId,
            ),
            input.package,
          ],
        },
      });
    },
    { timeout: 120_000 },
  );
}
