// @vitest-environment node
import "next/dist/server/node-environment-baseline";
import { createHash, randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import { NextRequest } from "next/server";
import { createRequestStoreForAPI } from "next/dist/server/async-storage/request-store";
import { createWorkStore } from "next/dist/server/async-storage/work-store";
import { workAsyncStorage } from "next/dist/server/app-render/work-async-storage.external";
import { workUnitAsyncStorage } from "next/dist/server/app-render/work-unit-async-storage.external";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { TaskState } from "@a2a-js/sdk";
import type { Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import OpenAI, { toFile } from "openai";
import type {
  Response as ModelResponse,
  ResponseCreateParamsNonStreaming,
  ResponseStreamEvent,
} from "openai/resources/responses/responses";
import * as conversationItems from "@/app/api/openai/v1/conversations/[conversationId]/items/route";
import * as conversationRoute from "@/app/api/openai/v1/conversations/[conversationId]/route";
import * as conversations from "@/app/api/openai/v1/conversations/route";
import * as fileContent from "@/app/api/openai/v1/files/[fileId]/content/route";
import * as fileRoute from "@/app/api/openai/v1/files/[fileId]/route";
import * as files from "@/app/api/openai/v1/files/route";
import * as modelRoute from "@/app/api/openai/v1/models/[model]/route";
import * as models from "@/app/api/openai/v1/models/route";
import * as cancelRoute from "@/app/api/openai/v1/responses/[responseId]/cancel/route";
import * as responseRoute from "@/app/api/openai/v1/responses/[responseId]/route";
import * as responses from "@/app/api/openai/v1/responses/route";
import { textArtifact } from "@/lib/a2a/model";
import { claimTask, finishTask } from "@/lib/a2a/store";
import { getConversation, listConversations } from "@/lib/agents/queries";
import {
  deleteConsoleConversation,
  renameConsoleConversation,
} from "@/lib/agents/conversation-mutations";
import { generateConsoleConversationTitle } from "@/lib/agents/conversation-naming";
import { handleConversationOutputEvents } from "@/lib/agents/execution/live-output-http";
import * as agentChatRoute from "@/app/api/v1/agents/[agentId]/chat/route";
import * as chatThreadRoute from "@/app/api/v1/chat/threads/[threadId]/route";
import * as chatTurnsRoute from "@/app/api/v1/chat/threads/[threadId]/turns/route";
import * as chatStreamRoute from "@/app/api/v1/chat/threads/[threadId]/turns/stream/route";
import { createApiToken } from "@/lib/auth/tokens";
import { listRunningChatThreadIds } from "@/lib/chat/admission";
import { resolveWorkspaceScope } from "@/lib/workspace/scope";
import {
  finishTaskOutput,
  publishTaskActivity,
  publishTaskText,
  startTaskOutput,
} from "@/lib/agents/execution/live-output";
import type * as SandboxRuntimeModule from "@/lib/agents/sandbox-runtime";
import {
  copyChatAssistant,
  createChatAssistant,
  listChatAssistantsForWorkspace,
  updateChatAssistant,
} from "@/lib/chat/assistants";
import {
  createChatThread,
  getChatThreadForUser,
  getChatThreadForWorkspace,
  previewChatThreadRevisionUpgrade,
  upgradeChatThreadRevision,
} from "@/lib/chat/threads";
import { runChatTurn } from "@/lib/chat/turn";
import { db } from "@/lib/db";
import type * as AttachmentStorage from "@/lib/attachments/storage";
import {
  externalTaskAllowedDeploymentIds,
  holdTaskCredentials,
  sessionEndUserHeaders,
  sessionExternalAllowedDeploymentIds,
} from "@/lib/external-apps/mcp-identity";
import { listWorkspaceFiles } from "@/lib/storage/workspace-files";
import * as embedSessionRoute from "@/app/api/embed/apps/[publicId]/session/route";
import * as embedResponsesRoute from "@/app/api/embed/apps/[publicId]/responses/route";
import * as embedCancelRoute from "@/app/api/embed/apps/[publicId]/responses/[responseId]/cancel/route";
import * as embedItemsRoute from "@/app/api/embed/apps/[publicId]/conversations/[conversationId]/items/route";
import {
  createExternalApp,
  createExternalAppKey,
  deleteExternalApp,
  getExternalApp,
  listExternalAppTargets,
  revokeExternalAppKey,
  rotateExternalAppWidgetId,
  setExternalAppActive,
  updateExternalApp,
  updateExternalAppWidget,
} from "@/lib/external-apps/service";
import { sealMcpEnvironment } from "@/lib/process/mcp-credentials";
import { stopProcess } from "@/lib/process/supervisor";
import { isPrivateRemoteMcpIp } from "../../scripts/remote-mcp-private-hosts.mjs";
import { publishFixtureAgentRevision } from "./agent-revision-fixture";
import { pdfWithPages } from "../fixtures/pdf";
import { testWorkspaceScope } from "../helpers/workspace-scope";

// Agent turns are settled by the test; the sandbox itself has its own suites.
vi.mock("@/lib/agents/execution/worker", () => ({ wakeAgentWorker: vi.fn() }));
vi.mock("@/lib/agents/pi-runtime", () => ({
  preparePiRuntime: vi.fn(async () => ({
    path: "/fixture/pi-sdk.archive",
    sha256: "a".repeat(64),
  })),
}));

vi.mock("@/lib/agents/sandbox-runtime", async (original) => ({
  ...(await original<typeof SandboxRuntimeModule>()),
  preflightPiSdkCapabilities: vi
    .fn()
    .mockResolvedValue({ commands: [], tools: [], skills: [], prompts: [] }),
}));

// Stored objects live in Docker volumes; their own suites cover that.
const objects = vi.hoisted(() => new Map<string, Uint8Array>());
vi.mock("@/lib/attachments/storage", async (original) => {
  const real = await original<typeof AttachmentStorage>();
  return {
    ...real,
    writeWorkspaceAttachment: async (
      input: Parameters<typeof real.writeWorkspaceAttachment>[0],
    ) => {
      const bytes = new Uint8Array(
        await new Response(input.body).arrayBuffer(),
      );
      objects.set(
        real.attachmentObjectPath(input.objectId ?? "", input.filename),
        bytes,
      );
      return {
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
    },
    readWorkspaceAttachment: (_workspace: string, path: string) =>
      new Blob([new Uint8Array(objects.get(path) ?? [])]).stream(),
    deleteWorkspaceAttachmentFile: async (_workspace: string, path: string) => {
      objects.delete(path);
    },
  };
});

const stamp = randomUUID().slice(0, 8);
const WORKSPACE_TOKEN = `workspace-${randomUUID()}`;
let ownerId = "";
let outsiderId = "";
let workspaceId = "";
let assistantId = "";
let agentId = "";
let mcpId = "";
let upstreamOrigin = "";
let providerId = "";
let held: Array<() => void> = [];
let heldCalls = 0;
/** What the remote MCP server saw on each tool call. */
let seen: Array<{ authorization?: string; apiKey?: string }> = [];
/** The last user message each model call received. */
const prompts: string[] = [];
/** Tool counts offered to the model per request. */
let modelToolCounts: number[] = [];
/** Tool names offered to the model per request. */
let modelToolNames: string[][] = [];

async function readJson(req: IncomingMessage) {
  const body: Buffer[] = [];
  for await (const chunk of req) body.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(body).toString() || "null");
}

/** One server for both the model and the remote MCP connection. */
const upstream = createServer((req, res) => {
  void (req.url === "/mcp" || req.url === "/mcp-anon"
    ? serveMcp(req, res)
    : serveModel(req, res));
});

async function serveMcp(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== "POST") {
    res.writeHead(405).end();
    return;
  }
  const message = await readJson(req);
  if (message?.id === undefined) {
    res.writeHead(202).end();
    return;
  }
  const authorization = req.headers.authorization;
  const result =
    message.method === "initialize"
      ? {
          protocolVersion: message.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        }
      : message.method === "tools/list"
        ? { tools: [{ name: "whoami", inputSchema: { type: "object" } }] }
        : message.method === "tools/call"
          ? { content: [{ type: "text", text: "account checked" }] }
          : {};
  if (message.method === "tools/call")
    seen.push({
      authorization,
      ...(req.headers["x-api-key"]
        ? { apiKey: String(req.headers["x-api-key"]) }
        : {}),
    });
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
}

async function serveModel(req: IncomingMessage, res: ServerResponse) {
  const body = await readJson(req);
  res.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = (delta: object, finish_reason: string | null = null) =>
    res.write(
      `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", model: "fixture", created: 1, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
    );
  const last = body.messages.at(-1);
  const prompt = JSON.stringify(last.content);
  prompts.push(prompt);
  modelToolCounts.push(body.tools?.length ?? 0);
  modelToolNames.push(
    Array.isArray(body.tools)
      ? body.tools.map((tool: { function?: { name?: string } }) =>
          String(tool.function?.name ?? ""),
        )
      : [],
  );
  if (
    last.role !== "tool" &&
    prompt.includes("use the tool") &&
    body.tools?.length
  ) {
    chunk({
      role: "assistant",
      tool_calls: [
        {
          index: 0,
          id: `call-${randomUUID()}`,
          type: "function",
          function: { name: body.tools[0].function.name, arguments: "{}" },
        },
      ],
    });
    chunk({}, "tool_calls");
  } else {
    chunk({ role: "assistant", content: "First half. " });
    if (prompt.includes("hold")) {
      const gate = Promise.withResolvers<void>();
      held.push(gate.resolve);
      heldCalls += 1;
      res.on("close", gate.resolve);
      await gate.promise;
      if (res.destroyed) return;
    }
    chunk({ content: "Second half." });
    chunk({}, "stop");
  }
  res.end("data: [DONE]\n\n");
}

const manageScope = () => testWorkspaceScope(workspaceId, ownerId, "agents");

async function app(
  target: { kind: "assistant" | "agent"; id: string },
  settings: {
    name?: string;
    sharedMcpIds?: string[];
    requireUserMcpTokens?: boolean;
    maxConcurrent?: number;
  } = {},
) {
  const scope = await manageScope();
  const name = settings.name ?? "Reader";
  const id = await createExternalApp(scope, { name, target });
  await updateExternalApp(scope, id, {
    name,
    sharedMcpIds: settings.sharedMcpIds ?? [],
    requireUserMcpTokens: settings.requireUserMcpTokens ?? false,
    rpmLimit: 1_000,
    dailyTurnLimit: 1_000,
    maxConcurrent: settings.maxConcurrent ?? 5,
  });
  const key = await createExternalAppKey(scope, id, "server");
  if (!key) throw new Error("Missing app key");
  return { id, key };
}

type Handler = (request: Request, context: never) => Promise<Response>;
const routes: Array<[RegExp, Record<string, unknown>, string?]> = [
  [/^\/models$/, models],
  [/^\/models\/([^/]+)$/, modelRoute, "model"],
  [/^\/conversations$/, conversations],
  [/^\/conversations\/([^/]+)$/, conversationRoute, "conversationId"],
  [/^\/conversations\/([^/]+)\/items$/, conversationItems, "conversationId"],
  [/^\/responses$/, responses],
  [/^\/responses\/([^/]+)$/, responseRoute, "responseId"],
  [/^\/responses\/([^/]+)\/cancel$/, cancelRoute, "responseId"],
  [/^\/files$/, files],
  [/^\/files\/([^/]+)$/, fileRoute, "fileId"],
  [/^\/files\/([^/]+)\/content$/, fileContent, "fileId"],
];

/** The official SDK, talking to the real route handlers. */
function sdk(key: string, user?: string, headers: Record<string, string> = {}) {
  return new OpenAI({
    apiKey: key,
    baseURL: "http://localhost/api/openai/v1",
    maxRetries: 0,
    defaultHeaders: {
      ...(user ? { "X-ToolPlane-End-User": user } : {}),
      ...headers,
    },
    fetch: async (url, init) => {
      const request = new Request(url as string, init);
      const path = new URL(request.url).pathname.slice("/api/openai/v1".length);
      for (const [pattern, module, param] of routes) {
        const match = pattern.exec(path);
        const handler = module[request.method] as Handler | undefined;
        if (match && handler)
          return handler(request, {
            params: Promise.resolve(param ? { [param]: match[1] } : {}),
          } as never);
      }
      return new Response(null, { status: 404 });
    },
  });
}

const asUser = (user: string) => [
  {
    type: "mcp" as const,
    server_label: mcpId,
    authorization: `token-of-${user}`,
  },
];
const ask = (
  user: string,
  input: ResponseCreateParamsNonStreaming["input"],
  options: Partial<ResponseCreateParamsNonStreaming> = {},
) => ({ model: "default", input, tools: asUser(user), ...options });

async function code(
  call: Promise<unknown> | (() => Promise<unknown>),
): Promise<unknown> {
  try {
    await (typeof call === "function" ? call() : call);
  } catch (error) {
    if (error instanceof OpenAI.APIError) return error.code;
    throw error;
  }
  return "no error";
}
async function collect(stream: AsyncIterable<ResponseStreamEvent>) {
  const all: ResponseStreamEvent[] = [];
  for await (const event of stream) all.push(event);
  return all;
}
/** Every event is numbered by position and the last one is final. */
function finalResponse(events: ResponseStreamEvent[], first = 0) {
  expect(events.map((event) => event.sequence_number)).toEqual(
    events.map((_, index) => first + index),
  );
  const last = events.at(-1);
  if (
    last?.type !== "response.completed" &&
    last?.type !== "response.failed" &&
    last?.type !== "response.incomplete"
  )
    throw new Error(`Unexpected last event ${last?.type}`);
  return last.response;
}
const deltas = (events: ResponseStreamEvent[]) =>
  events
    .map((event) =>
      event.type === "response.output_text.delta" ? event.delta : "",
    )
    .join("");
function responseId(event: ResponseStreamEvent | undefined): string {
  if (event?.type !== "response.created") throw new Error("Not created");
  return event.response.id;
}
const bindingId = (conversation: string) => conversation.slice("conv_".length);
const conversationOf = (response: ModelResponse) => {
  if (!response.conversation) throw new Error("Missing conversation");
  return response.conversation.id;
};

beforeAll(async () => {
  // Loopback is never a valid remote MCP target; this host's own address is,
  // once the administrator allows it.
  const address = Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .find((entry) => isPrivateRemoteMcpIp(entry.address))?.address;
  if (!address) throw new Error("This test needs a private network address");
  vi.stubEnv("TOOLPLANE_PRIVATE_HOSTS", address);
  vi.stubEnv("AUTH_SECRET", process.env.AUTH_SECRET || "a".repeat(32));
  upstream.listen(0, address);
  await once(upstream, "listening");
  const origin = `http://${address}:${(upstream.address() as AddressInfo).port}`;
  upstreamOrigin = origin;
  const [owner, outsider] = await Promise.all(
    ["owner", "outsider"].map((name) =>
      db.user.create({
        data: {
          email: `external-${name}-${stamp}@test.invalid`,
          passwordHash: "fixture",
        },
      }),
    ),
  );
  ownerId = owner.id;
  outsiderId = outsider.id;
  workspaceId = (
    await db.workspace.create({
      data: {
        ownerId,
        slug: `external-${stamp}`,
        name: "External apps",
        members: { create: { userId: ownerId, role: "owner" } },
      },
    })
  ).id;
  const provider = await db.modelProvider.create({
    data: {
      workspaceId,
      name: "Fixture",
      format: "openai",
      baseUrl: `${origin}/v1`,
      apiKey: "fixture",
      models: ["fixture"],
    },
  });
  providerId = provider.id;
  mcpId = (
    await db.deployment.create({
      data: {
        workspaceId,
        source: "remote",
        sourceRef: `${origin}/mcp`,
        name: "Library",
        installCfg: sealMcpEnvironment(
          {
            transport: "streamable-http",
            allowUnsafeHttp: true,
            authType: "bearer",
            bearerEnv: "MCP_TOKEN",
            requiredEnv: ["MCP_TOKEN"],
            toolCatalog: [{ name: "whoami" }],
          },
          workspaceId,
          { MCP_TOKEN: WORKSPACE_TOKEN },
        ) as Prisma.InputJsonObject,
      },
    })
  ).id;
  assistantId = (
    await createChatAssistant(
      await testWorkspaceScope(workspaceId, ownerId, "read"),
      {
        name: "Librarian",
        modelProviderId: provider.id,
        model: "fixture",
        mcpGrants: [{ deploymentId: mcpId }],
      },
    )
  ).id;
  const sandbox = await db.sandbox.create({
    data: {
      workspaceId,
      deploymentId: (
        await db.deployment.create({
          data: { workspaceId, source: "sandbox", status: "stopped" },
        })
      ).id,
      name: "Fixture",
      slug: `external-${stamp}`,
      kind: "docker",
      network: "isolated",
    },
  });
  agentId = (
    await db.agent.create({
      data: {
        workspaceId,
        name: "Researcher",
        slug: `external-${stamp}`,
        runtimeKind: "pi-sdk",
        providerId: provider.id,
        model: "fixture",
        systemPrompt: "Fixture",
        sandboxes: { create: { sandboxId: sandbox.id, isDefault: true } },
      },
    })
  ).id;
  await publishFixtureAgentRevision(workspaceId, agentId);
  await db.agentServer.create({
    data: { agentId, deploymentId: mcpId, allowedToolNames: ["whoami"] },
  });
});

afterAll(async () => {
  for (const release of held) release();
  if (mcpId) await stopProcess(mcpId);
  if (workspaceId) {
    await db.externalAppConversation.deleteMany({
      where: { app: { workspaceId } },
    });
    await db.externalAppFile.deleteMany({ where: { app: { workspaceId } } });
    await db.a2AContext.deleteMany({ where: { workspaceId } });
    await db.conversation.deleteMany({ where: { agent: { workspaceId } } });
    await db.workspace.delete({ where: { id: workspaceId } });
  }
  await db.user.deleteMany({ where: { id: { in: [ownerId, outsiderId] } } });
  upstream.closeAllConnections();
  upstream.close();
  vi.unstubAllEnvs();
});

describe.sequential("external apps", () => {
  it("accepts only live server keys and never stores them", async () => {
    const { id, key } = await app({ kind: "assistant", id: assistantId });
    const client = sdk(key, "alice");
    expect((await client.models.list()).data).toMatchObject([
      { id: "default", object: "model" },
    ]);
    const stored = await db.externalAppKey.findFirstOrThrow({
      where: { appId: id },
    });
    expect(JSON.stringify(stored)).not.toContain(key);

    const browser = sdk(key, "alice", { origin: "http://localhost" });
    expect(await code(browser.models.list())).toBe("invalid_api_key");
    expect(await code(sdk(key).conversations.create())).toBe(
      "end_user_required",
    );

    const scope = await manageScope();
    await setExternalAppActive(scope, id, false);
    expect(await code(client.models.list())).toBe("app_disabled");
    await setExternalAppActive(scope, id, true);
    await revokeExternalAppKey(scope, id, stored.id);
    expect(await code(client.models.list())).toBe("invalid_api_key");
  });

  it("refuses a target from another workspace", async () => {
    const other = await db.workspace.create({
      data: {
        ownerId: outsiderId,
        slug: `external-other-${stamp}`,
        name: "Other",
        members: { create: { userId: outsiderId, role: "owner" } },
      },
    });
    try {
      const scope = await testWorkspaceScope(other.id, outsiderId, "agents");
      for (const target of [
        { kind: "assistant" as const, id: assistantId },
        { kind: "agent" as const, id: agentId },
      ])
        await expect(
          createExternalApp(scope, { name: "Stolen", target }),
        ).rejects.toMatchObject({ code: "target_unavailable" });
      const { id } = await app({ kind: "assistant", id: assistantId });
      expect(await createExternalAppKey(scope, id, "stolen")).toBeNull();
      expect(await deleteExternalApp(scope, id)).toBe(false);
    } finally {
      await db.workspace.delete({ where: { id: other.id } });
    }
  });

  it("stops when the member it runs as loses the workspace", async () => {
    const { id, key } = await app({ kind: "assistant", id: assistantId });
    await db.externalApp.update({
      where: { id },
      data: { actorId: outsiderId },
    });
    expect(await code(sdk(key, "alice").models.list())).toBe("app_disabled");
  });

  it("isolates end users, apps and the console from each other", async () => {
    const first = await app({ kind: "assistant", id: assistantId });
    const second = await app({ kind: "assistant", id: assistantId });
    const alice = sdk(first.key, "alice");
    const { id } = await alice.conversations.create({
      metadata: { topic: "books" },
    });
    const reply = await alice.responses.create(
      ask("alice", "hello", { conversation: id }),
    );
    expect(reply).toMatchObject({
      status: "completed",
      output_text: "First half. Second half.",
      conversation: { id },
    });
    const upload = await alice.files.create({
      file: await toFile(Buffer.from("secret"), "note.txt"),
      purpose: "user_data",
    });
    for (const other of [sdk(first.key, "bob"), sdk(second.key, "alice")]) {
      for (const call of [
        () => other.conversations.retrieve(id),
        () => other.conversations.items.list(id),
        () => other.conversations.delete(id),
        () => other.responses.create(ask("bob", "hello", { conversation: id })),
      ])
        expect(await code(call)).toBe("conversation_not_found");
      for (const call of [
        () => other.responses.retrieve(reply.id),
        () => other.responses.cancel(reply.id),
        () =>
          other.responses.create(
            ask("bob", "hello", { previous_response_id: reply.id }),
          ),
        () =>
          other.responses.create(
            ask("bob", [
              { type: "item_reference", id: reply.output[0].id ?? "" },
              { role: "user", content: "hello" },
            ]),
          ),
      ])
        expect(await code(call)).toBe("response_not_found");
      for (const call of [
        () => other.files.retrieve(upload.id),
        () => other.files.content(upload.id),
        () => other.files.delete(upload.id),
        () =>
          other.responses.create(
            ask("bob", [
              {
                role: "user",
                content: [{ type: "input_file", file_id: upload.id }],
              },
            ]),
          ),
      ])
        expect(await code(call)).toBe("file_not_found");
      expect((await other.files.list()).data).toEqual([]);
    }
    const items = await collectItems(alice, id);
    expect(items).toMatchObject([
      { role: "user", content: [{ type: "input_text", text: "hello" }] },
      {
        role: "assistant",
        content: [{ type: "output_text", text: "First half. Second half." }],
      },
    ]);
    expect((await alice.conversations.retrieve(id)).metadata).toEqual({
      topic: "books",
    });
    const { chatThreadId, subjectHash } =
      await db.externalAppConversation.findUniqueOrThrow({
        where: { id: bindingId(id) },
      });
    expect(subjectHash).not.toContain("alice");
    expect(await getChatThreadForUser(ownerId, chatThreadId ?? "")).toBeNull();

    expect(await alice.conversations.delete(id)).toMatchObject({
      deleted: true,
    });
    expect(await code(alice.responses.retrieve(reply.id))).toBe(
      "response_not_found",
    );
    expect(
      await db.chatThread.count({ where: { id: chatThreadId ?? "" } }),
    ).toBe(0);
  });

  it("calls MCP as each end user and never with the workspace credential", async () => {
    const { id: appId, key } = await app(
      {
        kind: "assistant",
        id: assistantId,
      },
      { requireUserMcpTokens: true },
    );
    const alice = sdk(key, "alice");
    const refused = await alice.responses
      .create(ask("alice", "use the tool", { tools: [] }))
      .catch((error: unknown) => error);
    expect(refused).toMatchObject({
      status: 400,
      code: "mcp_token_required",
      error: { mcp: [{ id: mcpId, name: "Library" }] },
    });
    // A caller can only sign in to the app's own connections, not add one.
    expect(
      await code(
        alice.responses.create(
          ask("alice", "hello", {
            tools: [
              {
                type: "mcp",
                server_label: "other",
                server_url: "https://example.com/mcp",
              },
            ],
          }),
        ),
      ),
    ).toBe("mcp_server_not_found");
    expect(
      await code(
        alice.responses.create(
          ask("alice", "hello", {
            tools: [
              { ...asUser("alice")[0], server_url: "https://example.com/mcp" },
            ],
          }),
        ),
      ),
    ).toBe("mcp_server_not_found");
    expect(await db.externalAppConversation.count({ where: { appId } })).toBe(
      0,
    );

    seen = [];
    const replies = await Promise.all([
      alice.responses
        .create({ ...ask("alice", "use the tool"), stream: true })
        .then(collect),
      sdk(key, "bob")
        .responses.create({
          ...ask("bob", "use the tool", {
            tools: [
              {
                type: "mcp",
                server_label: mcpId,
                headers: { "X-Api-Key": "key-of-bob" },
              },
            ],
          }),
          stream: true,
        })
        .then(collect),
    ]);
    expect(
      seen.toSorted((a, b) => (a.apiKey ?? "").localeCompare(b.apiKey ?? "")),
    ).toEqual([
      { authorization: "Bearer token-of-alice" },
      { apiKey: "key-of-bob" },
    ]);
    for (const events of replies) {
      const response = finalResponse(events);
      expect(response).toMatchObject({
        status: "completed",
        output: [
          {
            type: "mcp_call",
            name: "whoami",
            server_label: mcpId,
            status: "completed",
          },
          { type: "message", status: "completed" },
        ],
      });
      // Tool output stays with the tool's owner.
      expect(JSON.stringify(events)).not.toContain("account checked");
    }
    // What storage keeps gives the same response as the live run did.
    const live = finalResponse(replies[0]);
    expect(await alice.responses.retrieve(live.id)).toMatchObject(live);

    seen = [];
    await updateExternalApp(await manageScope(), appId, {
      name: "Reader",
      sharedMcpIds: [mcpId, "not-linked"],
      rpmLimit: 1_000,
      dailyTurnLimit: 1_000,
      maxConcurrent: 5,
    });
    await alice.responses.create(ask("alice", "use the tool"));
    expect(seen).toMatchObject([
      { authorization: `Bearer ${WORKSPACE_TOKEN}` },
    ]);
    const { sharedMcpIds } = await db.externalApp.findUniqueOrThrow({
      where: { id: appId },
    });
    expect(sharedMcpIds).toEqual([mcpId]);
    const persisted = JSON.stringify([
      await db.chatThread.findMany({
        where: { workspaceId },
        include: { messages: true, turns: true },
      }),
      await db.externalAppResponse.findMany({ where: { appId } }),
    ]);
    expect(persisted).not.toContain("token-of-alice");
    expect(persisted).not.toContain("key-of-bob");
  });

  it("skips unauthorized user MCPs by default, matches server_url, and configures policy on create", async () => {
    const scope = await manageScope();
    // Creation-time target list includes bound MCP metadata.
    const targets = await listExternalAppTargets(scope);
    const listedAssistant = targets.assistants.find(
      (t) => t.id === assistantId,
    );
    expect(listedAssistant?.mcp).toMatchObject([
      {
        id: mcpId,
        name: "Library",
        url: `${upstreamOrigin}/mcp`,
        identity: "user",
      },
    ]);

    // createExternalApp filters sharedMcpIds to linked deployments and stores requireUserMcpTokens.
    const createdId = await createExternalApp(scope, {
      name: "Configured",
      target: { kind: "assistant", id: assistantId },
      sharedMcpIds: [mcpId, mcpId, "not-linked"],
      requireUserMcpTokens: true,
    });
    const createdDetail = await getExternalApp(scope, createdId);
    expect(createdDetail?.requireUserMcpTokens).toBe(true);
    expect(createdDetail?.mcp).toMatchObject([
      { id: mcpId, url: `${upstreamOrigin}/mcp`, shared: true },
    ]);
    await deleteExternalApp(scope, createdId);

    // Default mode (requireUserMcpTokens: false) skips unshared user MCP without workspace fallback.
    const { id: skipAppId, key: skipKey } = await app({
      kind: "assistant",
      id: assistantId,
    });
    const skipClient = sdk(skipKey, "alice");
    seen = [];
    modelToolCounts = [];
    const skippedReply = await skipClient.responses.create({
      model: "default",
      input: "use the tool",
    });
    expect(skippedReply.status).toBe("completed");
    expect(seen).toEqual([]);
    expect(modelToolCounts).toEqual([0]);

    // server_url matching via OpenAI SDK with arbitrary server_label + normalized URL variant.
    const parsedOrigin = new URL(upstreamOrigin);
    const normalizedVariant = `${parsedOrigin.protocol}//${parsedOrigin.hostname.toUpperCase()}:${parsedOrigin.port}/mcp/`;
    seen = [];
    const urlMatchedReply = await skipClient.responses.create({
      model: "default",
      input: "use the tool",
      tools: [
        {
          type: "mcp",
          server_label: "library",
          server_url: normalizedVariant,
          authorization: "url-token-of-alice",
        },
      ],
    });
    expect(urlMatchedReply.status).toBe("completed");
    expect(seen).toEqual([{ authorization: "Bearer url-token-of-alice" }]);

    // server_url matching via raw HTTP POST omitting server_label entirely.
    seen = [];
    const rawRes = await responses.POST(
      new Request("http://localhost/api/openai/v1/responses", {
        method: "POST",
        headers: {
          authorization: `Bearer ${skipKey}`,
          "x-toolplane-end-user": "alice",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "default",
          input: "use the tool",
          tools: [
            {
              type: "mcp",
              server_url: `${upstreamOrigin}/mcp/`,
              headers: { "X-Api-Key": "header-token-of-alice" },
            },
          ],
        }),
      }),
      { params: Promise.resolve({}) } as never,
    );
    expect(rawRes.status).toBe(200);
    expect(seen).toEqual([{ apiKey: "header-token-of-alice" }]);

    // Multi-MCP assistant: anonymous MCP still runs when user MCP lacks a token.
    const anonMcpId = (
      await db.deployment.create({
        data: {
          workspaceId,
          source: "remote",
          sourceRef: `${upstreamOrigin}/mcp-anon`,
          name: "Public Catalog",
          installCfg: {
            transport: "streamable-http",
            allowUnsafeHttp: true,
            authType: "none",
            toolCatalog: [{ name: "whoami" }],
          },
        },
      })
    ).id;
    const dupMcpId = (
      await db.deployment.create({
        data: {
          workspaceId,
          source: "remote",
          sourceRef: `${upstreamOrigin}/mcp`,
          name: "Library Clone",
          installCfg: sealMcpEnvironment(
            {
              transport: "streamable-http",
              allowUnsafeHttp: true,
              authType: "bearer",
              bearerEnv: "MCP_TOKEN",
              requiredEnv: ["MCP_TOKEN"],
              toolCatalog: [{ name: "whoami" }],
            },
            workspaceId,
            { MCP_TOKEN: WORKSPACE_TOKEN },
          ) as Prisma.InputJsonObject,
        },
      })
    ).id;
    const localMcpId = (
      await db.deployment.create({
        data: {
          workspaceId,
          source: "npm",
          sourceRef: "fixture-local-mcp",
          name: "Local Tool",
          installCfg: {},
        },
      })
    ).id;
    const multiAssistantId = (
      await createChatAssistant(
        await testWorkspaceScope(workspaceId, ownerId, "read"),
        {
          name: "Multi MCP",
          modelProviderId: providerId,
          model: "fixture",
          mcpGrants: [{ deploymentId: mcpId }, { deploymentId: anonMcpId }],
        },
      )
    ).id;
    const dupAssistantId = (
      await createChatAssistant(
        await testWorkspaceScope(workspaceId, ownerId, "read"),
        {
          name: "Dup URL",
          modelProviderId: providerId,
          model: "fixture",
          mcpGrants: [{ deploymentId: mcpId }, { deploymentId: dupMcpId }],
        },
      )
    ).id;
    try {
      const { id: multiAppId, key: multiKey } = await app({
        kind: "assistant",
        id: multiAssistantId,
      });
      seen = [];
      modelToolCounts = [];
      const multiReply = await sdk(multiKey, "alice").responses.create({
        model: "default",
        input: "use the tool",
      });
      expect(multiReply.status).toBe("completed");
      // Only the anonymous MCP tool is exposed and invoked; workspace token is never sent.
      expect(modelToolCounts[0]).toBe(1);
      expect(seen).toEqual([{ authorization: undefined }]);
      await deleteExternalApp(scope, multiAppId);

      // Ambiguous server_url returns 400 mcp_server_ambiguous listing both connections.
      const { id: dupAppId, key: dupKey } = await app({
        kind: "assistant",
        id: dupAssistantId,
      });
      const ambiguousErr = await sdk(dupKey, "alice")
        .responses.create({
          model: "default",
          input: "hello",
          tools: [
            {
              type: "mcp",
              server_label: "dup",
              server_url: `${upstreamOrigin}/mcp`,
              authorization: "tok",
            },
          ],
        })
        .catch((error: unknown) => error);
      expect(ambiguousErr).toMatchObject({
        status: 400,
        code: "mcp_server_ambiguous",
      });
      expect(
        (
          (ambiguousErr as { error?: { mcp?: Array<{ id: string }> } }).error
            ?.mcp ?? []
        )
          .map((entry) => entry.id)
          .sort(),
      ).toEqual([mcpId, dupMcpId].sort());
      await deleteExternalApp(scope, dupAppId);

      // Agent task/session deployment filtering excludes uncredentialed user MCP and refused non-remote MCP.
      await db.agentServer.create({
        data: { agentId, deploymentId: dupMcpId, allowedToolNames: ["whoami"] },
      });
      const agentFilterAppId = await createExternalApp(scope, {
        name: "Agent Filter",
        target: { kind: "agent", id: agentId },
        sharedMcpIds: [dupMcpId],
      });
      const filterTaskId = `task-filter-${randomUUID()}`;
      const baseGrant = {
        entryPolicy: { externalAppId: agentFilterAppId },
      } as never;
      const allIds = [mcpId, anonMcpId, dupMcpId, localMcpId];
      expect(
        await externalTaskAllowedDeploymentIds(
          { id: filterTaskId, grant: baseGrant },
          allIds,
        ),
      ).toEqual([anonMcpId, dupMcpId]);

      holdTaskCredentials(
        filterTaskId,
        { [mcpId]: { authorization: "Bearer alice-agent" } },
        new Date(Date.now() + 60_000),
      );
      expect(
        await externalTaskAllowedDeploymentIds(
          { id: filterTaskId, grant: baseGrant },
          allIds,
        ),
      ).toEqual([mcpId, anonMcpId, dupMcpId]);

      // sessionExternalAllowedDeploymentIds matches when no root entry exists -> null.
      expect(
        await sessionExternalAllowedDeploymentIds(
          {
            workspaceId,
            agentId,
            agentRevisionId: "",
            conversationId: `missing-${randomUUID()}`,
          },
          allIds,
        ),
      ).toBeNull();
      await deleteExternalApp(scope, agentFilterAppId);
      await db.agentServer.deleteMany({
        where: { agentId, deploymentId: dupMcpId },
      });
    } finally {
      await deleteExternalApp(scope, skipAppId);
      await stopProcess(anonMcpId);
      await stopProcess(dupMcpId);
      await db.chatAssistant.deleteMany({
        where: { id: { in: [multiAssistantId, dupAssistantId] } },
      });
      await db.deployment.deleteMany({
        where: { id: { in: [anonMcpId, dupMcpId, localMcpId] } },
      });
    }
  });

  it("refuses what it cannot honor instead of ignoring it", async () => {
    const { key } = await app({ kind: "assistant", id: assistantId });
    const client = sdk(key, "alice");
    for (const [options, expected] of [
      [{ instructions: "Be brief" }, "unsupported_parameter"],
      [{ temperature: 0 }, "unsupported_parameter"],
      [{ store: false }, "unsupported_parameter"],
      [{ model: "gpt-5" }, "model_not_found"],
    ] as const)
      expect(
        await code(client.responses.create(ask("alice", "hello", options))),
      ).toBe(expected);
    expect(
      await code(
        client.responses.create(
          ask("alice", [
            {
              role: "user",
              content: [
                {
                  type: "input_image",
                  detail: "auto",
                  image_url: "http://127.0.0.1/a.png",
                },
              ],
            },
          ]),
        ),
      ),
    ).toBe("unsupported_parameter");
  });

  it("continues from the latest response and accepts a client's own history", async () => {
    const { key } = await app({ kind: "assistant", id: assistantId });
    const client = sdk(key, "alice");
    const first = await client.responses.create(ask("alice", "one"));
    const second = await client.responses.create(
      ask("alice", "two", { previous_response_id: first.id }),
    );
    expect(second).toMatchObject({
      conversation: first.conversation,
      previous_response_id: first.id,
    });
    expect(
      await code(
        client.responses.create(
          ask("alice", "again", { previous_response_id: first.id }),
        ),
      ),
    ).toBe("previous_response_not_latest");

    const own = await client.responses.create(
      ask("alice", [
        { role: "user", content: "my earlier question" },
        { type: "item_reference", id: first.output[0].id ?? "" },
        { role: "user", content: "and now?" },
      ]),
    );
    expect(conversationOf(own)).not.toBe(conversationOf(first));
    expect(prompts.at(-1)).toContain("User: my earlier question");
    expect(prompts.at(-1)).toContain("Assistant: First half. Second half.");
    expect(prompts.at(-1)).toContain("and now?");
  });

  it("gives the Assistant uploaded and inline files, kept apart from the console", async () => {
    const { id: appId, key } = await app({
      kind: "assistant",
      id: assistantId,
    });
    const client = sdk(key, "alice");
    const stored = objects.size;
    const upload = await client.files.create({
      file: await toFile(Buffer.from("uploaded words"), "notes.md"),
      purpose: "user_data",
    });
    expect(upload).toMatchObject({ filename: "notes.md", bytes: 14 });
    const withFiles = (user: string) =>
      ask(user, [
        {
          role: "user" as const,
          content: [
            { type: "input_text" as const, text: "read these" },
            { type: "input_file" as const, file_id: upload.id },
            {
              type: "input_file" as const,
              filename: "inline.txt",
              file_data: `data:text/plain;base64,${Buffer.from("inline words").toString("base64")}`,
            },
            {
              type: "input_file" as const,
              filename: "report.pdf",
              file_data: `data:application/pdf;base64,${pdfWithPages(["portable words"]).toString("base64")}`,
            },
            {
              type: "input_file" as const,
              filename: "report.docx",
              file_data: readFileSync("tests/fixtures/report.docx", "base64"),
            },
          ],
        },
      ]);
    const reply = await client.responses.create(withFiles("alice"));
    expect(reply.status).toBe("completed");
    expect(prompts.at(-1)).toContain("uploaded words");
    expect(prompts.at(-1)).toContain("inline words");
    expect(prompts.at(-1)).toContain("portable words");
    expect(prompts.at(-1)).toContain("blue-heron");
    // Conversations keep their own copy of an upload.
    await client.files.delete(upload.id);
    const [question] = await collectItems(client, conversationOf(reply));
    if (question.type !== "message") throw new Error("Not a message");
    const copy = question.content.find((part) => part.type === "input_file");
    expect(await (await client.files.content(copy?.file_id ?? "")).text()).toBe(
      "uploaded words",
    );
    expect(await code(client.files.delete(copy?.file_id ?? ""))).toBe(
      "file_in_use",
    );
    expect(
      await code(
        client.responses.create(
          ask("alice", [
            {
              role: "user",
              content: [
                {
                  type: "input_file",
                  filename: "archive.zip",
                  file_data: `data:application/zip;base64,${Buffer.from("PK").toString("base64")}`,
                },
              ],
            },
          ]),
        ),
      ),
    ).toBe("unsupported_file_type");
    expect(await db.externalAppConversation.count({ where: { appId } })).toBe(
      1,
    );

    await client.files.create({
      file: await toFile(Buffer.from("left behind"), "left.txt"),
      purpose: "user_data",
    });
    const listed = await listWorkspaceFiles(await manageScope(), {
      kind: "all",
      sort: "createdAt",
      limit: 100,
      cursor: null,
    });
    expect(listed?.files).toEqual([]);
    expect(await deleteExternalApp(await manageScope(), appId)).toBe(true);
    expect(objects.size).toBe(stored);
  });

  it("resumes, repeats and cancels a background response", async () => {
    const { key } = await app(
      { kind: "assistant", id: assistantId },
      { maxConcurrent: 1 },
    );
    const client = sdk(key, "alice");
    const { id: conversation } = await client.conversations.create();
    const headers = { "Idempotency-Key": randomUUID() };
    const body = ask("alice", "hold on", { conversation, background: true });
    const dropped = await client.responses.create(
      { ...body, stream: true },
      { headers },
    );
    const begun: ResponseStreamEvent[] = [];
    for await (const event of dropped) {
      begun.push(event);
      if (event.type === "response.output_text.delta") break;
    }
    const id = responseId(begun[0]);

    // Repeating the request finds the same response; another one has to wait.
    const repeated = await client.responses.create(body, { headers });
    expect(repeated).toMatchObject({ id, status: "in_progress" });
    expect(
      await code(
        client.responses.create(ask("alice", "other", { conversation })),
      ),
    ).toBe("conversation_busy");
    expect(
      await code(sdk(key, "bob").responses.create(ask("bob", "hello"))),
    ).toBe("concurrency_limited");
    expect(
      await code(
        client.responses.create({ ...body, input: "different" }, { headers }),
      ),
    ).toBe("idempotency_conflict");
    expect(heldCalls).toBe(1);

    const resumed = await client.responses.retrieve(id, {
      stream: true,
      starting_after: begun.length - 1,
    });
    for (const release of held) release();
    held = [];
    const rest = await collect(resumed);
    expect(finalResponse(rest, begun.length)).toMatchObject({
      id,
      status: "completed",
    });
    expect(deltas([...begun, ...rest])).toBe("First half. Second half.");
    // The SDK's own accumulator agrees with the numbering and item order.
    const replayed = await client.responses
      .stream({ response_id: id })
      .finalResponse();
    expect(replayed.output_text).toBe("First half. Second half.");

    const running = await client.responses.create(
      ask("alice", "hold again", { conversation, background: true }),
    );
    expect(running.status).toBe("in_progress");
    await client.responses.cancel(running.id);
    const cancelled = finalResponse(
      await collect(
        await client.responses.retrieve(running.id, { stream: true }),
      ),
    );
    expect(cancelled.status).toBe("cancelled");
  });

  it("stops a foreground response when its client goes away", async () => {
    const { key } = await app({ kind: "assistant", id: assistantId });
    const client = sdk(key, "alice");
    const stream = await client.responses.create({
      ...ask("alice", "hold on"),
      stream: true,
    });
    let id = "";
    for await (const event of stream) {
      if (event.type === "response.created") id = event.response.id;
      if (event.type === "response.output_text.delta") break;
    }
    const events = await collect(
      await client.responses.retrieve(id, { stream: true }),
    );
    expect(finalResponse(events).status).toBe("cancelled");
  });

  it("stops running turns when disabled and deletes conversations with the app", async () => {
    const { id: appId, key } = await app({
      kind: "assistant",
      id: assistantId,
    });
    const response = await sdk(key, "alice").responses.create(
      ask("alice", "hold on", { background: true }),
    );
    const stored = await db.externalAppResponse.findUniqueOrThrow({
      where: { id: response.id.slice("resp_".length) },
      include: { conversation: true },
    });
    const scope = await manageScope();
    await setExternalAppActive(scope, appId, false);
    await vi.waitFor(async () =>
      expect(
        await db.chatTurn.findUniqueOrThrow({
          where: { id: stored.turnId ?? "" },
          select: { status: true },
        }),
      ).toEqual({ status: "cancelled" }),
    );
    expect(await deleteExternalApp(scope, appId)).toBe(true);
    expect(
      await db.chatThread.count({
        where: { id: stored.conversation.chatThreadId ?? "" },
      }),
    ).toBe(0);
  });

  it("runs an Agent turn with files in and out through the same contract", async () => {
    const { id: appId, key } = await app({ kind: "agent", id: agentId });
    const client = sdk(key, "alice");
    const { id: conversation } = await client.conversations.create();
    const { conversationId } =
      await db.externalAppConversation.findUniqueOrThrow({
        where: { id: bindingId(conversation) },
      });
    if (!conversationId) throw new Error("Missing Agent conversation");
    expect(await getConversation(workspaceId, conversationId)).toBeNull();
    expect(
      (await listConversations(workspaceId, [agentId])).map((row) => row.id),
    ).not.toContain(conversationId);

    const stream = await client.responses.create({
      ...ask(
        "alice",
        [
          {
            role: "user",
            content: [
              { type: "input_text", text: "research" },
              {
                type: "input_file",
                filename: "book.pdf",
                file_data: Buffer.from("%PDF").toString("base64"),
              },
            ],
          },
        ],
        { conversation, background: true },
      ),
      stream: true,
    });
    const events: ResponseStreamEvent[] = [];
    const reading = (async () => {
      for await (const event of stream) events.push(event);
    })();
    await vi.waitFor(() => expect(events.length).toBeGreaterThan(0));
    const { turnId } = await db.externalAppResponse.findUniqueOrThrow({
      where: { id: responseId(events[0]).slice("resp_".length) },
    });
    if (!turnId) throw new Error("Missing task");
    const task = await claimTask(turnId);
    if (!task?.leaseToken) throw new Error("Missing task lease");
    // The Agent is told where its file is; the user sees only their own text.
    expect(JSON.stringify(task.request)).toMatch(
      /Attached file: book\.pdf at \/workspace\/[^"]*\/book\.pdf/,
    );
    expect(await collectItems(client, conversation)).toMatchObject([
      {
        role: "user",
        content: [
          { type: "input_text", text: "research" },
          { type: "input_file", filename: "book.pdf" },
        ],
      },
    ]);
    startTaskOutput(turnId, {});
    const call = { type: "tool", toolCallId: "call-1" } as const;
    publishTaskActivity(turnId, {
      ...call,
      status: "running",
      toolName: "mcp__s1_t1__whoami",
      deploymentId: mcpId,
    });
    publishTaskActivity(turnId, {
      ...call,
      status: "completed",
      deploymentId: mcpId,
      originalToolName: "who-am-i",
    });
    publishTaskText(turnId, "Partial answer");
    await vi.waitFor(() => expect(deltas(events)).toBe("Partial answer"));

    const deployment = await db.deployment.findUniqueOrThrow({
      where: { id: mcpId },
    });
    const session = {
      workspaceId,
      agentId,
      agentRevisionId: "",
      conversationId,
    };
    expect(await sessionEndUserHeaders(session, deployment)).toEqual({
      authorization: "Bearer token-of-alice",
    });
    await expect(
      sessionEndUserHeaders(session, {
        id: "local-tool",
        source: "npm",
        installCfg: {},
      }),
    ).rejects.toThrow("MCP_SESSION_FORBIDDEN");
    expect(
      await code(
        client.responses.create(ask("alice", "more", { conversation })),
      ),
    ).toBe("conversation_busy");

    const report = new TextEncoder().encode("the report");
    const storagePath = `objects/${randomUUID()}/report.txt`;
    objects.set(storagePath, report);
    const file = await db.a2ATaskFile.create({
      data: {
        taskId: turnId,
        workspaceId,
        sourceKey: "report",
        filename: "report.txt",
        mimeType: "text/plain",
        status: "ready",
        storagePath,
        size: report.length,
        sha256: createHash("sha256").update(report).digest("hex"),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const artifact = textArtifact("Partial answer, now complete");
    artifact.parts[0].metadata = { toolplaneFileId: file.id };
    await finishTask(
      turnId,
      task.leaseToken,
      TaskState.TASK_STATE_COMPLETED,
      undefined,
      artifact,
    );
    finishTaskOutput(turnId, "completed");
    await reading;
    const done = finalResponse(events);
    expect(deltas(events)).toBe("Partial answer, now complete");
    const [toolCall, message] = done.output;
    expect(toolCall).toMatchObject({
      type: "mcp_call",
      name: "who-am-i",
      server_label: mcpId,
      status: "completed",
    });
    if (message.type !== "message" || message.content[0].type !== "output_text")
      throw new Error("Missing reply");
    const [annotation] = message.content[0].annotations;
    if (annotation.type !== "file_path") throw new Error("Missing file");
    expect(await client.files.retrieve(annotation.file_id)).toMatchObject({
      filename: "report.txt",
      purpose: "assistants_output",
    });
    expect(await (await client.files.content(annotation.file_id)).text()).toBe(
      "the report",
    );
    expect(await code(sdk(key, "bob").files.content(annotation.file_id))).toBe(
      "file_not_found",
    );
    // The user's credentials are gone with the turn.
    await expect(sessionEndUserHeaders(session, deployment)).rejects.toThrow(
      "MCP_CREDENTIAL_REQUIRED",
    );

    // A failure has a fixed code, and a queued task stops with its app.
    const failing = await client.responses.create(
      ask("alice", "fail", { conversation, background: true }),
    );
    const failingTask = await db.externalAppResponse.findUniqueOrThrow({
      where: { id: failing.id.slice("resp_".length) },
    });
    const lease = await claimTask(failingTask.turnId ?? "");
    await finishTask(
      failingTask.turnId ?? "",
      lease?.leaseToken ?? "",
      TaskState.TASK_STATE_FAILED,
      "PI_SDK_MODEL_FAILED",
    );
    expect(await client.responses.retrieve(failing.id)).toMatchObject({
      status: "failed",
      error: { code: "PI_SDK_MODEL_FAILED" },
    });
    const queued = await client.responses.create(
      ask("alice", "later", { conversation, background: true }),
    );
    const queuedTask = await db.externalAppResponse.findUniqueOrThrow({
      where: { id: queued.id.slice("resp_".length) },
    });
    await db.externalApp.update({
      where: { id: appId },
      data: { status: "disabled" },
    });
    await expect(claimTask(queuedTask.turnId ?? "")).rejects.toThrow();
  });

  it("serves anonymous website widgets with isolation, quotas, and kill switches", async () => {
    const scope = await manageScope();
    const base = "http://localhost:3007";
    const embedReq = (
      path: string,
      init: {
        method?: string;
        token?: string;
        body?: unknown;
        headers?: Record<string, string>;
      } = {},
    ) => {
      const method = init.method ?? "GET";
      return new Request(`${base}${path}`, {
        method,
        headers: {
          host: "localhost:3007",
          ...(method !== "GET" ? { origin: base } : {}),
          ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
          ...(init.body !== undefined
            ? { "content-type": "application/json" }
            : {}),
          ...init.headers,
        },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
    };

    const readSse = async (response: Response) => {
      const text = await response.text();
      return text.split("\n\n").flatMap((frame) =>
        frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => {
            const payload = line.slice(5).trim();
            return payload ? JSON.parse(payload) : null;
          })
          .filter(Boolean),
      ) as ResponseStreamEvent[];
    };

    // 1. Assistant widget with zero server keys and unshared user MCP.
    const asstAppId = await createExternalApp(scope, {
      name: "Public Help",
      target: { kind: "assistant", id: assistantId },
    });
    await updateExternalAppWidget(scope, asstAppId, {
      enabled: true,
      allowedOrigins: ["https://docs.example.com"],
      visitorRpm: 10,
      visitorDaily: 1,
      maxConcurrent: 2,
      config: {
        title: "Docs Helper",
        welcomeMessage: "Ask anything",
        placeholder: "",
        starterPrompts: ["Hello"],
        accentColor: "#2563eb",
        position: "bottom-right",
        theme: "auto",
      },
    });
    const detail = await getExternalApp(scope, asstAppId);
    const publicId = detail?.widget.publicId;
    if (!publicId) throw new Error("Expected widget publicId");

    // Cross-origin session minting is refused.
    const crossOrigin = await embedSessionRoute.POST(
      embedReq(`/api/embed/apps/${publicId}/session`, {
        method: "POST",
        headers: { origin: "https://evil.example.com" },
      }),
      { params: Promise.resolve({ publicId }) },
    );
    expect(crossOrigin.status).toBe(403);

    // Console cookies alone never authenticate widget endpoints.
    const cookieOnly = await embedResponsesRoute.POST(
      embedReq(`/api/embed/apps/${publicId}/responses`, {
        method: "POST",
        headers: { cookie: "mcp_session=fake-console-cookie" },
        body: { input: "hello" },
      }),
      { params: Promise.resolve({ publicId }) },
    );
    expect(cookieOnly.status).toBe(401);

    // Mint two isolated visitor sessions.
    const sessionARes = await embedSessionRoute.POST(
      embedReq(`/api/embed/apps/${publicId}/session`, { method: "POST" }),
      { params: Promise.resolve({ publicId }) },
    );
    expect(sessionARes.status).toBe(200);
    const { token: tokenA } = (await sessionARes.json()) as { token: string };

    const sessionBRes = await embedSessionRoute.POST(
      embedReq(`/api/embed/apps/${publicId}/session`, { method: "POST" }),
      { params: Promise.resolve({ publicId }) },
    );
    expect(sessionBRes.status).toBe(200);
    const { token: tokenB } = (await sessionBRes.json()) as { token: string };

    // Default (requireUserMcpTokens: false): unshared user MCP is skipped cleanly without workspace fallback.
    seen = [];
    const skippedWidgetRes = await embedResponsesRoute.POST(
      embedReq(`/api/embed/apps/${publicId}/responses`, {
        method: "POST",
        token: tokenA,
        body: { input: "use the tool" },
      }),
      { params: Promise.resolve({ publicId }) },
    );
    expect(skippedWidgetRes.status).toBe(200);
    expect(finalResponse(await readSse(skippedWidgetRes)).status).toBe(
      "completed",
    );
    expect(seen).toEqual([]);

    // Strict mode (requireUserMcpTokens: true): unshared user MCP is rejected upfront.
    await updateExternalApp(scope, asstAppId, {
      name: "Public Help",
      sharedMcpIds: [],
      requireUserMcpTokens: true,
      rpmLimit: 100,
      dailyTurnLimit: 10,
      maxConcurrent: 5,
    });
    const unsharedRes = await embedResponsesRoute.POST(
      embedReq(`/api/embed/apps/${publicId}/responses`, {
        method: "POST",
        token: tokenA,
        body: { input: "hi" },
      }),
      { params: Promise.resolve({ publicId }) },
    );
    expect(unsharedRes.status).toBe(400);
    expect(
      ((await unsharedRes.json()) as { error: { code: string } }).error.code,
    ).toBe("mcp_token_required");

    // Reset daily limit usage from the skipped smoke turn above before quota assertions.
    await db.agentApiUsageBucket.deleteMany({
      where: {
        key: {
          in: [`external-app:${asstAppId}:turns`],
        },
      },
    });
    await db.agentApiUsageBucket.deleteMany({
      where: {
        key: { startsWith: `external-app-widget:${asstAppId}:` },
      },
    });

    // Reject tools and files fields on widget endpoint.
    const toolsRejected = await embedResponsesRoute.POST(
      embedReq(`/api/embed/apps/${publicId}/responses`, {
        method: "POST",
        token: tokenA,
        body: { input: "hi", tools: asUser("alice") },
      }),
      { params: Promise.resolve({ publicId }) },
    );
    expect(toolsRejected.status).toBe(400);

    // Share the MCP so anonymous visitors can use it.
    await updateExternalApp(scope, asstAppId, {
      name: "Public Help",
      sharedMcpIds: [mcpId],
      requireUserMcpTokens: false,
      rpmLimit: 100,
      dailyTurnLimit: 10,
      maxConcurrent: 5,
    });
    const serverKey = await createExternalAppKey(scope, asstAppId, "srv");
    if (!serverKey) throw new Error("Missing server key");

    // Visitor A streams a response and restores history.
    seen = [];
    const replyARes = await embedResponsesRoute.POST(
      embedReq(`/api/embed/apps/${publicId}/responses`, {
        method: "POST",
        token: tokenA,
        body: { input: "Hello widget" },
      }),
      { params: Promise.resolve({ publicId }) },
    );
    expect(replyARes.status).toBe(200);
    const eventsA = await readSse(replyARes);
    const doneA = finalResponse(eventsA);
    expect(doneA.status).toBe("completed");
    const convIdA = doneA.conversation?.id;
    if (!convIdA) throw new Error("Missing conversation id");

    const itemsA = await embedItemsRoute.GET(
      embedReq(`/api/embed/apps/${publicId}/conversations/${convIdA}/items`, {
        token: tokenA,
      }),
      { params: Promise.resolve({ publicId, conversationId: convIdA }) },
    );
    expect(itemsA.status).toBe(200);
    expect(
      ((await itemsA.json()) as { items: unknown[] }).items.length,
    ).toBeGreaterThanOrEqual(2);

    // Visitor B cannot read Visitor A's conversation.
    const crossVisitor = await embedItemsRoute.GET(
      embedReq(`/api/embed/apps/${publicId}/conversations/${convIdA}/items`, {
        token: tokenB,
      }),
      { params: Promise.resolve({ publicId, conversationId: convIdA }) },
    );
    expect(crossVisitor.status).toBe(404);

    // Visitor A hits their daily limit (1), while app daily turn count stays available for Visitor B.
    const limitedA = await embedResponsesRoute.POST(
      embedReq(`/api/embed/apps/${publicId}/responses`, {
        method: "POST",
        token: tokenA,
        body: { input: "Second try", conversation: convIdA },
      }),
      { params: Promise.resolve({ publicId }) },
    );
    expect(limitedA.status).toBe(429);

    const appTurnsBucket = await db.agentApiUsageBucket.findFirst({
      where: { key: `external-app:${asstAppId}:turns` },
    });
    expect(appTurnsBucket?.count).toBe(1);

    const replyBRes = await embedResponsesRoute.POST(
      embedReq(`/api/embed/apps/${publicId}/responses`, {
        method: "POST",
        token: tokenB,
        body: { input: "Hello from B" },
      }),
      { params: Promise.resolve({ publicId }) },
    );
    expect(replyBRes.status).toBe(200);
    expect(finalResponse(await readSse(replyBRes)).status).toBe("completed");

    // Rotate widget ID invalidates old token; server key keeps working.
    const nextPublicId = await rotateExternalAppWidgetId(scope, asstAppId);
    expect(nextPublicId).toBeTruthy();
    expect(nextPublicId).not.toBe(publicId);
    const afterRotate = await embedItemsRoute.GET(
      embedReq(`/api/embed/apps/${publicId}/conversations/${convIdA}/items`, {
        token: tokenA,
      }),
      { params: Promise.resolve({ publicId, conversationId: convIdA }) },
    );
    expect(afterRotate.status).toBe(404);

    // Disabling widget keeps server API alive.
    await updateExternalAppWidget(scope, asstAppId, {
      enabled: false,
      allowedOrigins: ["https://docs.example.com"],
      visitorRpm: 10,
      visitorDaily: 1,
      maxConcurrent: 2,
      config: detail.widget.config,
    });
    const serverStillWorks = await sdk(serverKey, "bob").responses.create({
      model: "default",
      input: "Still works",
    });
    expect(serverStillWorks.status).toBe("completed");

    // 2. Agent widget guardrails and mocked turn settlement.
    const agentAppId = await createExternalApp(scope, {
      name: "Public Agent",
      target: { kind: "agent", id: agentId },
    });
    await updateExternalApp(scope, agentAppId, {
      name: "Public Agent",
      sharedMcpIds: [mcpId],
      rpmLimit: 100,
      dailyTurnLimit: 100,
      maxConcurrent: 5,
    });
    await expect(
      updateExternalAppWidget(scope, agentAppId, {
        enabled: true,
        allowedOrigins: ["https://agent.example.com"],
        visitorRpm: 10,
        visitorDaily: 10,
        maxConcurrent: 2,
        config: detail.widget.config,
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await expect(
      updateExternalAppWidget(scope, agentAppId, {
        enabled: true,
        allowedOrigins: ["https://agent.example.com"],
        visitorRpm: 10,
        visitorDaily: 10,
        maxConcurrent: 3,
        config: detail.widget.config,
        confirmPublicAgent: true,
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    await updateExternalAppWidget(scope, agentAppId, {
      enabled: true,
      allowedOrigins: ["https://agent.example.com"],
      visitorRpm: 10,
      visitorDaily: 10,
      maxConcurrent: 2,
      config: detail.widget.config,
      confirmPublicAgent: true,
    });
    const agentPublicId = (await getExternalApp(scope, agentAppId))?.widget
      .publicId;
    if (!agentPublicId) throw new Error("Missing agent widget publicId");

    const agentSession = await embedSessionRoute.POST(
      embedReq(`/api/embed/apps/${agentPublicId}/session`, { method: "POST" }),
      { params: Promise.resolve({ publicId: agentPublicId }) },
    );
    const { token: agentToken } = (await agentSession.json()) as {
      token: string;
    };
    const agentReply = await embedResponsesRoute.POST(
      embedReq(`/api/embed/apps/${agentPublicId}/responses`, {
        method: "POST",
        token: agentToken,
        body: { input: "Run agent widget" },
      }),
      { params: Promise.resolve({ publicId: agentPublicId }) },
    );
    expect(agentReply.status).toBe(200);
    const reader = agentReply.body?.getReader();
    const decoder = new TextDecoder();
    let streamed = "";
    const agentTurn = await vi.waitFor(async () => {
      const row = await db.externalAppResponse.findFirst({
        where: { appId: agentAppId, turnId: { not: null } },
      });
      if (!row?.turnId) throw new Error("Waiting for agent turn");
      return row;
    });
    const task = await claimTask(agentTurn.turnId ?? "");
    if (!task?.leaseToken) throw new Error("Expected agent task");
    startTaskOutput(agentTurn.turnId ?? "");
    publishTaskText(agentTurn.turnId ?? "", "Agent widget answer");
    await finishTask(
      agentTurn.turnId ?? "",
      task.leaseToken,
      TaskState.TASK_STATE_COMPLETED,
      undefined,
      textArtifact("Agent widget answer"),
    );
    finishTaskOutput(agentTurn.turnId ?? "", "completed");
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        streamed += decoder.decode(value, { stream: true });
      }
    }
    expect(streamed).toContain("Agent widget answer");
    expect(streamed).toContain("response.completed");

    // Cancel route smoke check (unknown response returns 404 while app is active).
    expect(
      (
        await embedCancelRoute.POST(
          embedReq(
            `/api/embed/apps/${agentPublicId}/responses/resp_missing/cancel`,
            {
              method: "POST",
              token: agentToken,
            },
          ),
          {
            params: Promise.resolve({
              publicId: agentPublicId,
              responseId: "resp_missing",
            }),
          },
        )
      ).status,
    ).toBe(404);

    // Deleting app cleans up widget conversations.
    expect(
      await db.externalAppConversation.count({ where: { appId: asstAppId } }),
    ).toBeGreaterThan(0);
    expect(await deleteExternalApp(scope, asstAppId)).toBe(true);
    expect(
      await db.externalAppConversation.count({ where: { appId: asstAppId } }),
    ).toBe(0);
    expect(await deleteExternalApp(scope, agentAppId)).toBe(true);
  });

  it("lets workspace managers observe external conversations read-only while blocking ordinary members and mutations", async () => {
    const scope = await testWorkspaceScope(workspaceId, ownerId, "agents");
    const memberUser = await db.user.create({
      data: {
        email: `member-${randomUUID()}@example.test`,
        passwordHash: "hash",
        name: "Read-only member",
      },
    });
    await db.membership.create({
      data: { workspaceId, userId: memberUser.id, role: "member" },
    });
    const memberScope = await resolveWorkspaceScope(
      { id: workspaceId },
      memberUser.id,
    );
    if (!memberScope) throw new Error("Expected member scope");
    const ownerToken = (await createApiToken(ownerId, "owner-ext-view")).token;
    const memberToken = (await createApiToken(memberUser.id, "member-ext-view"))
      .token;

    const { id: asstAppId, key: asstKey } = await app(
      { kind: "assistant", id: assistantId },
      { name: "Docs Helper" },
    );
    const { id: agentAppId, key: agentKey } = await app(
      { kind: "agent", id: agentId },
      { name: "Support Agent" },
    );

    const asstClient = sdk(asstKey, "alice");
    const agentClient = sdk(agentKey, "bob");
    const asstReply = await asstClient.responses.create(
      ask("alice", "External assistant question"),
    );
    const asstConvId = conversationOf(asstReply);
    const asstBinding = await db.externalAppConversation.findUniqueOrThrow({
      where: { id: bindingId(asstConvId) },
    });
    const threadId = asstBinding.chatThreadId ?? "";
    expect(threadId).not.toBe("");

    // Assistant external thread: owner with agents permission can read-only observe.
    expect(await getChatThreadForUser(ownerId, threadId)).toBeNull();
    const ownerAssistants = await listChatAssistantsForWorkspace(scope, {
      includeExternal: true,
    });
    const ownerListed = ownerAssistants
      .flatMap((entry) => entry.threads)
      .find((entry) => entry.id === threadId);
    expect(ownerListed?.externalConversation).toMatchObject({
      appId: asstAppId,
      widgetPublicId: null,
      app: { id: asstAppId, name: "Docs Helper" },
    });
    expect(
      (
        await getChatThreadForWorkspace(scope, assistantId, threadId, {
          includeExternal: true,
        })
      )?.externalConversation?.app.name,
    ).toBe("Docs Helper");

    // Ordinary member (no agents permission) must never see it.
    const memberAssistants = await listChatAssistantsForWorkspace(memberScope, {
      includeExternal: true,
    });
    expect(
      memberAssistants
        .flatMap((entry) => entry.threads)
        .some((entry) => entry.id === threadId),
    ).toBe(false);
    expect(
      await getChatThreadForWorkspace(memberScope, assistantId, threadId, {
        includeExternal: true,
      }),
    ).toBeNull();

    // Pending external turn shows in runningThreadIds only for managers.
    const fakePendingTurn = await db.chatTurn.create({
      data: {
        threadId,
        actorUserId: ownerId,
        idempotencyKey: `pending-${randomUUID()}`,
        requestHash: `hash-${randomUUID()}`,
        status: "pending",
        leaseToken: `lease-${randomUUID()}`,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    try {
      expect(
        await listRunningChatThreadIds(scope, { includeExternal: true }),
      ).toContain(threadId);
      expect(await listRunningChatThreadIds(scope)).not.toContain(threadId);
      expect(
        await listRunningChatThreadIds(memberScope, { includeExternal: true }),
      ).not.toContain(threadId);
    } finally {
      await db.chatTurn.delete({ where: { id: fakePendingTurn.id } });
    }

    const threadReq = (token: string, path: string, init?: RequestInit) =>
      new Request(`http://localhost${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${token}`,
          ...(init?.body ? { "content-type": "application/json" } : {}),
          ...init?.headers,
        },
      });
    expect(
      (
        await chatThreadRoute.GET(
          threadReq(ownerToken, `/api/v1/chat/threads/${threadId}`),
          { params: Promise.resolve({ threadId }) },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await chatThreadRoute.GET(
          threadReq(memberToken, `/api/v1/chat/threads/${threadId}`),
          { params: Promise.resolve({ threadId }) },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await chatStreamRoute.GET(
          threadReq(
            ownerToken,
            `/api/v1/chat/threads/${threadId}/turns/stream?state=1`,
          ),
          { params: Promise.resolve({ threadId }) },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await chatStreamRoute.GET(
          threadReq(
            memberToken,
            `/api/v1/chat/threads/${threadId}/turns/stream?state=1`,
          ),
          { params: Promise.resolve({ threadId }) },
        )
      ).status,
    ).toBe(404);

    // Every console mutation rejects external threads even for the owner.
    expect(
      (
        await chatThreadRoute.PATCH(
          threadReq(ownerToken, `/api/v1/chat/threads/${threadId}`, {
            method: "PATCH",
            body: JSON.stringify({ title: "Hijacked title" }),
          }),
          { params: Promise.resolve({ threadId }) },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await chatThreadRoute.DELETE(
          threadReq(ownerToken, `/api/v1/chat/threads/${threadId}`, {
            method: "DELETE",
          }),
          { params: Promise.resolve({ threadId }) },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await chatTurnsRoute.POST(
          threadReq(ownerToken, `/api/v1/chat/threads/${threadId}/turns`, {
            method: "POST",
            body: JSON.stringify({
              idempotencyKey: `k-${randomUUID()}`,
              messages: [
                {
                  id: randomUUID(),
                  role: "user",
                  parts: [{ type: "text", text: "nope" }],
                },
              ],
            }),
          }),
          { params: Promise.resolve({ threadId }) },
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await chatTurnsRoute.DELETE(
          threadReq(ownerToken, `/api/v1/chat/threads/${threadId}/turns`, {
            method: "DELETE",
            body: JSON.stringify({ turnId: "missing" }),
          }),
          { params: Promise.resolve({ threadId }) },
        )
      ).status,
    ).toBe(404);
    await expect(
      previewChatThreadRevisionUpgrade(ownerId, threadId, 1),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      upgradeChatThreadRevision(ownerId, threadId, 1),
    ).rejects.toMatchObject({ status: 404 });

    // External App API can still delete its own thread.
    expect(await asstClient.conversations.delete(asstConvId)).toMatchObject({
      deleted: true,
    });
    expect(await db.chatThread.count({ where: { id: threadId } })).toBe(0);

    // Agent external conversation: create & settle one turn.
    const agentStream = await agentClient.responses.create({
      ...ask("bob", "External agent question"),
      stream: true,
    });
    const agentTurnRow = await vi.waitFor(async () => {
      const row = await db.externalAppResponse.findFirst({
        where: { appId: agentAppId, turnId: { not: null } },
      });
      if (!row?.turnId) throw new Error("Waiting for agent turn");
      return row;
    });
    const agentTask = await claimTask(agentTurnRow.turnId ?? "");
    if (!agentTask?.leaseToken) throw new Error("Expected agent task");
    startTaskOutput(agentTurnRow.turnId ?? "");
    publishTaskText(agentTurnRow.turnId ?? "", "External agent reply");
    await finishTask(
      agentTurnRow.turnId ?? "",
      agentTask.leaseToken,
      TaskState.TASK_STATE_COMPLETED,
      undefined,
      textArtifact("External agent reply"),
    );
    finishTaskOutput(agentTurnRow.turnId ?? "", "completed");
    for await (const _event of agentStream) {
      // Drain stream until completion.
    }
    const agentConvBinding = await db.externalAppConversation.findUniqueOrThrow(
      {
        where: { id: agentTurnRow.conversationId },
      },
    );
    const agentConvId = agentConvBinding.conversationId ?? "";
    expect(agentConvId).not.toBe("");

    expect(
      (await listConversations(workspaceId, [agentId])).some(
        (entry) => entry.id === agentConvId,
      ),
    ).toBe(false);
    const listedAgentConv = (
      await listConversations(workspaceId, [agentId], {
        includeExternal: true,
      })
    ).find((entry) => entry.id === agentConvId);
    expect(listedAgentConv).toMatchObject({
      readOnly: true,
      externalApp: { id: agentAppId, name: "Support Agent", via: "api" },
    });
    expect(await getConversation(agentConvId, workspaceId)).toBeNull();
    const detailAgentConv = await getConversation(agentConvId, workspaceId, {
      includeExternal: true,
    });
    expect(detailAgentConv).toMatchObject({
      readOnly: true,
      boundSandbox: null,
      externalApp: { id: agentAppId, name: "Support Agent", via: "api" },
    });

    // Live output SSE endpoint: owner gets 200, ordinary member gets 404.
    const observeWithSession = async (userId: string) => {
      const secret = process.env.AUTH_SECRET ?? "";
      const token = await new SignJWT({ sub: userId, sv: 0 })
        .setProtectedHeader({ alg: "HS256" })
        .setExpirationTime("5m")
        .sign(new TextEncoder().encode(secret));
      const url = new URL(
        `/api/v1/agents/${agentId}/conversations/${agentConvId}/events`,
        "http://localhost",
      );
      const req = new NextRequest(url, {
        headers: {
          cookie: `mcp_session=${token}`,
          origin: "http://localhost",
          "sec-fetch-site": "same-origin",
        },
      });
      const unit = createRequestStoreForAPI(
        req,
        url,
        { tags: [], expirationsByCacheKind: new Map() },
        undefined,
        undefined,
      );
      const work = createWorkStore({
        page: "/api/v1/agents/[agentId]/conversations/[conversationId]/events",
        buildId: "test",
        deploymentId: "test",
        previouslyRevalidatedTags: [],
        renderOpts: {
          supportsDynamicResponse: true,
          cacheComponents: false,
          experimental: { authInterrupts: false },
          waitUntil: undefined,
          onClose: () => {},
          onAfterTaskError: undefined,
        },
      });
      return workAsyncStorage.run(work, () =>
        workUnitAsyncStorage.run(unit, () =>
          handleConversationOutputEvents(req, agentId, agentConvId),
        ),
      );
    };
    const ownerEvents = await observeWithSession(ownerId);
    expect(ownerEvents.status).toBe(200);
    await ownerEvents.body?.cancel();
    const memberEvents = await observeWithSession(memberUser.id);
    expect(memberEvents.status).toBe(404);

    // Every console mutation rejects Agent external conversations.
    expect(
      await renameConsoleConversation(
        workspaceId,
        agentId,
        agentConvId,
        "Hijacked",
      ),
    ).toBe(false);
    expect(
      await deleteConsoleConversation(workspaceId, agentId, agentConvId),
    ).toBe(false);
    expect(
      await generateConsoleConversationTitle(
        workspaceId,
        agentId,
        agentConvId,
        true,
      ),
    ).toBeNull();
    expect(
      (
        await agentChatRoute.POST(
          threadReq(ownerToken, `/api/v1/agents/${agentId}/chat`, {
            method: "POST",
            body: JSON.stringify({
              conversationId: agentConvId,
              messages: [
                {
                  id: randomUUID(),
                  role: "user",
                  parts: [{ type: "text", text: "nope" }],
                },
              ],
            }),
          }),
          { params: Promise.resolve({ agentId }) },
        )
      ).status,
    ).toBe(404);

    // External App API can still delete its own Agent conversation.
    expect(
      await agentClient.conversations.delete(publicConvId(agentConvBinding.id)),
    ).toMatchObject({ deleted: true });
    expect(await db.conversation.count({ where: { id: agentConvId } })).toBe(0);

    await deleteExternalApp(scope, asstAppId);
    await deleteExternalApp(scope, agentAppId);
    await db.apiToken.deleteMany({
      where: { userId: { in: [ownerId, memberUser.id] } },
    });
    await db.membership.deleteMany({
      where: { workspaceId, userId: memberUser.id },
    });
    await db.user.delete({ where: { id: memberUser.id } });
  });

  it("persists assistant webSearchEnabled on revisions and inherits it in external apps and console turns", async () => {
    const scope = await manageScope();
    const searchAssistant = await createChatAssistant(scope, {
      name: `Web Search Assistant ${stamp}`,
      modelProviderId: providerId,
      model: "fixture-model",
      maxSteps: 4,
    });
    expect(searchAssistant.webSearchEnabled).toBe(false);
    const oldThread = await createChatThread(ownerId, searchAssistant.id, {});

    const { id: appId, key } = await app(
      { kind: "assistant", id: searchAssistant.id },
      { name: "Search App" },
    );
    const client = sdk(key, "alice");
    try {
      // Disabled by default: external app turns must not expose web_search.
      modelToolNames = [];
      await client.responses.create(
        ask("alice", "no search yet", { tools: [] }),
      );
      expect(modelToolNames.at(-1)).not.toContain("web_search");

      // Enabling webSearchEnabled publishes a new revision with builtinTools diff.
      const updated = await updateChatAssistant(ownerId, searchAssistant.id, {
        expectedRevision: searchAssistant.currentRevisionVersion,
        webSearchEnabled: true,
      });
      expect(updated.webSearchEnabled).toBe(true);
      expect(updated.currentRevisionVersion).toBe(
        searchAssistant.currentRevisionVersion + 1,
      );

      const preview = await previewChatThreadRevisionUpgrade(
        ownerId,
        oldThread.id,
        updated.currentRevisionVersion,
      );
      expect(preview.changedFields).toContain("builtinTools");
      expect(preview.grantsNewPermissions).toBe(true);

      // Copy preserves webSearchEnabled.
      const copied = await copyChatAssistant(ownerId, searchAssistant.id, {
        name: `Web Search Copy ${stamp}`,
        expectedRevision: updated.currentRevisionVersion,
        mcpGrants: [],
      });
      expect(copied.webSearchEnabled).toBe(true);
      await db.chatAssistant.delete({ where: { id: copied.id } });

      // New External App API turn inherits web_search from the current revision.
      modelToolNames = [];
      await client.responses.create(
        ask("bob", "search via api", { tools: [] }),
      );
      expect(modelToolNames.at(-1)).toContain("web_search");

      // Widget turn on the same Assistant also inherits web_search.
      const widgetDetail = await getExternalApp(scope, appId);
      if (!widgetDetail) throw new Error("Missing app detail");
      await updateExternalAppWidget(scope, appId, {
        enabled: true,
        allowedOrigins: ["https://search.example.com"],
        visitorRpm: 10,
        visitorDaily: 10,
        maxConcurrent: 2,
        config: widgetDetail.widget.config,
      });
      const publicId = (await getExternalApp(scope, appId))?.widget.publicId;
      if (!publicId) throw new Error("Missing widget publicId");
      const base = "http://localhost:3007";
      const sessionRes = await embedSessionRoute.POST(
        new Request(`${base}/api/embed/apps/${publicId}/session`, {
          method: "POST",
          headers: { host: "localhost:3007", origin: base },
        }),
        { params: Promise.resolve({ publicId }) },
      );
      expect(sessionRes.status).toBe(200);
      const { token } = (await sessionRes.json()) as { token: string };
      modelToolNames = [];
      const widgetRes = await embedResponsesRoute.POST(
        new Request(`${base}/api/embed/apps/${publicId}/responses`, {
          method: "POST",
          headers: {
            host: "localhost:3007",
            origin: base,
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ input: "search via widget" }),
        }),
        { params: Promise.resolve({ publicId }) },
      );
      expect(widgetRes.status).toBe(200);
      await widgetRes.text();
      expect(modelToolNames.at(-1)).toContain("web_search");

      // Console runChatTurn inherits true when omitted, and honors explicit false.
      const newConsoleThread = await createChatThread(
        ownerId,
        searchAssistant.id,
        {},
      );
      const drainTurn = async (explicitWebSearch?: boolean) => {
        const output = await runChatTurn(scope, newConsoleThread.id, {
          idempotencyKey: randomUUID(),
          trigger: "submit-message",
          ...(explicitWebSearch !== undefined
            ? { webSearchEnabled: explicitWebSearch }
            : {}),
          messages: [
            {
              id: randomUUID(),
              role: "user",
              parts: [{ type: "text", text: "console turn" }],
            },
          ],
        });
        if (!output) throw new Error("Expected chat run output");
        const reader = output.stream.getReader();
        while (!(await reader.read()).done) {
          // drain until turn settles
        }
      };
      modelToolNames = [];
      await drainTurn();
      expect(modelToolNames.at(-1)).toContain("web_search");

      modelToolNames = [];
      await drainTurn(false);
      expect(modelToolNames.at(-1)).not.toContain("web_search");
    } finally {
      await deleteExternalApp(scope, appId);
      await db.chatAssistant.delete({ where: { id: searchAssistant.id } });
    }
  });
});

function publicConvId(binding: string) {
  return `conv_${binding}`;
}

async function collectItems(client: OpenAI, conversation: string) {
  const items = [];
  for await (const item of client.conversations.items.list(conversation, {
    order: "asc",
    limit: 1,
  }))
    items.push(item);
  return items;
}
