// @vitest-environment node
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { hashPassword } from "@/lib/auth/password";
import { createApiToken, createScopedApiToken } from "@/lib/auth/tokens";
import { db } from "@/lib/db";

let upstreamPort = 0;

vi.mock("@/lib/process/supervisor", () => ({
  liveStatus: () => "running",
  livePort: () => upstreamPort,
  liveRedactionValues: () => ["SUPER_SECRET_PROGRESS_TOKEN"],
  liveSandboxInternalToken: () => null,
  liveMcpRuntimeSnapshot: () => ({
    port: upstreamPort,
    generation: "async-test-gen",
    redactionValues: ["SUPER_SECRET_PROGRESS_TOKEN"],
  }),
  ensureProcess: vi.fn(),
}));

import { GET as eventsGet } from "@/app/api/v1/mcp/[deploymentId]/tasks/[taskId]/events/route";
import { POST as rpcPost } from "@/app/api/v1/mcp/[deploymentId]/rpc/route";
import { consumeMcpSseStream } from "@/lib/process/call-watchdog";
import { reconcileInterruptedMcpAsyncTasks } from "@/lib/process/mcp-async-tasks";

const createdWorkspaces: string[] = [];
const createdUsers: string[] = [];
const activeUpstreamControllers = new Set<AbortController>();
let upstreamServer: Server;

function rpcRequest(
  deploymentId: string,
  token: string,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Request {
  return new Request(`http://localhost/api/v1/mcp/${deploymentId}/rpc`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

describe("MCP async tasks & gateway SSE replay", () => {
  let userId = "";
  let otherUserId = "";
  let workspaceId = "";
  let deploymentId = "";
  let personalToken = "";
  let personalTokenId = "";
  let otherPersonalToken = "";

  const catalogTools = [
    {
      name: "slow_report",
      description: "Generate report with progress updates",
      inputSchema: { type: "object", properties: { name: { type: "string" } } },
    },
    {
      name: "never_finishes",
      description: "Long job for cancellation",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "get_status",
      description: "Read-only status check",
      annotations: { readOnlyHint: true },
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "write_note",
      description: "Write a note",
      inputSchema: { type: "object", properties: { text: { type: "string" } } },
    },
    {
      name: "delete_record",
      description: "Delete a record",
      inputSchema: { type: "object", properties: { env: { type: "string" } } },
    },
    {
      name: "paginated_tool",
      description: "Returns a nextPageToken cursor and a secret apiKey",
      inputSchema: { type: "object", properties: {} },
    },
  ];

  beforeAll(async () => {
    upstreamServer = createServer((req, res) => {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: string | number;
          method?: string;
          params?: {
            name?: string;
            arguments?: Record<string, unknown>;
            _meta?: { progressToken?: string };
          };
        };

        if (msg.method === "tools/call" && msg.params?.name === "slow_report") {
          const token = msg.params._meta?.progressToken ?? "p-default";
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-store",
          });
          let tick = 0;
          const iv = setInterval(() => {
            tick += 1;
            const progressMsg =
              tick === 2
                ? "leaked SUPER_SECRET_PROGRESS_TOKEN in step 2"
                : `step ${tick}`;
            res.write(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: "2.0",
                method: "notifications/progress",
                params: {
                  progressToken: token,
                  progress: tick,
                  total: 3,
                  message: progressMsg,
                },
              })}\n\n`,
            );
            if (tick >= 3) {
              clearInterval(iv);
              res.write(
                `event: message\ndata: ${JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    content: [{ type: "text", text: "report-ready" }],
                  },
                })}\n\n`,
              );
              res.end();
            }
          }, 35);
          res.on("close", () => clearInterval(iv));
          return;
        }

        if (
          msg.method === "tools/call" &&
          msg.params?.name === "never_finishes"
        ) {
          const ac = new AbortController();
          activeUpstreamControllers.add(ac);
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-store",
          });
          res.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              method: "notifications/progress",
              params: {
                progressToken: msg.params._meta?.progressToken ?? "p-hang",
                progress: 1,
                total: 100,
                message: "started",
              },
            })}\n\n`,
          );
          res.on("close", () => {
            ac.abort();
            activeUpstreamControllers.delete(ac);
          });
          return;
        }

        if (
          msg.method === "tools/call" &&
          msg.params?.name === "paginated_tool"
        ) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                nextPageToken: "cursor_page_2",
                structuredContent: {
                  nextPageToken: "cursor_page_2",
                  apiKey: "secret-key-val",
                },
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      ok: true,
                      nextPageToken: "cursor_page_2",
                      progress: "SUPER_SECRET_PROGRESS_TOKEN",
                    }),
                  },
                ],
              },
            }),
          );
          return;
        }

        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              content: [
                {
                  type: "text",
                  text: `ok:${msg.params?.name ?? msg.method}`,
                },
              ],
            },
          }),
        );
      });
    });

    await new Promise<void>((resolve) =>
      upstreamServer.listen(0, "127.0.0.1", resolve),
    );
    upstreamPort = (upstreamServer.address() as AddressInfo).port;

    const suffix = randomUUID().slice(0, 8);
    const passwordHash = await hashPassword("Password123!");
    const u1 = await db.user.create({
      data: {
        email: `async-owner-${suffix}@example.com`,
        name: "Async Owner",
        passwordHash,
      },
    });
    const u2 = await db.user.create({
      data: {
        email: `async-member-${suffix}@example.com`,
        name: "Async Member",
        passwordHash,
      },
    });
    userId = u1.id;
    otherUserId = u2.id;
    createdUsers.push(userId, otherUserId);

    const ws = await db.workspace.create({
      data: {
        name: `Async Workspace ${suffix}`,
        slug: `async-ws-${suffix}`,
        ownerId: userId,
      },
    });
    await db.membership.createMany({
      data: [
        { workspaceId: ws.id, userId, role: "owner" },
        { workspaceId: ws.id, userId: otherUserId, role: "member" },
      ],
    });
    workspaceId = ws.id;
    createdWorkspaces.push(workspaceId);

    const dep = await db.deployment.create({
      data: {
        workspaceId,
        source: "npm",
        status: "running",
        installCfg: { toolCatalog: catalogTools },
        governancePolicy: {
          version: 1,
          defaultAction: "allow",
          rules: [
            {
              id: "rule-block-prod",
              name: "Block delete in prod",
              target: "tool_call",
              toolName: "delete_record",
              argPath: "env",
              pattern: "^prod$",
              action: "block",
              message: "Production deletes are blocked.",
            },
            {
              id: "rule-ask-staging",
              name: "Ask delete in staging",
              target: "tool_call",
              toolName: "delete_record",
              argPath: "env",
              pattern: "^staging$",
              action: "ask",
              message: "Confirm staging deletion.",
            },
          ],
        },
      },
    });
    deploymentId = dep.id;

    const ownerTokenRecord = await createApiToken(userId, "async-owner-tok");
    personalToken = ownerTokenRecord.token;
    personalTokenId = ownerTokenRecord.record.id;
    otherPersonalToken = (await createApiToken(otherUserId, "async-member-tok"))
      .token;
  });

  beforeEach(() => {
    for (const ac of activeUpstreamControllers) ac.abort();
    activeUpstreamControllers.clear();
  });

  afterAll(async () => {
    for (const ac of activeUpstreamControllers) ac.abort();
    upstreamServer.closeAllConnections();
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    await db.workspace.deleteMany({ where: { id: { in: createdWorkspaces } } });
    await db.user.deleteMany({ where: { id: { in: createdUsers } } });
  });

  it("executes async tools/call via X-ToolPlane-Async, streams & replays SSE events, and returns tasks/result", async () => {
    const startRes = await rpcPost(
      rpcRequest(
        deploymentId,
        personalToken,
        {
          jsonrpc: "2.0",
          id: 100,
          method: "tools/call",
          params: {
            name: "slow_report",
            arguments: { name: "q4" },
          },
        },
        { "x-toolplane-async": "true" },
      ),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(startRes.status).toBe(200);
    const startBody = (await startRes.json()) as {
      result?: { task?: { taskId?: string; status?: string } };
    };
    const taskId = startBody.result?.task?.taskId ?? "";
    expect(taskId).not.toBe("");
    expect(startBody.result?.task?.status).toBe("working");

    // Subscribe to SSE events endpoint while the task runs to completion.
    const sseRes = await eventsGet(
      new Request(
        `http://localhost/api/v1/mcp/${deploymentId}/tasks/${taskId}/events`,
        {
          headers: { authorization: `Bearer ${personalToken}` },
        },
      ),
      { params: Promise.resolve({ deploymentId, taskId }) },
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    expect(sseRes.body).toBeTruthy();

    const streamedPayloads: unknown[] = [];
    if (sseRes.body) {
      await consumeMcpSseStream(sseRes.body, {
        onMessage: (msg) => {
          streamedPayloads.push(msg);
        },
      });
    }
    expect(streamedPayloads.length).toBeGreaterThanOrEqual(4);
    const joinedText = JSON.stringify(streamedPayloads);
    expect(joinedText).not.toContain("SUPER_SECRET_PROGRESS_TOKEN");
    expect(joinedText).toContain("[REDACTED]");

    // Verify tasks/get reports completed + tasks/result yields upstream payload.
    const getRes = await rpcPost(
      rpcRequest(deploymentId, personalToken, {
        jsonrpc: "2.0",
        id: 101,
        method: "tasks/get",
        params: { taskId },
      }),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      result?: {
        task?: { status?: string; progress?: number; progressTotal?: number };
      };
    };
    expect(getBody.result?.task?.status).toBe("completed");
    expect(getBody.result?.task?.progress).toBe(3);
    expect(getBody.result?.task?.progressTotal).toBe(3);

    const resultRes = await rpcPost(
      rpcRequest(deploymentId, personalToken, {
        jsonrpc: "2.0",
        id: 102,
        method: "tasks/result",
        params: { taskId },
      }),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(resultRes.status).toBe(200);
    const resultBody = (await resultRes.json()) as {
      result?: { content?: Array<{ text?: string }> };
    };
    expect(resultBody.result?.content?.[0]?.text).toBe("report-ready");

    // Verify tasks/list includes the task for the same principal.
    const listRes = await rpcPost(
      rpcRequest(deploymentId, personalToken, {
        jsonrpc: "2.0",
        id: 103,
        method: "tasks/list",
        params: {},
      }),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      result?: { tasks?: Array<{ taskId?: string }> };
    };
    expect(listBody.result?.tasks?.some((t) => t.taskId === taskId)).toBe(true);

    // Replay from Last-Event-ID=2 skips sequences <= 2 and closes on terminal event.
    const replayRes = await eventsGet(
      new Request(
        `http://localhost/api/v1/mcp/${deploymentId}/tasks/${taskId}/events`,
        {
          headers: {
            authorization: `Bearer ${personalToken}`,
            "last-event-id": "2",
          },
        },
      ),
      { params: Promise.resolve({ deploymentId, taskId }) },
    );
    expect(replayRes.status).toBe(200);
    const replayPayloads: unknown[] = [];
    if (replayRes.body) {
      await consumeMcpSseStream(replayRes.body, {
        onMessage: (msg) => {
          replayPayloads.push(msg);
        },
      });
    }
    expect(replayPayloads.length).toBeLessThan(streamedPayloads.length);
    expect(replayPayloads.length).toBeGreaterThanOrEqual(2);

    // Cross-principal isolation: another user AND a distinct scoped token cannot inspect/replay/list it.
    const otherGet = await rpcPost(
      rpcRequest(deploymentId, otherPersonalToken, {
        jsonrpc: "2.0",
        id: 104,
        method: "tasks/get",
        params: { taskId },
      }),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(otherGet.status).toBe(404);
    expect((await otherGet.json()) as { error?: unknown }).toMatchObject({
      error: {
        message: "Task not found",
        data: { reason: "MCP_TASK_NOT_FOUND" },
      },
    });

    const otherEvents = await eventsGet(
      new Request(
        `http://localhost/api/v1/mcp/${deploymentId}/tasks/${taskId}/events`,
        {
          headers: { authorization: `Bearer ${otherPersonalToken}` },
        },
      ),
      { params: Promise.resolve({ deploymentId, taskId }) },
    );
    expect(otherEvents.status).toBe(404);

    const sameUserScoped = await createScopedApiToken({
      userId,
      workspaceId,
      name: "async-other-scoped",
      deploymentIds: [deploymentId],
    });
    const scopedGet = await rpcPost(
      rpcRequest(deploymentId, sameUserScoped.token, {
        jsonrpc: "2.0",
        id: 105,
        method: "tasks/get",
        params: { taskId },
      }),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(scopedGet.status).toBe(404);
    expect((await scopedGet.json()) as { error?: unknown }).toMatchObject({
      error: {
        message: "Task not found",
        data: { reason: "MCP_TASK_NOT_FOUND" },
      },
    });
  });

  it("supports _meta['modelcontextprotocol.io/task'] and tasks/cancel aborting upstream", async () => {
    const startRes = await rpcPost(
      rpcRequest(deploymentId, personalToken, {
        jsonrpc: "2.0",
        id: 200,
        method: "tools/call",
        params: {
          name: "never_finishes",
          arguments: {},
          _meta: {
            "modelcontextprotocol.io/task": { ttl: 60_000 },
          },
        },
      }),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(startRes.status).toBe(200);
    const taskId =
      ((await startRes.json()) as { result?: { task?: { taskId?: string } } })
        .result?.task?.taskId ?? "";
    expect(taskId).not.toBe("");

    // Cancel running async task.
    const cancelRes = await rpcPost(
      rpcRequest(deploymentId, personalToken, {
        jsonrpc: "2.0",
        id: 201,
        method: "tasks/cancel",
        params: { taskId },
      }),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(cancelRes.status).toBe(200);
    const cancelBody = (await cancelRes.json()) as {
      result?: { task?: { status?: string } };
    };
    expect(cancelBody.result?.task?.status).toBe("cancelled");

    const resultRes = await rpcPost(
      rpcRequest(deploymentId, personalToken, {
        jsonrpc: "2.0",
        id: 202,
        method: "tasks/result",
        params: { taskId },
      }),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(
      (await resultRes.json()) as {
        error?: { data?: { reason?: string } };
      },
    ).toMatchObject({
      error: { data: { reason: "MCP_TASK_CANCELLED" } },
    });
  });

  it("enforces governance block/ask and scoped-token tool clipping BEFORE creating McpAsyncTask", async () => {
    const beforeCount = await db.mcpAsyncTask.count({
      where: { deploymentId },
    });

    // Governance block
    const blockRes = await rpcPost(
      rpcRequest(
        deploymentId,
        personalToken,
        {
          jsonrpc: "2.0",
          id: 300,
          method: "tools/call",
          params: { name: "delete_record", arguments: { env: "prod" } },
        },
        { "x-toolplane-async": "true" },
      ),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(blockRes.status).toBe(403);

    // Governance ask (requires explicit approval)
    const askRes = await rpcPost(
      rpcRequest(
        deploymentId,
        personalToken,
        {
          jsonrpc: "2.0",
          id: 301,
          method: "tools/call",
          params: { name: "delete_record", arguments: { env: "staging" } },
        },
        { "x-toolplane-async": "true" },
      ),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(askRes.status).toBe(200);
    expect(
      (await askRes.json()) as {
        error?: { data?: { errorCode?: string; code?: string } };
      },
    ).toMatchObject({
      error: {
        data: expect.objectContaining({ approvalId: expect.any(String) }),
      },
    });

    // Readonly scoped token forbids write_note
    const readonlyToken = await createScopedApiToken({
      userId,
      workspaceId,
      name: "async-readonly",
      deploymentIds: [deploymentId],
      toolMode: "readonly",
    });
    const forbiddenRes = await rpcPost(
      rpcRequest(
        deploymentId,
        readonlyToken.token,
        {
          jsonrpc: "2.0",
          id: 302,
          method: "tools/call",
          params: { name: "write_note", arguments: { text: "nope" } },
        },
        { "x-toolplane-async": "true" },
      ),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(forbiddenRes.status).toBe(200);
    expect((await forbiddenRes.json()) as { error?: unknown }).toMatchObject({
      error: {
        code: -32602,
        data: { reason: "MCP_TOOL_FORBIDDEN" },
      },
    });

    const afterCount = await db.mcpAsyncTask.count({
      where: { deploymentId },
    });
    expect(afterCount).toBe(beforeCount);
  });

  it("preserves nextPageToken in async task results while redacting secrets", async () => {
    const startRes = await rpcPost(
      rpcRequest(
        deploymentId,
        personalToken,
        {
          jsonrpc: "2.0",
          id: 400,
          method: "tools/call",
          params: { name: "paginated_tool", arguments: {} },
        },
        { "x-toolplane-async": "true" },
      ),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(startRes.status).toBe(200);
    const taskId =
      ((await startRes.json()) as { result?: { task?: { taskId?: string } } })
        .result?.task?.taskId ?? "";
    expect(taskId).not.toBe("");

    let resultPayload: {
      result?: {
        nextPageToken?: string;
        structuredContent?: { nextPageToken?: string; apiKey?: string };
        content?: Array<{ text?: string }>;
      };
    } | null = null;
    for (let i = 0; i < 40; i += 1) {
      const res = await rpcPost(
        rpcRequest(deploymentId, personalToken, {
          jsonrpc: "2.0",
          id: 401,
          method: "tasks/result",
          params: { taskId },
        }),
        { params: Promise.resolve({ deploymentId }) },
      );
      const json = (await res.json()) as {
        result?: {
          nextPageToken?: string;
          structuredContent?: { nextPageToken?: string; apiKey?: string };
          content?: Array<{ text?: string }>;
        };
      };
      if (json.result?.nextPageToken !== undefined || json.result?.content) {
        resultPayload = json;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    expect(resultPayload?.result?.nextPageToken).toBe("cursor_page_2");
    expect(resultPayload?.result?.structuredContent?.nextPageToken).toBe(
      "cursor_page_2",
    );
    expect(resultPayload?.result?.structuredContent?.apiKey).toBe("[REDACTED]");
    const textContent = resultPayload?.result?.content?.[0]?.text ?? "";
    expect(textContent).toContain('"nextPageToken":"cursor_page_2"');
    expect(textContent).not.toContain("SUPER_SECRET_PROGRESS_TOKEN");
    expect(textContent).not.toContain("secret-key-val");
  });

  it("reconciles orphaned working async tasks on startup and emits terminal SSE error", async () => {
    const principalKey = JSON.stringify([userId, personalTokenId]);
    const orphaned = await db.mcpAsyncTask.create({
      data: {
        workspaceId,
        deploymentId,
        principalKey,
        toolName: "slow_report",
        argumentHash: "orphan-hash",
        status: "working",
        lastEventSequence: 1,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await db.mcpAsyncTaskEvent.create({
      data: {
        taskId: orphaned.id,
        sequence: 1,
        eventType: "status",
        payload: { status: "working", toolName: "slow_report" },
      },
    });

    const reconciled = await reconcileInterruptedMcpAsyncTasks();
    expect(reconciled).toBeGreaterThanOrEqual(1);

    const updated = await db.mcpAsyncTask.findUniqueOrThrow({
      where: { id: orphaned.id },
    });
    expect(updated.status).toBe("failed");
    expect(updated.errorCode).toBe("MCP_TASK_INTERRUPTED");

    const resultRes = await rpcPost(
      rpcRequest(deploymentId, personalToken, {
        jsonrpc: "2.0",
        id: 500,
        method: "tasks/result",
        params: { taskId: orphaned.id },
      }),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(await resultRes.json()).toMatchObject({
      error: {
        data: { reason: "MCP_TASK_INTERRUPTED" },
      },
    });

    const sseRes = await eventsGet(
      new Request(
        `http://localhost/api/v1/mcp/${deploymentId}/tasks/${orphaned.id}/events`,
        {
          headers: { authorization: `Bearer ${personalToken}` },
        },
      ),
      { params: Promise.resolve({ deploymentId, taskId: orphaned.id }) },
    );
    expect(sseRes.status).toBe(200);
    const bodyText = await sseRes.text();
    expect(bodyText).toContain("event: error");
    expect(bodyText).toContain("MCP_TASK_INTERRUPTED");
  });
});
