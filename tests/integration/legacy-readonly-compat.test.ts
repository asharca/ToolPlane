// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import {
  emptyOmpConfig,
  OmpConfigSnapshotSchema,
  parseHistoricalOmpConfig,
} from "@/lib/agents/omp-config";
import {
  readOmpInstructions,
  saveOmpInstructionsDraft,
} from "@/lib/agents/omp-config-server";
import { cleanupAgentEndpointRuntimesForSource } from "@/lib/agents/public-api/maintenance";
import { drainRetiredPiHarnessTask } from "@/lib/agents/pi-harness";
import {
  compileDeploymentGovernancePolicy,
  evaluateAdapterToolGovernance,
} from "@/lib/execution/shared-tool-adapter";
import { buildToolSet } from "@/lib/agents/tools";
import { buildChatToolSet } from "@/lib/chat/tools";
import { resolveWorkspaceScope } from "@/lib/workspace/scope";

let userId = "";
let workspaceId = "";
let workspaceSlug = "";
let ompAgentId = "";
let piAgentId = "";
let endpointId = "";
let chatAssistantId = "";
let deploymentId = "";
let serverId = "";

beforeAll(async () => {
  const suffix = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const user = await db.user.create({
    data: { email: `legacy-compat-${suffix}@test.dev`, passwordHash: "x" },
  });
  userId = user.id;

  const workspace = await db.workspace.create({
    data: {
      slug: `legacy-compat-${suffix}`,
      name: "Legacy Compat",
      ownerId: user.id,
      members: { create: { userId: user.id, role: "owner" } },
    },
  });
  workspaceId = workspace.id;
  workspaceSlug = workspace.slug;

  const ompAgent = await db.agent.create({
    data: {
      workspaceId,
      name: "Historical OMP Agent",
      slug: `omp-hist-${suffix}`,
      runtimeKind: "omp",
      systemPrompt: "Legacy system prompt",
      ompConfig: {
        ...emptyOmpConfig(),
        files: [{ path: "RULES.md", content: "Always verify." }],
      },
    },
  });
  ompAgentId = ompAgent.id;

  const piAgent = await db.agent.create({
    data: {
      workspaceId,
      name: "Source Pi Agent",
      slug: `pi-src-${suffix}`,
      runtimeKind: "pi-sdk",
    },
  });
  piAgentId = piAgent.id;

  const endpoint = await db.agentEndpoint.create({
    data: {
      publicId: `agep_${randomUUID().replaceAll("-", "")}`,
      workspaceId,
      sourceAgentId: piAgent.id,
      createdById: user.id,
      name: "Legacy Endpoint",
      status: "active",
      allowedOrigins: ["https://example.com"],
    },
  });
  endpointId = endpoint.id;

  const server = await db.server.create({
    data: { slug: `compat-srv-${suffix}`, name: "Compat Remote" },
  });
  serverId = server.id;

  const deployment = await db.deployment.create({
    data: {
      workspaceId,
      serverId,
      name: "Compat Remote MCP",
      source: "remote",
      status: "running",
      installCfg: { url: "https://mcp.example.com/rpc" },
      mcpToolExposure: "allowlist",
      mcpAllowedTools: ["read_item"],
    },
  });
  deploymentId = deployment.id;

  const assistant = await db.chatAssistant.create({
    data: {
      workspaceId,
      name: "Compat ChatAssistant",
    },
  });
  chatAssistantId = assistant.id;
});

afterAll(async () => {
  await db.workspace.delete({ where: { id: workspaceId } });
  await db.server.delete({ where: { id: serverId } });
  await db.user.delete({ where: { id: userId } });
  await db.$disconnect();
});

describe("legacy read-only compatibility & ChatAssistant/Agent convergence", () => {
  it("keeps omp-config strictly read-only for historical records and rejects draft writes with 410", async () => {
    const parsed = parseHistoricalOmpConfig({
      ...emptyOmpConfig(),
      files: [{ path: "RULES.md", content: "Legacy rule" }],
    });
    expect(parsed?.files).toHaveLength(1);
    expect(OmpConfigSnapshotSchema.safeParse(emptyOmpConfig()).success).toBe(
      true,
    );

    const scope = await resolveWorkspaceScope({ slug: workspaceSlug }, userId);
    if (!scope) throw new Error("Expected workspace scope");

    const instructions = await readOmpInstructions(scope, ompAgentId);
    expect(instructions.systemPrompt).toBe("Legacy system prompt");
    expect(instructions.files).toEqual([
      { path: "RULES.md", content: "Always verify.", mode: "append" },
    ]);

    await expect(
      saveOmpInstructionsDraft(scope, {
        agentId: ompAgentId,
        files: [],
      }),
    ).rejects.toMatchObject({
      code: "AGENT_EXECUTION_RETIRED",
      status: 410,
    });
  });

  it("preserves read-only AgentEndpoint records, maintenance cleanup, and drainRetiredPiHarnessTask", async () => {
    const found = await db.agentEndpoint.findUnique({
      where: { id: endpointId },
    });
    expect(found).not.toBeNull();
    expect(typeof drainRetiredPiHarnessTask).toBe("function");

    const cleaned = await cleanupAgentEndpointRuntimesForSource(
      workspaceId,
      piAgentId,
    );
    expect(cleaned).toBe(true);
    const afterDisable = await db.agentEndpoint.findUnique({
      where: { id: endpointId },
    });
    expect(afterDisable?.status).toBe("disabled");
  });

  it("converges Agent and ChatAssistant MCP exposure & governance via shared-tool-adapter", async () => {
    const policy = compileDeploymentGovernancePolicy({
      defaultAction: "allow",
      rules: [
        {
          id: "block-secret",
          name: "Block secret arg",
          target: "tool_call",
          toolName: "read_item",
          argPath: "path",
          pattern: "\\.env",
          action: "block",
          message: "Access to .env blocked",
          priority: 10,
        },
      ],
    });
    const blocked = evaluateAdapterToolGovernance(policy, {
      toolName: "read_item",
      deploymentId,
      argumentsObj: { path: "/app/.env" },
    });
    expect(blocked.action).toBe("block");

    const allowed = evaluateAdapterToolGovernance(policy, {
      toolName: "read_item",
      deploymentId,
      argumentsObj: { path: "/app/README.md" },
    });
    expect(allowed.action).toBe("allow");

    // Agent buildToolSet clips to allowlisted tools using shared-tool-adapter
    const agentTools = await buildToolSet([deploymentId], workspaceId, {
      liveStatus: () => "running",
      loadMcpToolPolicies: async () =>
        new Map([
          [deploymentId, { mode: "allowlist", allowedTools: ["read_item"] }],
        ]),
      listMcpTools: async () => [
        { name: "read_item", description: "Read" },
        { name: "delete_item", description: "Delete" },
      ],
      mcpRpc: async () => ({ content: [{ type: "text", text: "ok" }] }),
      logRequest: async () => {},
    });
    expect(Object.keys(agentTools)).toHaveLength(1);
    expect(Object.values(agentTools)[0].toolplaneOrigin?.originalToolName).toBe(
      "read_item",
    );

    // ChatAssistant buildChatToolSet remains functional with empty grants
    const scope = await resolveWorkspaceScope({ slug: workspaceSlug }, userId);
    if (!scope) throw new Error("Expected workspace scope");
    const chatTools = await buildChatToolSet({
      assistantId: chatAssistantId,
      workspace: scope,
      config: {
        schemaVersion: 1,
        systemPrompt: "Hi",
        modelProviderId: null,
        model: null,
        modelParameters: null,
        maxSteps: 10,
        mcpGrants: [],
      },
    });
    expect(chatTools).toEqual({});
  });
});
