// @vitest-environment node
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { db } from "@/lib/db";

vi.mock("@/lib/a2a/local-runtime", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/a2a/local-runtime")>();
  return {
    ...actual,
    assertLocalRuntimeToken: async (
      token: Parameters<typeof actual.assertLocalRuntimeToken>[0],
    ) => {
      const row = await db.a2ATask.findUnique({
        where: { id: token.a2aTaskId ?? "" },
      });
      if (!row || row.leaseToken !== token.a2aLeaseToken) {
        throw new Error("Task authority expired");
      }
      return {
        row,
        grant: row.grant as unknown as Awaited<
          ReturnType<typeof actual.assertLocalRuntimeToken>
        >["grant"],
        target: {} as Awaited<
          ReturnType<typeof actual.assertLocalRuntimeToken>
        >["target"],
      };
    },
  };
});
import { POST as discoverPost } from "@/app/api/v1/agent-runtime/tasks/[taskId]/tools/discover/route";
import { createAgent } from "@/lib/agents/mutations";
import {
  captureAgentRevisionConfig,
  publishAgentRevision,
  resolvePinnedAgent,
} from "@/lib/agents/revisions";
import { createAgentRuntimeToken } from "@/lib/agents/runtime-access";
import { piMcpExtensionSource } from "@/lib/agents/sandbox-runtime/mcp-extension";
import type { Prisma } from "@prisma/client";
import { PI_SDK_VERSION, PI_SDK_VERSIONS } from "@/lib/agents/pi-version";
import { hashPassword } from "@/lib/auth/password";
import { createScopedApiToken } from "@/lib/auth/tokens";
import {
  getAuthorizedToolSchemas,
  indexSessionToolCatalog,
  searchAuthorizedTools,
  type AuthorizedToolDiscoveryScope,
} from "@/lib/process/mcp-tool-discovery";
import type { McpToolDefinition } from "@/lib/process/mcp-tool-catalog";

function sendOpenAiCompletion(
  response: ServerResponse,
  delta: Record<string, unknown>,
  finishReason: string,
) {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
  });
  response.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-${randomUUID()}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "controlled",
      choices: [{ index: 0, delta, finish_reason: null }],
    })}\n\n`,
  );
  response.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-${randomUUID()}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "controlled",
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
    })}\n\n`,
  );
  response.write("data: [DONE]\n\n");
  response.end();
}

const TEST_ENVIRONMENT = {
  kind: "docker" as const,
  image: `toolplane-test@sha256:${"0".repeat(64)}`,
  network: "isolated" as const,
  piVersion: PI_SDK_VERSION,
  initialSnapshot: null,
  resourceLimits: { memoryBytes: 536870912, cpus: 1, pidsLimit: 128 },
  credentialReferences: [],
};

const createdWorkspaces: string[] = [];
const createdUsers: string[] = [];
const cleanups: Array<() => Promise<void>> = [];
const children = new Set<ChildProcess>();

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode === null) {
      const closed = once(child, "close");
      child.kill("SIGKILL");
      await closed.catch(() => undefined);
    }
  }
  children.clear();
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

describe("deferred tool discovery (M2)", () => {
  let userId = "";
  let workspaceId = "";
  let deploymentId = "";
  let ungrantedDeploymentId = "";
  let agentId = "";
  let agentRevisionId = "";

  const authorizedTools: McpToolDefinition[] = [
    {
      name: "invoice_create",
      description: "Create a billing invoice for a customer account",
      inputSchema: {
        type: "object",
        properties: {
          customerId: { type: "string" },
          amount: { type: "number" },
        },
        required: ["customerId", "amount"],
      },
    },
    {
      name: "invoice_search",
      description: "Search existing billing invoices by status or date",
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: "object",
        properties: { status: { type: "string" } },
      },
    },
    {
      name: "ticket_list",
      description: "List customer support helpdesk tickets",
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: "object",
        properties: { queue: { type: "string" } },
      },
    },
    {
      name: "hidden_secret_tool",
      description: "Privileged internal billing reset tool",
      inputSchema: { type: "object", properties: {} },
    },
  ];

  const ungrantedTools: McpToolDefinition[] = [
    {
      name: "ungranted_deploy_tool",
      description: "Should never be searchable across ungranted deployments",
      inputSchema: { type: "object", properties: {} },
    },
  ];

  beforeAll(async () => {
    const suffix = randomUUID().slice(0, 8);
    const passwordHash = await hashPassword("Password123!");
    const user = await db.user.create({
      data: {
        email: `discover-${suffix}@example.com`,
        name: "Discovery Tester",
        passwordHash,
      },
    });
    userId = user.id;
    createdUsers.push(userId);

    const ws = await db.workspace.create({
      data: {
        name: `Discovery WS ${suffix}`,
        slug: `discover-ws-${suffix}`,
        ownerId: userId,
      },
    });
    workspaceId = ws.id;
    createdWorkspaces.push(workspaceId);
    await db.membership.create({
      data: { workspaceId, userId, role: "owner" },
    });

    const dep1 = await db.deployment.create({
      data: {
        workspaceId,
        name: "Billing & Helpdesk MCP",
        source: "remote",
        sourceRef: "https://mcp.example.com/billing",
        status: "running",
        installCfg: {
          toolCatalog: authorizedTools,
        } as unknown as Prisma.InputJsonValue,
      },
    });
    const dep2 = await db.deployment.create({
      data: {
        workspaceId,
        name: "Ungranted Admin MCP",
        source: "remote",
        sourceRef: "https://mcp.example.com/admin",
        status: "running",
        installCfg: {
          toolCatalog: ungrantedTools,
        } as unknown as Prisma.InputJsonValue,
      },
    });
    deploymentId = dep1.id;
    ungrantedDeploymentId = dep2.id;

    const createdAgent = await createAgent(
      workspaceId,
      `Deferred Agent ${suffix}`,
    );
    const agent = await db.agent.update({
      where: { id: createdAgent.id },
      data: { toolDiscoveryMode: "deferred" },
    });
    agentId = agent.id;

    await db.agentServer.create({
      data: {
        agentId,
        deploymentId,
        allowedToolNames: ["invoice_create", "invoice_search", "ticket_list"],
      },
    });

    const published = await publishAgentRevision(workspaceId, agentId, {
      expectedRevisionId: null,
      environment: TEST_ENVIRONMENT,
    });
    agentRevisionId = published.id;
  });

  afterAll(async () => {
    await db.workspace.deleteMany({ where: { id: { in: createdWorkspaces } } });
    await db.user.deleteMany({ where: { id: { in: createdUsers } } });
  });

  it("keeps AgentRevisionConfig checksum unchanged for 'eager' and distinct for 'deferred'", async () => {
    const eagerSuffix = randomUUID().slice(0, 6);
    const eagerAgent = await createAgent(
      workspaceId,
      `Eager Checksum Agent ${eagerSuffix}`,
    );
    const eagerConfig = await captureAgentRevisionConfig(
      db,
      eagerAgent.id,
      TEST_ENVIRONMENT,
    );
    expect("toolDiscoveryMode" in eagerConfig).toBe(false);

    await db.agent.update({
      where: { id: eagerAgent.id },
      data: { toolDiscoveryMode: "deferred" },
    });
    const deferredConfig = await captureAgentRevisionConfig(
      db,
      eagerAgent.id,
      TEST_ENVIRONMENT,
    );
    expect("toolDiscoveryMode" in deferredConfig).toBe(true);
    expect(
      (deferredConfig as { toolDiscoveryMode?: string }).toolDiscoveryMode,
    ).toBe("deferred");
    expect(JSON.stringify(deferredConfig)).not.toBe(
      JSON.stringify(eagerConfig),
    );

    const pinned = await resolvePinnedAgent(
      {
        id: agentId,
        workspaceId,
        runtimeKind: "pi-sdk",
      },
      agentRevisionId,
    );
    expect(pinned.toolDiscoveryMode).toBe("deferred");
  });

  it("indexes catalogs, ranks via BM25 fallback and pgvector cosine, and strictly clips ungranted tools", async () => {
    const catKey1 = `test-cat-${deploymentId}`;
    const catKey2 = `test-cat-${ungrantedDeploymentId}`;
    await indexSessionToolCatalog(catKey1, deploymentId, authorizedTools);
    await indexSessionToolCatalog(
      catKey2,
      ungrantedDeploymentId,
      ungrantedTools,
    );

    const embeddedCount = await db.mcpToolEmbedding.count({
      where: { catalogKey: catKey1 },
    });
    expect(embeddedCount).toBe(authorizedTools.length);

    const scope: AuthorizedToolDiscoveryScope = {
      workspaceId,
      agentId,
      agentRevisionId,
      deploymentIds: [deploymentId],
      allowedByDeployment: new Map([
        [
          deploymentId,
          new Set(["invoice_create", "invoice_search", "ticket_list"]),
        ],
      ]),
    };

    // Lexical BM25 fallback (no workspace embedding provider yet).
    const bm25 = await searchAuthorizedTools(scope, "create billing invoice");
    expect(bm25[0]?.wireName).toBe("invoice_create");
    expect(bm25.some((t) => t.wireName === "hidden_secret_tool")).toBe(false);
    expect(bm25.some((t) => t.wireName === "ungranted_deploy_tool")).toBe(
      false,
    );

    // Strict schema clipping.
    const enabledCheck = await getAuthorizedToolSchemas(scope, [
      "invoice_create",
      "hidden_secret_tool",
      "ungranted_deploy_tool",
    ]);
    expect(enabledCheck.enabled.map((t) => t.wireName)).toEqual([
      "invoice_create",
    ]);
    expect(enabledCheck.rejected).toEqual([
      "hidden_secret_tool",
      "ungranted_deploy_tool",
    ]);

    // Now test pgvector cosine (<=>) semantic ranking using a local embedding server.
    const embedServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          input?: string | string[];
        };
        const text = Array.isArray(body.input)
          ? String(body.input[0] ?? "")
          : String(body.input ?? "");
        const lower = text.toLowerCase();
        // Assign orthogonal unit vectors so semantic query without keyword overlap matches ticket_list!
        let vec = [0.1, 0.1, 0.1, 0.9];
        if (lower.includes("invoice_create")) vec = [0.99, 0.05, 0, 0];
        else if (lower.includes("invoice_search")) vec = [0.7, 0.7, 0, 0];
        else if (
          lower.includes("ticket_list") ||
          lower.includes("escalated queue")
        ) {
          vec = [0, 0.99, 0.05, 0];
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [{ object: "embedding", index: 0, embedding: vec }],
            model: "mock-embed-4d",
          }),
        );
      });
    });
    await new Promise<void>((r) => embedServer.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => embedServer.close(() => r())));
    const embedPort = (embedServer.address() as AddressInfo).port;

    const embedProvider = await db.modelProvider.create({
      data: {
        workspaceId,
        name: "Mock Embedder",
        format: "openai",
        baseUrl: `http://127.0.0.1:${embedPort}/v1`,
        apiKey: "mock-embed-key",
        models: ["mock-embed-4d"],
      },
    });
    cleanups.push(async () => {
      await db.modelProvider
        .delete({ where: { id: embedProvider.id } })
        .catch(() => undefined);
    });

    // Force fresh embedding upsert by clearing existing rows for catKey1.
    await db.mcpToolEmbedding.deleteMany({ where: { catalogKey: catKey1 } });
    await indexSessionToolCatalog(catKey1, deploymentId, authorizedTools);

    // Query has zero literal token overlap with "ticket_list", yet pgvector <=> ranks ticket_list #1.
    const semanticResults = await searchAuthorizedTools(
      scope,
      "escalated queue",
    );
    expect(semanticResults[0]?.wireName).toBe("ticket_list");
    expect(
      semanticResults.some((t) => t.wireName === "hidden_secret_tool"),
    ).toBe(false);
  });

  it("enforces runtime token auth, origin rejection, and scopedToken intersection on /tools/discover", async () => {
    const conv = await db.conversation.create({
      data: {
        agentId,
        agentRevisionId,
        legacyRevisionUnresolved: false,
        title: "Discover route test",
      },
    });
    const a2aContext = await db.a2AContext.create({
      data: {
        workspaceId,
        agentId,
        agentRevisionId,
        legacyRevisionUnresolved: false,
        targetKind: "local",
        targetBinding: "agent",
        ownerKey: `user:${userId}`,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const scopedReadonly = await createScopedApiToken({
      userId,
      workspaceId,
      name: "discover-readonly",
      agentIds: [agentId],
      deploymentIds: [deploymentId],
      toolMode: "readonly",
    });

    const taskId = `task_${randomUUID().replaceAll("-", "")}`;
    const runtimeSecret = `sec_${randomUUID().replaceAll("-", "")}`;
    await db.a2ATask.create({
      data: {
        id: taskId,
        contextId: a2aContext.id,
        state: 2,
        phase: "running",
        executionBackend: "pi-sdk",
        leaseToken: runtimeSecret,
        deadlineAt: new Date(Date.now() + 60_000),
        snapshot: {},
        request: {},
        grant: {
          agentId,
          agentRevisionId,
          workspaceId,
          conversationId: conv.id,
          deploymentIds: [deploymentId],
          entryPolicy: { scopedTokenId: scopedReadonly.record.id },
        },
      },
    });

    const runtimeToken = await createAgentRuntimeToken({
      workspaceId,
      agentId,
      agentRevisionId,
      conversationId: conv.id,
      a2aTaskId: taskId,
      a2aLeaseToken: runtimeSecret,
      deploymentIds: [deploymentId],
      sandboxId: "sbx_dummy",
      providerId: "mock-provider",
      exp: Math.floor(Date.now() / 1000) + 120,
    });

    // Unauthenticated -> 401
    const unauth = await discoverPost(
      new Request(
        `http://localhost/api/v1/agent-runtime/tasks/${taskId}/tools/discover`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "search", query: "invoice" }),
        },
      ),
      { params: Promise.resolve({ taskId }) },
    );
    expect(unauth.status).toBe(401);

    // Origin header -> 403
    const crossOrigin = await discoverPost(
      new Request(
        `http://localhost/api/v1/agent-runtime/tasks/${taskId}/tools/discover`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${runtimeToken}`,
            origin: "https://evil.example",
            "content-type": "application/json",
          },
          body: JSON.stringify({ action: "search", query: "invoice" }),
        },
      ),
      { params: Promise.resolve({ taskId }) },
    );
    expect(crossOrigin.status).toBe(403);

    // Valid search under readonly scopedToken -> excludes mutation tool invoice_create!
    const searchRes = await discoverPost(
      new Request(
        `http://localhost/api/v1/agent-runtime/tasks/${taskId}/tools/discover`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${runtimeToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ action: "search", query: "invoice" }),
        },
      ),
      { params: Promise.resolve({ taskId }) },
    );
    if (searchRes.status !== 200) {
      throw new Error(
        `discover search returned ${searchRes.status}: ${await searchRes.text()}`,
      );
    }
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as {
      tools: Array<{ wireName: string }>;
    };
    expect(searchJson.tools.map((t) => t.wireName)).toEqual(["invoice_search"]);

    // Enable rejects readonly-disallowed invoice_create & ungranted tools while enabling invoice_search.
    const enableRes = await discoverPost(
      new Request(
        `http://localhost/api/v1/agent-runtime/tasks/${taskId}/tools/discover`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${runtimeToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            action: "enable",
            names: ["invoice_search", "invoice_create", "hidden_secret_tool"],
          }),
        },
      ),
      { params: Promise.resolve({ taskId }) },
    );
    expect(enableRes.status).toBe(200);
    const enableJson = (await enableRes.json()) as {
      enabled: Array<{ wireName: string }>;
      rejected: string[];
    };
    expect(enableJson.enabled.map((t) => t.wireName)).toEqual([
      "invoice_search",
    ]);
    expect(enableJson.rejected).toEqual([
      "invoice_create",
      "hidden_secret_tool",
    ]);
  });

  it("registers >256 deferred tools in Pi SDK 1.5.2, discovers & activates mid-turn, and preserves toolSignature across turns", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-deferred-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const workspace = join(root, "workspace");
    const agentDir = join(root, "private");
    const sessionsDir = join(root, "sessions");
    const home = join(root, "home");
    await Promise.all(
      [workspace, agentDir, sessionsDir, home].map((dir) =>
        mkdir(dir, { recursive: true }),
      ),
    );

    const mcpCatalog: McpToolDefinition[] = [];
    for (let i = 0; i < 268; i += 1) {
      mcpCatalog.push({
        name: `bulk_tool_${i}`,
        description: `Bulk filler operation number ${i}`,
        inputSchema: {
          type: "object",
          properties: { idx: { type: "number" } },
        },
      });
    }
    mcpCatalog.push(
      {
        name: "weather_forecast",
        description: "Get weather forecast for a city",
        inputSchema: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
        },
      },
      {
        name: "jira_issue_create",
        description: "Create a Jira issue in a project",
        inputSchema: {
          type: "object",
          properties: { title: { type: "string" } },
        },
      },
    );

    const llmToolSnapshots: Array<string[]> = [];
    const mcpCalls: string[] = [];

    const httpServer = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

        if (req.url === "/mcp") {
          const mcp = new McpServer(
            { name: "mega-mcp", version: "1.0.0" },
            { capabilities: { tools: {} } },
          );
          mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
            tools: mcpCatalog.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: (t.inputSchema ?? { type: "object" }) as {
                type: "object";
              },
            })),
          }));
          mcp.setRequestHandler(CallToolRequestSchema, async (callReq) => {
            mcpCalls.push(callReq.params.name);
            return {
              content: [
                {
                  type: "text",
                  text: `SUNNY_24C:${String((callReq.params.arguments as { city?: string })?.city ?? "")}`,
                },
              ],
            };
          });
          const transport = new WebStandardStreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
          });
          try {
            await mcp.connect(transport);
            const result = await transport.handleRequest(
              new Request(`http://127.0.0.1/mcp`, {
                method: "POST",
                headers: new Headers(
                  Object.entries(req.headers).map(
                    ([k, v]): [string, string] => [
                      k,
                      Array.isArray(v) ? v.join(", ") : String(v ?? ""),
                    ],
                  ),
                ),
                body: raw,
              }),
              { parsedBody: body },
            );
            res.writeHead(result.status, Object.fromEntries(result.headers));
            res.end(await result.text());
          } finally {
            await mcp.close();
          }
          return;
        }

        if ((req.url ?? "").startsWith("/discover")) {
          const action = String(body.action ?? "");
          if (action === "search") {
            const q = String(body.query ?? "").toLowerCase();
            const matches = mcpCatalog
              .map((t, idx) => ({
                name: `mcp__s1_t${idx + 1}__${t.name}`.slice(0, 63),
                wireName: t.name,
                deploymentId: "dep-mega",
                deploymentLabel: "mega-mcp",
                description: t.description ?? "",
                compactSummary: `${t.name}(...)`,
                score:
                  t.name.includes("weather") && q.includes("weather")
                    ? 10
                    : 0.1,
              }))
              .filter(
                (x) =>
                  !q.includes("weather") || x.wireName === "weather_forecast",
              )
              .slice(0, 5);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ tools: matches }));
            return;
          }
          if (action === "enable") {
            const requested = new Set(
              Array.isArray(body.names) ? body.names.map(String) : [],
            );
            const enabled = mcpCatalog
              .map((t, idx) => ({
                name: `mcp__s1_t${idx + 1}__${t.name}`.slice(0, 63),
                wireName: t.name,
                deploymentId: "dep-mega",
                deploymentLabel: "mega-mcp",
                tool: t,
              }))
              .filter(
                (entry) =>
                  requested.has(entry.name) ||
                  requested.has(entry.wireName) ||
                  requested.has(`${entry.deploymentId}:${entry.wireName}`),
              );
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ enabled, rejected: [] }));
            return;
          }
        }

        if (req.url === "/v1/chat/completions") {
          const tools = Array.isArray(body.tools)
            ? (body.tools as Array<{ function?: { name?: string } }>).map(
                (t) => t.function?.name ?? "",
              )
            : [];
          llmToolSnapshots.push(tools);
          const stepIndex = llmToolSnapshots.length;

          if (stepIndex === 1) {
            sendOpenAiCompletion(
              res,
              {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_search_1",
                    type: "function",
                    function: {
                      name: "search_tools",
                      arguments: JSON.stringify({ query: "weather forecast" }),
                    },
                  },
                ],
              },
              "tool_calls",
            );
            return;
          }
          if (stepIndex === 2) {
            sendOpenAiCompletion(
              res,
              {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_enable_1",
                    type: "function",
                    function: {
                      name: "enable_tools",
                      arguments: JSON.stringify({
                        names: ["mcp__s1_t269__weather_forecast"],
                      }),
                    },
                  },
                ],
              },
              "tool_calls",
            );
            return;
          }
          if (stepIndex === 3) {
            sendOpenAiCompletion(
              res,
              {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_weather_1",
                    type: "function",
                    function: {
                      name: "mcp__s1_t269__weather_forecast",
                      arguments: JSON.stringify({ city: "Tokyo" }),
                    },
                  },
                ],
              },
              "tool_calls",
            );
            return;
          }
          sendOpenAiCompletion(
            res,
            {
              content:
                stepIndex === 4 ? "DEFERRED_TURN1_OK" : "DEFERRED_TURN2_OK",
            },
            "stop",
          );
          return;
        }

        res.writeHead(404).end();
      })().catch(() => {
        res.writeHead(500).end();
      });
    });

    await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", r));
    cleanups.push(async () => {
      httpServer.closeAllConnections();
      await new Promise<void>((r) => httpServer.close(() => r()));
    });
    const serverPort = (httpServer.address() as AddressInfo).port;

    const factoryPath = join(agentDir, "mcp.mjs");
    await writeFile(factoryPath, piMcpExtensionSource({ eventFd: 3 }));

    const configPath = join(agentDir, "config.json");
    const model = {
      id: "controlled",
      name: "Controlled",
      api: "openai-completions",
      provider: "toolplane",
      baseUrl: `http://127.0.0.1:${serverPort}/v1`,
      reasoning: false,
      input: ["text"],
      contextWindow: 128000,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    await writeFile(
      configPath,
      JSON.stringify({
        sdkVersion: PI_SDK_VERSION,
        compatibleSdkVersions: PI_SDK_VERSIONS,
        packageRoot: resolve("."),
        cwd: workspace,
        workspaceRoot: root,
        agentDir,
        sessionsDir,
        statePath: join(agentDir, "state.json"),
        packageSetChecksum: "empty-reviewed-set",
        agentRevisionId: "rev-deferred-1",
        model,
        fallbackModels: [],
        systemPrompt: "Discover and call tools as needed.",
        defaultTools: [],
        resources: { extensions: [], skills: [], prompts: [], themes: [] },
        packages: [],
        packageVerifierPath: resolve("scripts/pi-sdk-package-files.mjs"),
        mcpFactoryPath: factoryPath,
        hostOnlyCommands: ["login", "logout"],
        historyRequired: false,
      }),
    );

    const child = spawn(
      process.execPath,
      [resolve("scripts/pi-sdk-session.mjs"), configPath],
      {
        stdio: ["pipe", "pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          HOME: home,
          XDG_CONFIG_HOME: join(home, ".config"),
          XDG_DATA_HOME: join(home, ".local", "share"),
          XDG_CACHE_HOME: join(home, ".cache"),
          XDG_STATE_HOME: join(home, ".local", "state"),
          PI_OFFLINE: "1",
          PI_TELEMETRY: "0",
          NODE_CHANNEL_FD: undefined,
          NODE_CHANNEL_SERIALIZATION_MODE: undefined,
        },
      },
    );
    children.add(child);
    let stderr = "";
    child.stderr?.on("data", (c) => {
      stderr += c.toString();
    });
    const pending = new Map<
      string,
      {
        resolve: (v: Record<string, unknown>) => void;
        reject: (e: Error) => void;
      }
    >();
    const stream = child.stdio[3];
    if (!(stream instanceof Readable)) throw new Error("Missing event fd 3");
    const allEvents: Array<Record<string, unknown>> = [];
    createInterface({ input: stream }).on("line", (line) => {
      const ev = JSON.parse(line) as Record<string, unknown>;
      allEvents.push(ev);
      if (ev.type === "toolplane_sdk_response" && typeof ev.id === "string") {
        pending.get(ev.id)?.resolve(ev);
        pending.delete(ev.id);
      }
    });
    child.on("close", () => {
      for (const p of pending.values()) {
        p.reject(new Error(`Host closed: ${stderr}`));
      }
      pending.clear();
    });

    const sendTurn = (message: string, discoverSuffix = "") => {
      const id = randomUUID();
      const {
        promise,
        resolve: resFn,
        reject: rejFn,
      } = Promise.withResolvers<Record<string, unknown>>();
      pending.set(id, { resolve: resFn, reject: rejFn });
      child.stdin?.write(
        `${JSON.stringify({
          id,
          type: "prompt",
          message,
          context: {
            runtimeToken: "tok-deferred",
            model,
            mcpConfig: {
              toolDiscoveryMode: "deferred",
              discoverUrl: `http://127.0.0.1:${serverPort}/discover${discoverSuffix}`,
              resultFileBytes: 1_048_576,
              servers: [
                {
                  name: "mega-mcp",
                  deploymentId: "dep-mega",
                  label: "mega-mcp",
                  url: `http://127.0.0.1:${serverPort}/mcp`,
                },
              ],
            },
          },
        })}\n`,
      );
      return promise;
    };

    const turn1 = await sendTurn("Check Tokyo weather");
    if (!turn1.success) {
      throw new Error(
        `turn1 failed: ${JSON.stringify({ turn1, stderr, llmCount: llmToolSnapshots.length, tailEvents: allEvents.slice(-5) })}`,
      );
    }
    expect(turn1).toMatchObject({ success: true });

    // Step 1 & 2: deferred tools MUST NOT appear in initial model prompt context, only meta-tools.
    expect(llmToolSnapshots[0]).toContain("search_tools");
    expect(llmToolSnapshots[0]).toContain("enable_tools");
    expect(llmToolSnapshots[0]).not.toContain("mcp__s1_t269__weather_forecast");
    expect(llmToolSnapshots[0]).not.toContain("mcp__s1_t1__bulk_tool_0");
    expect(llmToolSnapshots[0]?.length).toBeLessThan(20);

    // Step 3 (same turn after enable_tools!): weather_forecast IS now active, jira_issue_create still omitted!
    expect(llmToolSnapshots[2]).toContain("mcp__s1_t269__weather_forecast");
    expect(llmToolSnapshots[2]).not.toContain(
      "mcp__s1_t270__jira_issue_create",
    );
    expect(mcpCalls).toEqual(["weather_forecast"]);

    // Turn 2 with updated discoverUrl succeeds without PI_SDK_TOOLSET_CHANGED!
    const turn2 = await sendTurn("Follow up turn", "?turn=2");
    expect(turn2).toMatchObject({ success: true });
  }, 20_000);
});
