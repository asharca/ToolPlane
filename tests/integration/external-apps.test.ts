// @vitest-environment node
import { randomUUID } from "node:crypto";
import { once } from "node:events";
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
import { GET as APP } from "@/app/api/v1/external/route";
import {
  GET as LIST,
  POST as CREATE,
} from "@/app/api/v1/external/conversations/route";
import {
  DELETE as REMOVE,
  GET as READ,
} from "@/app/api/v1/external/conversations/[conversationId]/route";
import { POST as TURN } from "@/app/api/v1/external/conversations/[conversationId]/turns/route";
import { GET as EVENTS } from "@/app/api/v1/external/conversations/[conversationId]/turns/[turnId]/events/route";
import { POST as CANCEL } from "@/app/api/v1/external/conversations/[conversationId]/turns/[turnId]/cancel/route";
import { claimTask, finishTask } from "@/lib/a2a/store";
import { getConversation, listConversations } from "@/lib/agents/queries";
import {
  finishTaskOutput,
  publishTaskText,
  startTaskOutput,
} from "@/lib/agents/execution/live-output";
import type * as SandboxRuntimeModule from "@/lib/agents/sandbox-runtime";
import { createChatAssistant } from "@/lib/chat/assistants";
import { getChatThreadForUser } from "@/lib/chat/threads";
import { db } from "@/lib/db";
import { sessionEndUserAuthorization } from "@/lib/external-apps/mcp-identity";
import {
  createExternalApp,
  createExternalAppKey,
  deleteExternalApp,
  revokeExternalAppKey,
  setExternalAppActive,
  updateExternalApp,
} from "@/lib/external-apps/service";
import { sealMcpEnvironment } from "@/lib/process/mcp-credentials";
import { stopProcess } from "@/lib/process/supervisor";
import { isPrivateRemoteMcpIp } from "../../scripts/remote-mcp-private-hosts.mjs";
import { publishFixtureAgentRevision } from "./agent-revision-fixture";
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

const stamp = randomUUID().slice(0, 8);
const WORKSPACE_TOKEN = `workspace-${randomUUID()}`;
let ownerId = "";
let outsiderId = "";
let workspaceId = "";
let assistantId = "";
let agentId = "";
let mcpId = "";
let held: Array<() => void> = [];
let heldCalls = 0;
/** What the remote MCP server saw on each tool call. */
let seen: Array<{ authorization?: string; workspaceHeader?: string }> = [];

async function readJson(req: IncomingMessage) {
  const body: Buffer[] = [];
  for await (const chunk of req) body.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(body).toString() || "null");
}

/** One server for both the model and the remote MCP connection. */
const upstream = createServer((req, res) => {
  void (req.url === "/mcp" ? serveMcp(req, res) : serveModel(req, res));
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
  if (message.method === "tools/call") seen.push({ authorization });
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
  if (last.role !== "tool" && prompt.includes("use the tool")) {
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
  settings: { sharedMcpIds?: string[]; maxConcurrent?: number } = {},
) {
  const scope = await manageScope();
  const id = await createExternalApp(scope, { name: "Reader", target });
  await updateExternalApp(scope, id, {
    name: "Reader",
    sharedMcpIds: settings.sharedMcpIds ?? [],
    rpmLimit: 1_000,
    dailyTurnLimit: 1_000,
    maxConcurrent: settings.maxConcurrent ?? 5,
  });
  const key = await createExternalAppKey(scope, id, "server");
  if (!key) throw new Error("Missing app key");
  return { id, key };
}

function request(
  key: string,
  user: string | null,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return new Request("http://localhost/api/v1/external", {
    ...(body === undefined
      ? {}
      : { method: "POST", body: JSON.stringify(body) }),
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      ...(user ? { "x-toolplane-end-user": user } : {}),
      ...headers,
    },
  });
}
const conversationParams = (conversationId: string) => ({
  params: Promise.resolve({ conversationId }),
});
const turnParams = (conversationId: string, turnId: string) => ({
  params: Promise.resolve({ conversationId, turnId }),
});

async function conversation(key: string, user: string): Promise<string> {
  const response = await CREATE(request(key, user, {}), undefined);
  expect(response.status).toBe(201);
  return (await response.json()).id;
}

function turn(
  key: string,
  user: string,
  conversationId: string,
  input: string,
  options: Record<string, unknown> = {},
) {
  return TURN(
    request(key, user, {
      input,
      idempotency_key: randomUUID(),
      mcp_tokens: { [mcpId]: `token-of-${user}` },
      ...options,
    }),
    conversationParams(conversationId),
  );
}

type Frame = { event: string; data: Record<string, unknown> };
async function* frames(response: Response): AsyncGenerator<Frame> {
  if (!response.body) throw new Error("Missing event stream");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let end = buffer.indexOf("\n\n");
      while (end >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const event = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (event && data) yield { event, data: JSON.parse(data) };
        end = buffer.indexOf("\n\n");
      }
    }
  } finally {
    await reader.cancel();
  }
}
async function collect(response: Response): Promise<Frame[]> {
  const all: Frame[] = [];
  for await (const frame of frames(response)) all.push(frame);
  return all;
}
/** Applies text events the way a client is documented to. */
function assembled(all: Frame[]): string {
  let text = "";
  for (const { event, data } of all)
    if (event === "text")
      text = text.slice(0, data.offset as number) + (data.text as string);
  return text;
}
const code = async (response: Response) => (await response.json()).error.code;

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
});

afterAll(async () => {
  for (const release of held) release();
  if (mcpId) await stopProcess(mcpId);
  if (workspaceId) {
    await db.externalAppConversation.deleteMany({
      where: { app: { workspaceId } },
    });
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
    const info = await APP(request(key, null), undefined);
    expect(await info.json()).toEqual({
      id,
      name: "Reader",
      target: "assistant",
      mcp: [{ id: mcpId, name: "Library", identity: "user" }],
    });
    const stored = await db.externalAppKey.findFirstOrThrow({
      where: { appId: id },
    });
    expect(JSON.stringify(stored)).not.toContain(key);

    const browser = request(key, null, undefined, {
      origin: "http://localhost",
    });
    expect((await APP(browser, undefined)).status).toBe(401);
    expect((await LIST(request(key, null), undefined)).status).toBe(400);

    const scope = await manageScope();
    await setExternalAppActive(scope, id, false);
    expect(await code(await APP(request(key, null), undefined))).toBe(
      "app_disabled",
    );
    await setExternalAppActive(scope, id, true);
    await revokeExternalAppKey(scope, id, stored.id);
    expect((await APP(request(key, null), undefined)).status).toBe(401);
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
    expect(await code(await APP(request(key, null), undefined))).toBe(
      "app_disabled",
    );
  });

  it("isolates end users, apps and the console from each other", async () => {
    const first = await app({ kind: "assistant", id: assistantId });
    const second = await app({ kind: "assistant", id: assistantId });
    const id = await conversation(first.key, "alice");
    const done = await turn(first.key, "alice", id, "hello", { stream: false });
    expect(await done.json()).toMatchObject({
      status: "completed",
      text: "First half. Second half.",
    });
    for (const [key, user] of [
      [first.key, "bob"],
      [second.key, "alice"],
    ] as const) {
      expect(
        (await READ(request(key, user), conversationParams(id))).status,
      ).toBe(404);
      expect((await turn(key, user, id, "hello")).status).toBe(404);
      expect(
        (await REMOVE(request(key, user), conversationParams(id))).status,
      ).toBe(404);
      expect(
        (await (await LIST(request(key, user), undefined)).json())
          .conversations,
      ).toEqual([]);
    }
    const read = await READ(
      request(first.key, "alice"),
      conversationParams(id),
    );
    expect((await read.json()).messages).toMatchObject([
      { role: "user", text: "hello" },
      { role: "assistant", text: "First half. Second half." },
    ]);
    const { chatThreadId, subjectHash } =
      await db.externalAppConversation.findUniqueOrThrow({ where: { id } });
    expect(subjectHash).not.toContain("alice");
    expect(await getChatThreadForUser(ownerId, chatThreadId ?? "")).toBeNull();

    expect(
      (await REMOVE(request(first.key, "alice"), conversationParams(id)))
        .status,
    ).toBe(204);
    expect(
      await db.chatThread.count({ where: { id: chatThreadId ?? "" } }),
    ).toBe(0);
  });

  it("calls MCP as each end user and never with the workspace credential", async () => {
    const { id: appId, key } = await app({
      kind: "assistant",
      id: assistantId,
    });
    const alice = await conversation(key, "alice");
    const bob = await conversation(key, "bob");
    const missing = await turn(key, "alice", alice, "use the tool", {
      mcp_tokens: {},
    });
    expect(missing.status).toBe(400);
    expect((await missing.json()).error).toMatchObject({
      code: "mcp_token_required",
      mcp: [{ id: mcpId, name: "Library" }],
    });

    seen = [];
    const replies = await Promise.all([
      turn(key, "alice", alice, "use the tool").then(collect),
      turn(key, "bob", bob, "use the tool").then(collect),
    ]);
    expect(seen.map((call) => call.authorization).sort()).toEqual([
      "Bearer token-of-alice",
      "Bearer token-of-bob",
    ]);
    for (const reply of replies) {
      expect(reply.filter((frame) => frame.event === "tool")).toMatchObject([
        { data: { name: "whoami", status: "running" } },
        { data: { name: "whoami", status: "completed" } },
      ]);
      expect(reply.at(-1)).toMatchObject({
        event: "completed",
        data: { status: "completed" },
      });
      // Tool output stays with the tool's owner.
      expect(JSON.stringify(reply)).not.toContain("account checked");
    }

    seen = [];
    await updateExternalApp(await manageScope(), appId, {
      name: "Reader",
      sharedMcpIds: [mcpId, "not-linked"],
      rpmLimit: 1_000,
      dailyTurnLimit: 1_000,
      maxConcurrent: 5,
    });
    await collect(await turn(key, "alice", alice, "use the tool"));
    expect(seen).toMatchObject([
      { authorization: `Bearer ${WORKSPACE_TOKEN}` },
    ]);
    const { sharedMcpIds } = await db.externalApp.findUniqueOrThrow({
      where: { id: appId },
    });
    expect(sharedMcpIds).toEqual([mcpId]);
    const persisted = JSON.stringify(
      await db.chatThread.findMany({
        where: { workspaceId },
        include: { messages: true, turns: true },
      }),
    );
    expect(persisted).not.toContain("token-of-alice");
  });

  it("keeps a turn running after a disconnect, replays it and cancels it", async () => {
    const { key } = await app(
      { kind: "assistant", id: assistantId },
      { maxConcurrent: 1 },
    );
    const id = await conversation(key, "alice");
    const body = { idempotency_key: randomUUID() };
    const dropped = frames(await turn(key, "alice", id, "hold on", body));
    const started = (await dropped.next()).value as Frame;
    const turnId = started.data.turn_id as string;
    await dropped.next();
    await dropped.return(undefined);

    // The same request resubscribes; another one waits for the running turn.
    const retried = frames(await turn(key, "alice", id, "hold on", body));
    expect(((await retried.next()).value as Frame).data.turn_id).toBe(turnId);
    await retried.return(undefined);
    expect(await code(await turn(key, "alice", id, "hold on"))).toBe(
      "conversation_busy",
    );
    const second = await conversation(key, "bob");
    expect(await code(await turn(key, "bob", second, "hello"))).toBe(
      "concurrency_limited",
    );
    expect(heldCalls).toBe(1);

    const resumed = await EVENTS(request(key, "alice"), turnParams(id, turnId));
    expect(
      (await EVENTS(request(key, "bob"), turnParams(second, turnId))).status,
    ).toBe(404);
    for (const release of held) release();
    held = [];
    const replay = await collect(resumed);
    expect(assembled(replay)).toBe("First half. Second half.");
    expect(replay.at(-1)?.data).toMatchObject({ status: "completed" });
    expect(await code(await turn(key, "alice", id, "different", body))).toBe(
      "idempotency_conflict",
    );

    const running = frames(await turn(key, "alice", id, "hold again"));
    const next = (await running.next()).value as Frame;
    await running.next();
    const cancelled = await CANCEL(
      request(key, "alice", {}),
      turnParams(id, next.data.turn_id as string),
    );
    expect(await cancelled.json()).toEqual({ cancel_requested: true });
    let last: Frame | undefined;
    for await (const frame of running) last = frame;
    expect(last).toMatchObject({
      event: "completed",
      data: { status: "cancelled" },
    });
  });

  it("stops running turns when disabled and deletes conversations with the app", async () => {
    const { id: appId, key } = await app({
      kind: "assistant",
      id: assistantId,
    });
    const id = await conversation(key, "alice");
    const running = frames(await turn(key, "alice", id, "hold on"));
    const { turn_id: turnId } = ((await running.next()).value as Frame).data;
    await running.next();
    const scope = await manageScope();
    await setExternalAppActive(scope, appId, false);
    for await (const _frame of running);
    expect(
      await db.chatTurn.findUniqueOrThrow({
        where: { id: turnId as string },
        select: { status: true },
      }),
    ).toEqual({ status: "cancelled" });
    const { chatThreadId } = await db.externalAppConversation.findUniqueOrThrow(
      { where: { id } },
    );
    expect(await deleteExternalApp(scope, appId)).toBe(true);
    expect(
      await db.chatThread.count({ where: { id: chatThreadId ?? "" } }),
    ).toBe(0);
  });

  it("runs an Agent turn for one end user with the same contract", async () => {
    const { id: appId, key } = await app({ kind: "agent", id: agentId });
    const id = await conversation(key, "alice");
    const { conversationId } =
      await db.externalAppConversation.findUniqueOrThrow({ where: { id } });
    if (!conversationId) throw new Error("Missing Agent conversation");
    expect(await getConversation(workspaceId, conversationId)).toBeNull();
    expect(
      (await listConversations(workspaceId, [agentId])).map((row) => row.id),
    ).not.toContain(conversationId);

    const body = { idempotency_key: randomUUID() };
    const stream = frames(await turn(key, "alice", id, "research", body));
    const taskId = ((await stream.next()).value as Frame).data
      .turn_id as string;
    const task = await claimTask(taskId);
    if (!task?.leaseToken) throw new Error("Missing task lease");
    startTaskOutput(taskId, {});
    publishTaskText(taskId, "Partial answer");
    expect((await stream.next()).value).toEqual({
      event: "text",
      data: { offset: 0, text: "Partial answer" },
    });

    const deployment = await db.deployment.findUniqueOrThrow({
      where: { id: mcpId },
    });
    const session = {
      workspaceId,
      agentId,
      agentRevisionId: "",
      conversationId,
    };
    expect(await sessionEndUserAuthorization(session, deployment)).toBe(
      "Bearer token-of-alice",
    );
    await expect(
      sessionEndUserAuthorization(session, {
        id: "local-tool",
        source: "npm",
        installCfg: {},
      }),
    ).rejects.toThrow("MCP_SESSION_FORBIDDEN");
    expect(await code(await turn(key, "alice", id, "another"))).toBe(
      "conversation_busy",
    );

    await finishTask(
      taskId,
      task.leaseToken,
      TaskState.TASK_STATE_FAILED,
      "PI_SDK_MODEL_FAILED",
    );
    finishTaskOutput(taskId, "failed");
    let last: Frame | undefined;
    for await (const frame of stream) last = frame;
    expect(last).toMatchObject({
      event: "completed",
      data: { status: "failed", error: { code: "PI_SDK_MODEL_FAILED" } },
    });
    // The user's token is gone with the turn.
    await expect(
      sessionEndUserAuthorization(session, deployment),
    ).rejects.toThrow("MCP_CREDENTIAL_REQUIRED");
    const replay = await collect(
      await EVENTS(request(key, "alice"), turnParams(id, taskId)),
    );
    expect(replay.at(-1)?.data).toMatchObject({ status: "failed" });

    // A task admitted for the app must not start once the app is disabled.
    const queued = frames(await turn(key, "alice", id, "later"));
    const queuedId = ((await queued.next()).value as Frame).data
      .turn_id as string;
    await db.externalApp.update({
      where: { id: appId },
      data: { status: "disabled" },
    });
    await expect(claimTask(queuedId)).rejects.toThrow();
    await queued.return(undefined);
  });
});
