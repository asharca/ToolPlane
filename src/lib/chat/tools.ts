import "server-only";
import {
  workspaceScopeWhere,
  type WorkspaceScope,
} from "@/lib/workspace/scope";
import { db } from "@/lib/db";
import type { AgentToolSet } from "@/lib/agents/agent-tool";
import {
  compileDeploymentGovernancePolicy,
  discoverAndBuildAdapterToolSet,
} from "@/lib/execution/shared-tool-adapter";
import type { CompiledGovernancePolicy } from "@/lib/governance/contract";
import { mcpDefinitionChecksum } from "@/lib/process/mcp-definition";
import {
  callPinnedRemoteMcpTool,
  listPinnedRemoteMcpTools,
  McpToolNotDispatchedError,
} from "@/lib/remote-mcp/pinned-connection";
import { liveStatus } from "@/lib/process/supervisor";
import { loadMcpToolPolicies } from "@/lib/workspace/mcp-tool-exposure";
import { logRequest } from "@/lib/observability/log";
import {
  allowedExternalDeploymentIds,
  endUserHeaders,
  type EndUserCredentials,
} from "@/lib/external-apps/mcp-identity";
import type { ChatAssistantRevisionConfig } from "./revision-types";
import { chatRunFailures } from "./run-failures";
import { ChatServiceError, requireChatRemoteDeployment } from "./shared";
// Revision authority is an upper bound. Live grants can only narrow it, and are
// checked again immediately before every remote invocation.
export async function buildChatToolSet(scope: {
  assistantId: string;
  workspace: WorkspaceScope;
  config: ChatAssistantRevisionConfig;
  signal?: AbortSignal;
  endUser?: { appId: string; credentials: EndUserCredentials };
}): Promise<AgentToolSet> {
  const authorized = await db.chatAssistant.findFirst({
    where: {
      id: scope.assistantId,
      workspaceId: scope.workspace.id,
      workspace: workspaceScopeWhere(scope.workspace),
    },
    select: { id: true },
  });
  if (!authorized) throw new ChatServiceError(404, "Chat assistant not found");
  const grants = await db.chatAssistantMcpGrant.findMany({
    where: {
      assistantId: scope.assistantId,
      assistant: { workspace: workspaceScopeWhere(scope.workspace) },
      deploymentId: {
        in: scope.config.mcpGrants.map((grant) => grant.deploymentId),
      },
    },
    include: {
      deployment: {
        include: {
          server: { select: { name: true } },
          sandbox: { select: { id: true } },
        },
      },
    },
  });
  for (const grant of grants) {
    if (
      grant.deployment.workspaceId !== scope.workspace.id ||
      grant.deployment.sandbox
    )
      throw new ChatServiceError(403, "Assistant MCP authority is invalid");
    requireChatRemoteDeployment(grant.deployment);
    const pinned = scope.config.mcpGrants.find(
      (candidate) => candidate.deploymentId === grant.deploymentId,
    );
    if (
      !pinned ||
      mcpDefinitionChecksum(grant.deployment) !== pinned.definitionChecksum
    )
      throw new ChatServiceError(
        409,
        "Pinned MCP connection definition changed",
      );
  }
  const activeGrants = scope.endUser
    ? await (async (endUser) => {
        const allowedIds = await allowedExternalDeploymentIds(
          endUser.appId,
          grants.map((grant) => grant.deployment),
          endUser.credentials,
        );
        return grants.filter((grant) => allowedIds.has(grant.deploymentId));
      })(scope.endUser)
    : grants;
  const governancePolicies = new Map<string, CompiledGovernancePolicy>();
  for (const grant of activeGrants) {
    const compiled = compileDeploymentGovernancePolicy(
      grant.deployment.governancePolicy,
    );
    if (compiled) governancePolicies.set(grant.deploymentId, compiled);
  }
  const tools = await discoverAndBuildAdapterToolSet(
    activeGrants.map((grant) => grant.deploymentId),
    scope.workspace.id,
    {
      liveStatus,
      // Pinned discovery prepares remote connections; stopped is not a missing tool grant.
      requireRunning: false,
      loadMcpToolPolicies,
      logRequest,
      governancePolicies,
      entryKind: scope.endUser ? "external_app" : "chat",
      getSecrets: () =>
        scope.endUser
          ? Object.values(scope.endUser.credentials).flatMap((headers) =>
              Object.values(headers),
            )
          : [],
      onToolExposureDenied: (_deploymentId, toolName) => {
        throw new McpToolNotDispatchedError(
          new ChatServiceError(
            403,
            `MCP tool ${toolName} is not exposed to AI.`,
          ),
        );
      },
      listMcpTools: async (deploymentId) => {
        const pinned = scope.config.mcpGrants.find(
          (grant) => grant.deploymentId === deploymentId,
        );
        if (!pinned)
          throw new ChatServiceError(
            403,
            "Assistant MCP deployment was not approved",
          );
        // Any granted connection that cannot start or list tools fails the turn
        // with a reason the user can act on.
        return listPinnedRemoteMcpTools(
          {
            workspaceId: scope.workspace.id,
            deploymentId,
            definitionChecksum: pinned.definitionChecksum,
          },
          { signal: scope.signal },
        ).catch((error: unknown) => {
          if (scope.signal?.aborted) throw error;
          throw new Error(chatRunFailures.text("CHAT_RUN_MCP_UNAVAILABLE"), {
            cause: error,
          });
        });
      },
      mcpRpc: async (deploymentId, method, params) => {
        const pinned = scope.config.mcpGrants.find(
          (grant) => grant.deploymentId === deploymentId,
        );
        const toolName = params?.name;
        if (!pinned || method !== "tools/call" || typeof toolName !== "string")
          throw new ChatServiceError(
            403,
            "Assistant MCP call was not approved",
          );
        const deployment = grants.find(
          (grant) => grant.deploymentId === deploymentId,
        )?.deployment;
        let upstreamHeaders: Readonly<Record<string, string>> | undefined;
        if (scope.endUser) {
          if (!deployment)
            throw new ChatServiceError(
              403,
              "Assistant MCP call was not approved",
            );
          try {
            upstreamHeaders = await endUserHeaders(
              scope.endUser.appId,
              deployment,
              scope.endUser.credentials,
            );
          } catch (error) {
            throw new McpToolNotDispatchedError(error);
          }
        }
        const result = await callPinnedRemoteMcpTool(
          {
            workspaceId: scope.workspace.id,
            deploymentId,
            definitionChecksum: pinned.definitionChecksum,
          },
          toolName,
          params?.arguments as Record<string, unknown>,
          pinned.allowedToolNames,
          {
            signal: scope.signal,
            ...(upstreamHeaders ? { upstreamHeaders } : {}),
          },
          async () => {
            const current = await db.chatAssistantMcpGrant.findFirst({
              where: {
                assistantId: scope.assistantId,
                deploymentId,
                assistant: {
                  workspaceId: scope.workspace.id,
                  workspace: workspaceScopeWhere(scope.workspace),
                },
              },
              include: {
                deployment: {
                  include: {
                    server: { select: { name: true } },
                    sandbox: { select: { id: true } },
                  },
                },
              },
            });
            if (
              !current?.allowedToolNames.includes(toolName) ||
              current.deployment.workspaceId !== scope.workspace.id ||
              current.deployment.sandbox
            )
              throw new ChatServiceError(
                403,
                "Assistant MCP grant was revoked",
              );
            requireChatRemoteDeployment(current.deployment);
            if (
              mcpDefinitionChecksum(current.deployment) !==
              pinned.definitionChecksum
            )
              throw new ChatServiceError(
                409,
                "Pinned MCP connection definition changed",
              );
          },
        );
        if (!result)
          throw new Error(
            "Remote MCP tool returned no result; its effect outcome is unknown",
          );
        return result;
      },
    },
  );
  const approved: AgentToolSet = {};
  for (const [name, tool] of Object.entries(tools)) {
    const origin = tool.toolplaneOrigin;
    if (!origin) continue;
    const pinned = scope.config.mcpGrants.find(
      (grant) => grant.deploymentId === origin.deploymentId,
    );
    const live = grants.find(
      (grant) => grant.deploymentId === origin.deploymentId,
    );
    if (
      !pinned?.allowedToolNames.includes(origin.originalToolName) ||
      !live?.allowedToolNames.includes(origin.originalToolName)
    )
      continue;
    if (mcpDefinitionChecksum(live.deployment) !== pinned.definitionChecksum)
      throw new ChatServiceError(
        409,
        "Pinned MCP connection definition changed",
      );
    approved[name] = tool;
  }
  return approved;
}
