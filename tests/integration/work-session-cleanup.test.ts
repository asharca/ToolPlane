// @vitest-environment node
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import type { WorkSessionStatus } from "@prisma/client";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { POST } from "@/app/api/v1/work-sessions/cleanup/route";
import { db } from "@/lib/db";
import {
  acquireConversationOperation,
  channelConversationIds,
} from "@/lib/agents/conversation-operations";
import { agentSessionWorkspaceRoot } from "@/lib/agents/session-paths";
import { sandboxRuntimeStateRoot } from "@/lib/agents/sandbox-runtime";
import { beginAgentConversationSandboxAccess } from "@/lib/sandboxes/activity";
import {
  createDockerVolume,
  removeDockerVolumeStrict,
  sandboxContainerName,
  sandboxVolumeName,
} from "@/lib/sandboxes/runtime";

// Only HTTP authentication is injected; database, lifecycle gates and (when
// enabled) Docker cleanup use their actual implementations.
const actor = vi.hoisted(() => ({ id: "" }));
vi.mock("@/lib/auth/request-user", () => ({
  resolveRequestUser: async () => (actor.id ? { id: actor.id } : null),
  resolveRequestPrincipal: async () =>
    actor.id
      ? { user: { id: actor.id }, credential: "session", token: null }
      : null,
}));

const DAY = 24 * 60 * 60_000;
const stamp = randomUUID();
const execFileAsync = promisify(execFile);
let ownerId = "";
let memberId = "";
let outsiderId = "";
let workspaceId = "";
let foreignWorkspaceId = "";
let foreignAgentId = "";
const liveSandboxes: string[] = [];

async function docker(args: string[]) {
  return (
    await execFileAsync("docker", args, { timeout: 120_000 })
  ).stdout.trim();
}

async function agentFixture(workspace = workspaceId) {
  const slug = `cleanup-${randomUUID()}`;
  return (
    await db.agent.create({
      data: { workspaceId: workspace, slug, name: slug, runtimeKind: "omp" },
    })
  ).id;
}

async function workFixture(options: {
  agent: string;
  ageDays: number;
  workspace?: string;
  status?: WorkSessionStatus;
  sandbox?: boolean;
}) {
  const workspace = options.workspace ?? workspaceId;
  const conversation = await db.conversation.create({
    data: {
      agentId: options.agent,
      messages: {
        create: {
          role: "user",
          parts: [{ type: "text", text: "Retained history" }],
        },
      },
    },
  });
  const work = await db.workSession.create({
    data: {
      workspaceId: workspace,
      agentId: options.agent,
      conversationId: conversation.id,
      title: `Work ${options.ageDays}`,
      runtimeKind: "omp",
      status: options.status ?? "completed",
    },
  });
  let sandboxId: string | null = null;
  if (options.sandbox) {
    const deployment = await db.deployment.create({
      data: { workspaceId: workspace, status: "stopped" },
    });
    const sandbox = await db.sandbox.create({
      data: {
        workspaceId: workspace,
        deploymentId: deployment.id,
        slug: `session-${randomUUID()}`,
        name: "Session",
        kind: "docker",
        config: {
          managedBy: "agent-conversation",
          scope: "session",
          ownerKind: "conversation",
          ownerId: conversation.id,
          agentId: options.agent,
          sourceSandboxId: "retained-template",
        },
      },
    });
    sandboxId = sandbox.id;
    await db.conversation.update({
      where: { id: conversation.id },
      data: { sandboxId },
    });
  }
  const updatedAt = new Date(Date.now() - options.ageDays * DAY);
  await db.workSession.update({
    where: { id: work.id },
    data: { sandboxId, updatedAt },
  });
  return { ...work, sandboxId, updatedAt };
}

/** A local A2A context with one task last updated `ageDays` ago; state 3 is completed. */
async function contextFixture(agent: string, ageDays: number, state = 3) {
  const at = new Date(Date.now() - ageDays * DAY);
  const context = await db.a2AContext.create({
    data: {
      workspaceId,
      agentId: agent,
      targetKind: "local",
      targetBinding: `local:${agent}`,
      ownerKey: `peer:${randomUUID()}`,
      expiresAt: new Date(Date.now() + DAY),
      createdAt: at,
    },
  });
  const taskId = randomUUID();
  await db.a2ATask.create({
    data: {
      id: taskId,
      contextId: context.id,
      rootTaskId: taskId,
      state,
      statusAt: at,
      createdAt: at,
      completedAt: state === 3 ? at : null,
      snapshot: {},
      request: {
        message: {
          messageId: randomUUID(),
          role: "ROLE_USER",
          parts: [{ text: `Peer request ${ageDays}` }],
        },
      },
      grant: { workspaceId },
      deadlineAt: new Date(Date.now() + DAY),
    },
  });
  return { id: context.id, taskId, lastActiveAt: at };
}

/** Binds an unfinished task to an ordinary entry, as a running turn does. */
async function openTaskFixture(agent: string, kind: string, sourceId: string) {
  const context = await contextFixture(agent, 0, 2);
  await db.a2AEntryBinding.create({
    data: {
      ownerKey: `${kind}:${sourceId}`,
      kind,
      sourceId,
      contextId: context.id,
      lastTaskId: context.taskId,
    },
  });
}

async function channelFixture(agent: string, ageDays: number) {
  const at = new Date(Date.now() - ageDays * DAY);
  const conversation = await db.conversation.create({
    data: {
      agentId: agent,
      title: "msg:chat",
      runtimeSessionKey: `channel:${randomUUID()}:msg:chat`,
      createdAt: at,
      messages: {
        create: {
          role: "user",
          parts: [{ type: "text", text: "Inbound" }],
          createdAt: at,
        },
      },
    },
  });
  return {
    id: conversation.id,
    title: conversation.title,
    runtimeSessionKey: conversation.runtimeSessionKey ?? "",
    lastActiveAt: at,
  };
}

/** A channel-keyed conversation owned by a public API client, never by the Agent's members. */
async function publicConversationFixture(agent: string) {
  const conversation = await channelFixture(agent, 10);
  const endpoint = await db.agentEndpoint.create({
    data: {
      workspaceId,
      sourceAgentId: agent,
      publicId: `agep_${randomUUID().replaceAll("-", "")}`,
      name: "Service",
    },
  });
  const revision = await db.agentEndpointRevision.create({
    data: {
      endpointId: endpoint.id,
      version: 1,
      systemPrompt: "",
      runtimeImage: "fixture-not-executed",
      toolPolicy: {},
    },
  });
  const client = await db.agentApiClient.create({
    data: { endpointId: endpoint.id, name: "Client" },
  });
  const allocation = await db.agentEndpointRuntime.create({
    data: {
      endpointId: endpoint.id,
      revisionId: revision.id,
      subjectHash: "subject",
    },
  });
  await db.agentPublicConversation.create({
    data: {
      publicId: `apc_${randomUUID().replaceAll("-", "")}`,
      endpointId: endpoint.id,
      revisionId: revision.id,
      clientId: client.id,
      runtimeAllocationId: allocation.id,
      conversationId: conversation.id,
      subjectHash: "subject",
    },
  });
  return conversation;
}

async function cleanup(body: unknown) {
  return POST(
    new Request("http://local/api/v1/work-sessions/cleanup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

type Kind = "work" | "channel" | "a2a";
type Target = { kind: Kind; id: string };

const targets = (kind: Kind, ids: string[]): Target[] =>
  ids.map((id) => ({ kind, id }));

async function preview(
  agentId: string,
  action: "release" | "delete",
  idleDays: number,
  kinds: Kind[] = ["work"],
) {
  const response = await cleanup({
    mode: "preview",
    agentId,
    action,
    idleDays,
    kinds,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    action: string;
    idleDays: number;
    candidates: (Target & {
      title: string | null;
      lastActiveAt: string;
      hasSandbox: boolean;
    })[];
    skipped: number;
    truncated: boolean;
    unavailableKinds: Kind[];
  };
}

async function execute(
  agentId: string,
  action: "release" | "delete",
  idleDays: number,
  items: Target[],
) {
  const response = await cleanup({
    mode: "execute",
    agentId,
    action,
    idleDays,
    targets: items,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    succeeded: Target[];
    failed: (Target & { code: string })[];
  };
}

beforeAll(async () => {
  const users = await Promise.all(
    ["owner", "member", "outsider"].map((name) =>
      db.user.create({
        data: {
          email: `work-cleanup-${name}-${stamp}@test.invalid`,
          passwordHash: "unused",
        },
      }),
    ),
  );
  [ownerId, memberId, outsiderId] = users.map((user) => user.id);
  workspaceId = (
    await db.workspace.create({
      data: {
        ownerId,
        slug: `work-cleanup-${stamp}`,
        name: "Work cleanup",
        members: { create: { userId: memberId, role: "member" } },
      },
    })
  ).id;
  foreignWorkspaceId = (
    await db.workspace.create({
      data: {
        ownerId: outsiderId,
        slug: `work-cleanup-foreign-${stamp}`,
        name: "Foreign Work cleanup",
      },
    })
  ).id;
  foreignAgentId = await agentFixture(foreignWorkspaceId);
});

beforeEach(() => {
  actor.id = ownerId;
});

afterAll(async () => {
  for (const sandboxId of liveSandboxes) {
    await docker(["rm", "-f", sandboxContainerName(sandboxId)]).catch(
      () => undefined,
    );
    await removeDockerVolumeStrict(sandboxVolumeName(sandboxId));
  }
  const ids = [workspaceId, foreignWorkspaceId].filter(Boolean);
  await db.workSession.deleteMany({ where: { workspaceId: { in: ids } } });
  await db.conversation.deleteMany({
    where: { agent: { workspaceId: { in: ids } } },
  });
  await db.workspace.deleteMany({ where: { id: { in: ids } } });
  await db.user.deleteMany({
    where: { id: { in: [ownerId, memberId, outsiderId].filter(Boolean) } },
  });
});

describe.sequential("Work session bulk cleanup", () => {
  it("rejects unauthenticated, malformed and foreign Agent requests", async () => {
    const agentId = await agentFixture();
    const target = await workFixture({ agent: agentId, ageDays: 10 });
    actor.id = "";
    expect(
      (
        await cleanup({
          mode: "preview",
          agentId,
          action: "delete",
          idleDays: 7,
          kinds: ["work"],
        })
      ).status,
    ).toBe(401);
    actor.id = ownerId;
    const fields = { agentId, action: "delete", idleDays: 7 };
    for (const body of [
      { ...fields, mode: "preview", idleDays: 366, kinds: ["work"] },
      { ...fields, mode: "preview", action: "archive", kinds: ["work"] },
      { ...fields, mode: "preview" },
      { ...fields, mode: "preview", kinds: [] },
      { ...fields, mode: "preview", kinds: ["work", "work"] },
      { ...fields, mode: "preview", kinds: ["api"] },
      { ...fields, mode: "execute" },
      { ...fields, mode: "execute", workSessionIds: [target.id] },
      {
        ...fields,
        mode: "execute",
        targets: targets("work", [target.id, target.id]),
      },
      { ...fields, mode: "execute", targets: [{ kind: "api", id: target.id }] },
      {
        ...fields,
        mode: "execute",
        targets: targets(
          "work",
          Array.from({ length: 21 }, () => randomUUID()),
        ),
      },
    ]) {
      const response = await cleanup(body);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "invalid_request" });
    }
    const foreign = await cleanup({
      mode: "execute",
      agentId: foreignAgentId,
      action: "delete",
      idleDays: 0,
      targets: targets("work", [target.id]),
    });
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toMatchObject({ code: "agent_not_found" });
    actor.id = outsiderId;
    const outsider = await cleanup({
      mode: "execute",
      agentId,
      action: "delete",
      idleDays: 0,
      targets: targets("work", [target.id]),
    });
    expect(outsider.status).toBe(404);
    expect(await outsider.json()).toMatchObject({ code: "agent_not_found" });
    expect(
      await db.workSession.findUnique({ where: { id: target.id } }),
    ).not.toBeNull();
  });

  it("previews idle Work past the cutoff oldest first and skips active Work", async () => {
    const agentId = await agentFixture();
    const old = await workFixture({ agent: agentId, ageDays: 10 });
    const older = await workFixture({
      agent: agentId,
      ageDays: 20,
      status: "failed",
    });
    const archived = await workFixture({
      agent: agentId,
      ageDays: 30,
      status: "archived",
    });
    const recent = await workFixture({
      agent: agentId,
      ageDays: 1,
      status: "idle",
    });
    await workFixture({ agent: agentId, ageDays: 10, status: "running" });
    await workFixture({ agent: agentId, ageDays: 10, status: "waiting_user" });
    const busy = await workFixture({ agent: agentId, ageDays: 10 });
    await openTaskFixture(agentId, "work", busy.id);
    await workFixture({ agent: await agentFixture(), ageDays: 10 });

    const week = await preview(agentId, "delete", 7);
    expect(week).toMatchObject({
      action: "delete",
      idleDays: 7,
      skipped: 3,
      truncated: false,
      unavailableKinds: [],
    });
    expect(week.candidates).toEqual(
      [archived, older, old].map((work) => ({
        kind: "work",
        id: work.id,
        title: work.title,
        lastActiveAt: work.updatedAt.toISOString(),
        hasSandbox: false,
      })),
    );
    const any = await preview(agentId, "delete", 0);
    expect(any.candidates.map((item) => item.id)).toEqual([
      archived.id,
      older.id,
      old.id,
      recent.id,
    ]);
    expect(any.skipped).toBe(3);
  });

  it("deletes eligible Work and re-validates every id at execution", async () => {
    const agentId = await agentFixture();
    const old = await workFixture({ agent: agentId, ageDays: 10 });
    const second = await workFixture({ agent: agentId, ageDays: 9 });
    const recent = await workFixture({ agent: agentId, ageDays: 1 });
    const running = await workFixture({
      agent: agentId,
      ageDays: 10,
      status: "running",
    });
    const busy = await workFixture({ agent: agentId, ageDays: 10 });
    await openTaskFixture(agentId, "work", busy.id);
    const sibling = await workFixture({
      agent: await agentFixture(),
      ageDays: 10,
    });
    const foreign = await workFixture({
      agent: foreignAgentId,
      workspace: foreignWorkspaceId,
      ageDays: 10,
    });
    const missing = randomUUID();

    actor.id = memberId;
    const result = await execute(
      agentId,
      "delete",
      7,
      targets("work", [
        old.id,
        running.id,
        sibling.id,
        foreign.id,
        recent.id,
        busy.id,
        missing,
        second.id,
      ]),
    );
    expect(result).toEqual({
      succeeded: targets("work", [old.id, second.id]),
      failed: [
        { kind: "work", id: running.id, code: "work_active" },
        { kind: "work", id: sibling.id, code: "not_found" },
        { kind: "work", id: foreign.id, code: "not_found" },
        { kind: "work", id: recent.id, code: "not_eligible" },
        { kind: "work", id: busy.id, code: "work_active" },
        { kind: "work", id: missing, code: "not_found" },
      ],
    });
    for (const work of [old, second]) {
      expect(
        await db.workSession.findUnique({ where: { id: work.id } }),
      ).toBeNull();
      expect(
        await db.conversation.findUnique({
          where: { id: work.conversationId },
        }),
      ).toBeNull();
    }
    for (const work of [recent, running, busy, sibling, foreign])
      expect(
        await db.workSession.findUnique({ where: { id: work.id } }),
      ).not.toBeNull();

    // A session that resumed after the preview is no longer cleaned up.
    await db.workSession.update({
      where: { id: recent.id },
      data: { status: "queued" },
    });
    expect(
      await execute(agentId, "delete", 0, targets("work", [recent.id])),
    ).toEqual({
      succeeded: [],
      failed: [{ kind: "work", id: recent.id, code: "work_active" }],
    });
  });

  it("offers release only for Work that owns a session sandbox and keeps it while in use", async () => {
    const agentId = await agentFixture();
    const withSandbox = await workFixture({
      agent: agentId,
      ageDays: 3,
      sandbox: true,
    });
    const withoutSandbox = await workFixture({ agent: agentId, ageDays: 4 });
    await workFixture({
      agent: agentId,
      ageDays: 5,
      status: "running",
      sandbox: true,
    });

    const listed = await preview(agentId, "release", 0);
    expect(listed).toMatchObject({ skipped: 1, truncated: false });
    expect(listed.candidates).toEqual([
      {
        kind: "work",
        id: withSandbox.id,
        title: withSandbox.title,
        lastActiveAt: withSandbox.updatedAt.toISOString(),
        hasSandbox: true,
      },
    ]);
    expect((await preview(agentId, "delete", 0)).candidates).toEqual([
      expect.objectContaining({ id: withoutSandbox.id, hasSandbox: false }),
      expect.objectContaining({ id: withSandbox.id, hasSandbox: true }),
    ]);

    expect(
      await execute(
        agentId,
        "release",
        0,
        targets("work", [withoutSandbox.id]),
      ),
    ).toEqual({
      succeeded: [],
      failed: [{ kind: "work", id: withoutSandbox.id, code: "not_eligible" }],
    });
    const release = beginAgentConversationSandboxAccess(
      withSandbox.sandboxId ?? "",
    );
    try {
      expect(
        await execute(agentId, "release", 0, targets("work", [withSandbox.id])),
      ).toEqual({
        succeeded: [],
        failed: [{ kind: "work", id: withSandbox.id, code: "sandbox_busy" }],
      });
    } finally {
      release();
    }
    expect(
      await db.sandbox.findUnique({
        where: { id: withSandbox.sandboxId ?? "" },
      }),
    ).not.toBeNull();
    expect(
      await db.conversation.findUnique({
        where: { id: withSandbox.conversationId },
      }),
    ).toMatchObject({ sandboxId: withSandbox.sandboxId });
  });

  it("deletes idle channel conversations so the next inbound message starts a new one", async () => {
    const agentId = await agentFixture();
    const idle = await channelFixture(agentId, 10);
    const locked = await channelFixture(agentId, 9);
    const busy = await channelFixture(agentId, 11);
    await openTaskFixture(agentId, "channel", busy.id);
    const recent = await channelFixture(agentId, 1);
    const publicApi = await publicConversationFixture(agentId);
    const consoleChat = await db.conversation.create({
      data: {
        agentId,
        runtimeSessionKey: `agent:${agentId}:console:${randomUUID()}`,
        createdAt: new Date(Date.now() - 20 * DAY),
      },
    });
    const work = await workFixture({ agent: agentId, ageDays: 10 });

    const listed = await preview(agentId, "delete", 7, ["channel"]);
    expect(listed).toMatchObject({
      skipped: 1,
      truncated: false,
      unavailableKinds: [],
    });
    expect(listed.candidates).toEqual(
      [idle, locked].map((conversation) => ({
        kind: "channel",
        id: conversation.id,
        title: conversation.title,
        lastActiveAt: conversation.lastActiveAt.toISOString(),
        hasSandbox: false,
      })),
    );
    expect(
      (await preview(agentId, "release", 0, ["channel"])).candidates,
    ).toEqual([]);

    // An in-flight channel turn holds the routing lock for its whole run.
    const turn = acquireConversationOperation(locked.runtimeSessionKey);
    try {
      expect(
        await execute(
          agentId,
          "delete",
          7,
          targets("channel", [
            idle.id,
            busy.id,
            locked.id,
            recent.id,
            publicApi.id,
            consoleChat.id,
            work.conversationId,
          ]),
        ),
      ).toEqual({
        succeeded: targets("channel", [idle.id]),
        failed: [
          { kind: "channel", id: busy.id, code: "work_active" },
          { kind: "channel", id: locked.id, code: "work_active" },
          { kind: "channel", id: recent.id, code: "not_eligible" },
          { kind: "channel", id: publicApi.id, code: "not_found" },
          { kind: "channel", id: consoleChat.id, code: "not_found" },
          { kind: "channel", id: work.conversationId, code: "not_found" },
        ],
      });
    } finally {
      turn?.();
    }
    expect(
      await db.conversation.findUnique({ where: { id: idle.id } }),
    ).toBeNull();
    expect(await db.message.count({ where: { conversationId: idle.id } })).toBe(
      0,
    );
    expect(
      await channelConversationIds(
        agentId,
        workspaceId,
        idle.runtimeSessionKey,
      ),
    ).toEqual([]);
    for (const id of [
      busy.id,
      locked.id,
      recent.id,
      publicApi.id,
      consoleChat.id,
      work.conversationId,
    ])
      expect(
        await db.conversation.findUnique({ where: { id } }),
      ).not.toBeNull();
  });

  it("deletes idle inbound A2A contexts and skips contexts with an active task", async () => {
    const agentId = await agentFixture();
    const idle = await contextFixture(agentId, 10);
    const active = await contextFixture(agentId, 12, 2);
    const recent = await contextFixture(agentId, 1);
    const bound = await contextFixture(agentId, 10);
    await db.a2AEntryBinding.create({
      data: {
        ownerKey: `chat:${bound.id}`,
        kind: "chat",
        sourceId: randomUUID(),
        contextId: bound.id,
        lastTaskId: bound.taskId,
      },
    });
    const sibling = await contextFixture(await agentFixture(), 10);

    const listed = await preview(agentId, "delete", 7, ["a2a"]);
    expect(listed).toMatchObject({
      skipped: 1,
      truncated: false,
      unavailableKinds: [],
    });
    expect(listed.candidates).toEqual([
      {
        kind: "a2a",
        id: idle.id,
        title: "Peer request 10",
        lastActiveAt: idle.lastActiveAt.toISOString(),
        hasSandbox: false,
      },
    ]);
    expect((await preview(agentId, "release", 0, ["a2a"])).candidates).toEqual(
      [],
    );
    expect(
      await execute(
        agentId,
        "delete",
        7,
        targets("a2a", [idle.id, active.id, recent.id, bound.id, sibling.id]),
      ),
    ).toEqual({
      succeeded: targets("a2a", [idle.id]),
      failed: [
        { kind: "a2a", id: active.id, code: "work_active" },
        { kind: "a2a", id: recent.id, code: "not_eligible" },
        { kind: "a2a", id: bound.id, code: "not_found" },
        { kind: "a2a", id: sibling.id, code: "not_found" },
      ],
    });
    expect(
      await db.a2AContext.findUnique({ where: { id: idle.id } }),
    ).toBeNull();
    expect(
      await db.a2ATask.findUnique({ where: { id: idle.taskId } }),
    ).toBeNull();
    for (const context of [active, recent, bound, sibling])
      expect(
        await db.a2AContext.findUnique({ where: { id: context.id } }),
      ).not.toBeNull();
  });

  it("orders all kinds together and limits channel and A2A cleanup to Agent managers", async () => {
    const agentId = await agentFixture();
    const work = await workFixture({ agent: agentId, ageDays: 12 });
    const channel = await channelFixture(agentId, 11);
    const context = await contextFixture(agentId, 10);

    const all = await preview(agentId, "delete", 0, ["a2a", "channel", "work"]);
    expect(all.unavailableKinds).toEqual([]);
    expect(all.candidates.map(({ kind, id }) => ({ kind, id }))).toEqual([
      { kind: "work", id: work.id },
      { kind: "channel", id: channel.id },
      { kind: "a2a", id: context.id },
    ]);

    actor.id = memberId;
    const member = await preview(agentId, "delete", 0, [
      "work",
      "channel",
      "a2a",
    ]);
    expect(member.unavailableKinds).toEqual(["channel", "a2a"]);
    expect(member.candidates.map(({ kind, id }) => ({ kind, id }))).toEqual([
      { kind: "work", id: work.id },
    ]);
    expect(
      await execute(agentId, "delete", 0, [
        { kind: "channel", id: channel.id },
        { kind: "a2a", id: context.id },
      ]),
    ).toEqual({
      succeeded: [],
      failed: [
        { kind: "channel", id: channel.id, code: "forbidden" },
        { kind: "a2a", id: context.id, code: "forbidden" },
      ],
    });
    expect(
      await db.conversation.findUnique({ where: { id: channel.id } }),
    ).not.toBeNull();
    expect(
      await db.a2AContext.findUnique({ where: { id: context.id } }),
    ).not.toBeNull();
  });

  it.skipIf(process.env.SANDBOX_DOCKER_SMOKE !== "1")(
    "releases a real session sandbox into a Pi checkpoint and keeps the conversation",
    async () => {
      const agentId = await agentFixture();
      const target = await workFixture({
        agent: agentId,
        ageDays: 2,
        sandbox: true,
      });
      const sandboxId = target.sandboxId ?? "";
      liveSandboxes.push(sandboxId);
      const volume = sandboxVolumeName(sandboxId);
      const stateRoot = sandboxRuntimeStateRoot(
        "pi-sdk",
        agentId,
        agentSessionWorkspaceRoot(
          { conversationId: target.conversationId },
          false,
        ),
      ).slice("/workspace/".length);
      await createDockerVolume(volume);
      await docker([
        "run",
        "--rm",
        "--network",
        "none",
        "--mount",
        `type=volume,src=${volume},dst=/data`,
        "alpine:3.20",
        "sh",
        "-eu",
        "-c",
        'mkdir -p "/data/$1/sessions"; printf state > "/data/$1/sessions/session.jsonl"',
        "sh",
        stateRoot,
      ]);
      await docker([
        "run",
        "-d",
        "--name",
        sandboxContainerName(sandboxId),
        "--network",
        "none",
        "--mount",
        `type=volume,src=${volume},dst=/workspace`,
        "alpine:3.20",
        "sleep",
        "300",
      ]);

      expect(
        await execute(agentId, "release", 1, targets("work", [target.id])),
      ).toEqual({
        succeeded: targets("work", [target.id]),
        failed: [],
      });
      expect(
        await db.workSession.findUnique({ where: { id: target.id } }),
      ).toMatchObject({ status: "completed", sandboxId: null });
      expect(
        await db.conversation.findUnique({
          where: { id: target.conversationId },
        }),
      ).toMatchObject({ sandboxId: null });
      expect(
        await db.message.count({
          where: { conversationId: target.conversationId },
        }),
      ).toBe(1);
      const checkpoint = await db.piSessionCheckpoint.findUnique({
        where: { conversationId: target.conversationId },
      });
      expect(
        gunzipSync(checkpoint?.archive ?? new Uint8Array()).toString("latin1"),
      ).toContain("session.jsonl");
      expect(
        await db.sandbox.findUnique({ where: { id: sandboxId } }),
      ).toBeNull();
      await expect(
        docker(["inspect", sandboxContainerName(sandboxId)]),
      ).rejects.toThrow();
      await expect(docker(["volume", "inspect", volume])).rejects.toThrow();
      expect((await preview(agentId, "release", 0)).candidates).toEqual([]);
    },
    120_000,
  );
});
