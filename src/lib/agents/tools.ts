import "server-only";
import type { AgentToolSet } from "./agent-tool";
import { liveStatus } from "@/lib/process/supervisor";
import { listMcpTools, mcpRpc, type McpTool } from "@/lib/process/mcp-client";
import { logRequest } from "@/lib/observability/log";
import {
  loadMcpToolPolicies,
  type McpToolPolicy,
} from "@/lib/workspace/mcp-tool-exposure";
import {
  adapterToolKey,
  discoverAndBuildAdapterToolSet,
} from "@/lib/execution/shared-tool-adapter";

export function toolKey(deploymentId: string, toolName: string): string {
  return adapterToolKey(deploymentId, toolName);
}

type LogEntry = Parameters<typeof logRequest>[0];

export type ToolDeps = {
  liveStatus: (id: string) => string | null;
  /** False only when the injected discovery prepares its own authorized connection. */
  requireRunning?: boolean;
  onToolExposureDenied?: (deploymentId: string, toolName: string) => never;
  listMcpTools: (id: string) => Promise<McpTool[]>;
  mcpRpc: (
    id: string,
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<Record<string, unknown> | null>;
  logRequest: (entry: LogEntry) => Promise<void>;
  loadMcpToolPolicies: (
    deploymentIds: readonly string[],
    workspaceId: string,
  ) => Promise<Map<string, McpToolPolicy>>;
};

const defaultDeps: ToolDeps = {
  liveStatus,
  listMcpTools,
  mcpRpc,
  logRequest,
  loadMcpToolPolicies,
};

export async function buildToolSet(
  deploymentIds: string[],
  workspaceId: string,
  deps: ToolDeps = defaultDeps,
): Promise<AgentToolSet> {
  return discoverAndBuildAdapterToolSet(deploymentIds, workspaceId, {
    ...deps,
    entryKind: "work",
  });
}
