import "server-only";
import { createHash } from "node:crypto";
import {
  agentTool,
  jsonSchema,
  type AgentToolSet,
} from "@/lib/agents/agent-tool";
import type {
  CompiledGovernancePolicy,
  GovernanceEntryKind,
  GovernanceEvaluationResult,
} from "@/lib/governance/compile";
import {
  evaluateToolGovernance,
  safeCompileGovernancePolicy,
} from "@/lib/governance/evaluate";
import { withLogContext } from "@/lib/observability/context";
import { logRequest } from "@/lib/observability/log";
import type { McpTool } from "@/lib/process/mcp-client";
import { liveStatus } from "@/lib/process/supervisor";
import {
  filterMcpToolsForAi,
  isMcpToolExposedToAi,
  loadMcpToolPolicies,
  type McpToolPolicy,
} from "@/lib/workspace/mcp-tool-exposure";

function shortHash(input: string, length: number): string {
  return createHash("sha256").update(input).digest("hex").slice(0, length);
}

export function adapterToolKey(deploymentId: string, toolName: string): string {
  const dep = shortHash(deploymentId, 12);
  const name =
    toolName
      .replace(/[^A-Za-z0-9_-]/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48) || "tool";
  const toolHash = shortHash(`${deploymentId}:${toolName}`, 8);
  return `d_${dep}__${name}_${toolHash}`;
}

export type AdapterLogEntry = Parameters<typeof logRequest>[0];

export type SharedToolAdapterDeps = {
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
  logRequest: (entry: AdapterLogEntry) => Promise<void>;
  loadMcpToolPolicies: (
    deploymentIds: readonly string[],
    workspaceId: string,
  ) => Promise<Map<string, McpToolPolicy>>;
  /** Optional governance policies keyed by deploymentId (or global fallback "*"). */
  governancePolicies?: ReadonlyMap<string, CompiledGovernancePolicy>;
  entryKind?: GovernanceEntryKind;
  /** Extra ephemeral secret values to redact from any recorded LogEvent. */
  getSecrets?: (deploymentId: string) => readonly string[];
};

export const defaultSharedToolAdapterDeps: SharedToolAdapterDeps = {
  liveStatus,
  listMcpTools: async (id) => {
    const { listMcpTools } = await import("@/lib/process/mcp-client");
    return listMcpTools(id);
  },
  mcpRpc: async (id, method, params) => {
    const { mcpRpc } = await import("@/lib/process/mcp-client");
    return mcpRpc(id, method, params);
  },
  logRequest,
  loadMcpToolPolicies,
};

/**
 * Evaluates compiled tool-call governance rules (`allow | remind | ask | block`)
 * by delegating directly to the shared `evaluateToolGovernance` engine.
 */
export function evaluateAdapterToolGovernance(
  policy: CompiledGovernancePolicy | undefined,
  input: {
    toolName: string;
    originalToolName?: string;
    deploymentId: string;
    argumentsObj?: Record<string, unknown> | null;
    entryKind?: GovernanceEntryKind;
  },
): GovernanceEvaluationResult {
  if (!policy) {
    return { action: "allow", matchedRules: [] };
  }
  return evaluateToolGovernance(policy, {
    target: "tool_call",
    toolName: input.toolName,
    originalToolName: input.originalToolName ?? input.toolName,
    deploymentId: input.deploymentId,
    argumentsObj: input.argumentsObj,
    entryKind: input.entryKind,
  });
}

export function compileDeploymentGovernancePolicy(
  rawPolicy: unknown,
): CompiledGovernancePolicy | undefined {
  if (rawPolicy === undefined || rawPolicy === null) return undefined;
  return safeCompileGovernancePolicy({
    governancePolicy: rawPolicy,
  });
}

async function recordAdapterLog(
  deps: SharedToolAdapterDeps,
  entry: AdapterLogEntry,
  secrets: readonly string[],
): Promise<void> {
  if (secrets.length > 0) {
    await withLogContext({ secrets }, () => deps.logRequest(entry)).catch(
      () => {},
    );
    return;
  }
  await deps.logRequest(entry).catch(() => {});
}

export async function executeAdapterMcpToolCall(input: {
  workspaceId: string;
  deploymentId: string;
  toolName: string;
  args: Record<string, unknown>;
  deps: SharedToolAdapterDeps;
}): Promise<Record<string, unknown>> {
  const { workspaceId, deploymentId, toolName, args, deps } = input;
  const start = Date.now();
  const secrets = deps.getSecrets ? deps.getSecrets(deploymentId) : [];

  const currentPolicy = (
    await deps.loadMcpToolPolicies([deploymentId], workspaceId)
  ).get(deploymentId);

  if (!isMcpToolExposedToAi(currentPolicy, toolName)) {
    const denied = {
      error: `MCP tool ${toolName} is not exposed to AI.`,
    };
    await recordAdapterLog(
      deps,
      {
        workspaceId,
        deploymentId,
        method: "POST",
        path: `/mcp/${deploymentId}/rpc#tools/call:${toolName}`,
        statusCode: 403,
        outcome: "denied",
        durationMs: Date.now() - start,
        payloadPolicy: "agent-content",
        payload: () => ({
          request: { name: toolName, arguments: args },
          response: denied,
        }),
      },
      secrets,
    );
    deps.onToolExposureDenied?.(deploymentId, toolName);
    return denied;
  }

  const govPolicy =
    deps.governancePolicies?.get(deploymentId) ??
    deps.governancePolicies?.get("*");
  const gov = evaluateAdapterToolGovernance(govPolicy, {
    toolName,
    originalToolName: toolName,
    deploymentId,
    argumentsObj: args,
    entryKind: deps.entryKind,
  });
  if (gov.action === "block" || gov.action === "ask") {
    const blocked = {
      error:
        gov.reason ??
        `MCP tool ${toolName} was ${gov.action === "ask" ? "blocked pending approval" : "blocked by governance policy"}.`,
      code:
        gov.action === "ask"
          ? "TOOL_APPROVAL_REQUIRED"
          : "TOOL_GOVERNANCE_BLOCKED",
    };
    await recordAdapterLog(
      deps,
      {
        workspaceId,
        deploymentId,
        method: "POST",
        path: `/mcp/${deploymentId}/rpc#tools/call:${toolName}`,
        statusCode: 403,
        outcome: "denied",
        durationMs: Date.now() - start,
        payloadPolicy: "agent-content",
        payload: () => ({
          request: { name: toolName, arguments: args },
          response: blocked,
        }),
      },
      secrets,
    );
    return blocked;
  }

  const result = await deps.mcpRpc(deploymentId, "tools/call", {
    name: toolName,
    arguments: args,
  });

  await recordAdapterLog(
    deps,
    {
      workspaceId,
      deploymentId,
      method: "POST",
      path: `/mcp/${deploymentId}/rpc#tools/call:${toolName}`,
      statusCode: result ? 200 : 502,
      outcome:
        !result || result.isError === true || result.error
          ? "error"
          : "success",
      durationMs: Date.now() - start,
      payloadPolicy: "agent-content",
      payload: () => ({
        request: { name: toolName, arguments: args },
        response: result ?? { error: "unreachable" },
      }),
    },
    secrets,
  );

  return (
    result ?? {
      error: `MCP deployment ${deploymentId} is not reachable.`,
    }
  );
}

/**
 * Shared MCP tool discovery + policy clipping + execution adapter used by both
 * `Agent` (`src/lib/agents/tools.ts`) and `ChatAssistant` (`src/lib/chat/tools.ts`).
 */
export async function discoverAndBuildAdapterToolSet(
  deploymentIds: string[],
  workspaceId: string,
  deps: SharedToolAdapterDeps = defaultSharedToolAdapterDeps,
): Promise<AgentToolSet> {
  const set: AgentToolSet = {};
  const policies = await deps.loadMcpToolPolicies(deploymentIds, workspaceId);

  const discoveries = await Promise.allSettled(
    deploymentIds.map(async (deploymentId) => {
      const policy = policies.get(deploymentId);
      if (!policy) return;
      if (
        deps.requireRunning !== false &&
        deps.liveStatus(deploymentId) !== "running"
      )
        return;
      return {
        deploymentId,
        tools: filterMcpToolsForAi(
          await deps.listMcpTools(deploymentId),
          policy,
        ),
      };
    }),
  );

  for (const discovery of discoveries) {
    if (discovery.status === "rejected") throw discovery.reason;
    if (!discovery.value) continue;
    const { deploymentId, tools } = discovery.value;
    for (const t of tools) {
      const key = adapterToolKey(deploymentId, t.name);
      set[key] = agentTool({
        name: key,
        description: t.description ?? t.name,
        parameters: jsonSchema(
          (t.inputSchema ?? { type: "object", properties: {} }) as Record<
            string,
            unknown
          >,
        ),
        toolplaneOrigin: { deploymentId, originalToolName: t.name },
        execute: async (args: Record<string, unknown>) =>
          executeAdapterMcpToolCall({
            workspaceId,
            deploymentId,
            toolName: t.name,
            args,
            deps,
          }),
      });
    }
  }
  return set;
}
