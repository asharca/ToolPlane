import "server-only";
import type { getAgentPageData } from "@/lib/agents/queries";
import { type listPlugins, pluginReleaseLabel } from "@/lib/plugins/catalog";
import {
  computePluginCapabilities,
  changedPluginScopes,
} from "@/lib/plugins/capabilities";
import { missingPluginMcpTools } from "@/lib/agents/pi-package-mcp";
import {
  type PluginAgent,
  missingWorkspacePluginTools,
  pluginTarget,
  resolvePluginResources,
} from "./compatibility";
import { parsePiPackageReleaseManifest } from "@/lib/pi-packages/manifest";

type AgentPluginState = Pick<
  NonNullable<Awaited<ReturnType<typeof getAgentPageData>>>,
  | "runtimeKind"
  | "piPackages"
  | "servers"
  | "optionalBuiltinTools"
  | "disabledBuiltinTools"
>;

/** Shared settings/API projection; never changes installs or Agent drafts. */
export function buildAgentPluginOptions(
  plugins: Awaited<ReturnType<typeof listPlugins>>["items"],
  agent: AgentPluginState,
) {
  const target = pluginTarget(agent);
  return plugins.flatMap((plugin) => {
    const install = plugin.install;
    if (!install) return [];
    const enabled = agent.piPackages.find(
      (pkg) => pkg.marketInstallId === install.id,
    );
    const manifest = install.currentRelease
      ? parsePiPackageReleaseManifest(
          install.currentRelease.manifest,
          install.currentRelease.checksum,
        )
      : null;
    const snapshot = manifest?.package;
    const projection = snapshot
      ? resolvePluginResources(snapshot, {
          ...target,
          missingMcp: missingPluginMcpTools(
            snapshot.toolplane?.mcp,
            install.resourceMap,
            agent.servers,
          ),
        })
      : null;
    const compatible = Boolean(
      projection && projection.compatibility.status !== "unsupported",
    );
    const available =
      install.status === "ready" &&
      plugin.status === "published" &&
      compatible &&
      plugin.envStatus.complete;
    const to =
      enabled?.targetReleaseId &&
      enabled.targetReleaseId === install.currentReleaseId &&
      manifest
        ? computePluginCapabilities(manifest, target)
        : null;
    const from =
      to && enabled
        ? computePluginCapabilities(
            parsePiPackageReleaseManifest(
              enabled.release.manifest,
              enabled.release.checksum,
            ),
            target,
          )
        : null;
    const previousMcp = new Map(
      from?.mcp.map(({ key, tools }) => [key, new Set(tools)]),
    );
    return [
      {
        marketInstallId: install.id,
        listingId: plugin.id,
        name: plugin.name,
        summary: plugin.summary,
        compatibility: projection?.compatibility,
        skillCount: projection?.resources.skills.length ?? 0,
        extensionCount: projection?.resources.extensions.length ?? 0,
        mcpRequirementCount: snapshot?.toolplane?.mcp.length ?? 0,
        envStatus: plugin.envStatus,
        capabilities: snapshot
          ? {
              runtimeKind: snapshot.runtime.kind,
              hooks: snapshot.resources.hooks ?? [],
              extensions: projection?.resources.extensions ?? [],
              tools: snapshot.resources.tools ?? [],
              commands: snapshot.resources.commands ?? [],
            }
          : null,
        currentReleaseId: install.currentReleaseId,
        currentVersion: install.currentRelease
          ? pluginReleaseLabel(install.currentRelease)
          : null,
        currentAvailable:
          available && install.currentRelease?.reviewStatus === "approved",
        enabledReleaseId: enabled?.releaseId ?? null,
        enabledVersion: enabled ? pluginReleaseLabel(enabled.release) : null,
        syncStatus: enabled?.syncStatus ?? "synced",
        syncError: enabled?.syncError ?? null,
        targetVersion: enabled?.targetRelease
          ? pluginReleaseLabel(enabled.targetRelease)
          : null,
        targetReleaseId: enabled?.targetReleaseId ?? null,
        capabilityDiff:
          from && to
            ? {
                addedMcp: to.mcp.flatMap(({ key, tools }) => {
                  const previous = previousMcp.get(key);
                  const addedTools = tools.filter(
                    (tool) => !previous?.has(tool),
                  );
                  return !previous || addedTools.length
                    ? [
                        {
                          key,
                          tools: addedTools,
                          requirementAdded: !previous,
                        },
                      ]
                    : [];
                }),
                codeChanged: from.codeDigest !== to.codeDigest,
                scopes: changedPluginScopes(from, to),
                mcp: to.mcp,
              }
            : null,
      },
    ];
  });
}

/** Published, compatible plugins not yet installed in the workspace, with the MCP requirements an install must bind. */
export function buildAgentPluginCatalog(
  plugins: Awaited<ReturnType<typeof listPlugins>>["items"],
  agent: PluginAgent,
  deployments: readonly { tools: readonly string[] }[],
) {
  const target = pluginTarget(agent);
  return plugins.flatMap((plugin) => {
    const release = plugin.latestRelease;
    if (plugin.install || !release || plugin.status !== "published") return [];
    const snapshot = parsePiPackageReleaseManifest(
      release.manifest,
      release.checksum,
    ).package;
    const projection = resolvePluginResources(snapshot, {
      ...target,
      missingMcp: missingWorkspacePluginTools(snapshot, deployments),
    });
    return [
      {
        listingId: plugin.id,
        name: plugin.name,
        summary: plugin.summary,
        version: pluginReleaseLabel(release),
        compatibility: projection.compatibility,
        skillCount: projection.resources.skills.length,
        extensionCount: projection.resources.extensions.length,
        requirements: (snapshot.toolplane?.mcp ?? []).map(
          ({ key, name, tools }) => ({ key, name, tools }),
        ),
        envStatus: plugin.envStatus,
      },
    ];
  });
}
