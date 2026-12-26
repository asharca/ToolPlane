// @vitest-environment node
import { randomUUID } from "node:crypto";
import { TaskState } from "@a2a-js/sdk";
import type { WorkSessionStatus } from "@prisma/client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import type { AgentRevisionConfig } from "@/lib/agents/revision-types";
import { acquireConversationOperation } from "@/lib/agents/conversation-operations";
import {
  GET,
  POST,
} from "@/app/api/v1/agents/[agentId]/conversations/[conversationId]/revision/route";
import { GET as getContentDiff } from "@/app/api/v1/agents/[agentId]/revisions/diff/route";
import {
  POST as queueMessage,
  DELETE as clearQueue,
} from "@/app/api/v1/agents/[agentId]/conversations/[conversationId]/queue/route";

import {
  GET as getStreamRules,
  PUT as putStreamRules,
} from "@/app/api/v1/agents/[agentId]/stream-rules/route";
import {
  captureAgentRevisionConfig,
  requireAgentRevision,
} from "@/lib/agents/revisions";
import { ACP_ENGINE_VERSIONS } from "@/lib/agents/acp-engine";
import { getAgentConversationRevisionDiff } from "@/lib/agents/conversation-revisions";
import { diffAgentRevisions } from "@/lib/agents/conversation-revisions";
import { sessionMcpProcessId } from "@/lib/process/session-mcp";
const auth = vi.hoisted(() => ({ userId: null as string | null }));
const supervisorMocks = vi.hoisted(() => ({
  stopProcess: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/auth/request-user", () => ({
  resolveRequestUser: async () => (auth.userId ? { id: auth.userId } : null),
}));
vi.mock("@/lib/process/supervisor", async (original) => ({
  ...(await original<typeof import("@/lib/process/supervisor")>()),
  stopProcess: supervisorMocks.stopProcess,
}));

const stamp = randomUUID();
let userId: string,
  outsiderId: string,
  workspaceId: string,
  agentId: string,
  otherAgentId: string;
let oldRevisionId: string, newRevisionId: string;
const config: AgentRevisionConfig = {
  schemaVersion: 1,
  runtimeKind: "pi-sdk",
  systemPrompt: "Original prompt",
  providerId: null,
  model: null,
  modelProviderIds: [],
  maxSteps: 10,
  disabledBuiltinTools: [],
  sandboxTemplateId: null,
  externalSandboxes: [],
  environment: {
    kind: "docker",
    image: `fixture@sha256:${"a".repeat(64)}`,
    network: "isolated",
    piVersion: "1.5.2",
    initialSnapshot: null,
    resourceLimits: { memoryBytes: 1024 * 1024 * 512, cpus: 1, pidsLimit: 128 },
    credentialReferences: [],
  },
  skills: [],
  knowledgeBaseIds: [],
  packages: [],
  mcpGrants: [],
  a2a: {
    inboundEnabled: false,
    outboundEnabled: false,
    policy: { schemaVersion: 1, targets: [] },
  },
};

it("allows reviewing an ACP upgrade without executing the unavailable previous version", async () => {
  const agent = await db.agent.create({
    data: {
      workspaceId,
      name: "ACP upgrade",
      slug: "acp-upgrade",
      runtimeKind: "pi-sdk",
      acpEngine: "omp",
    },
  });
  const previous = await db.agentRevision.create({
    data: {
      agentId: agent.id,
      version: 1,
      config: { ...config, acpEngine: "omp", acpEngineVersion: "0.0.0" },
    },
  });
  await db.agentRevision.create({
    data: {
      agentId: agent.id,
      version: 2,
      config: {
        ...config,
        acpEngine: "omp",
        acpEngineVersion: ACP_ENGINE_VERSIONS.omp,
      },
    },
  });
  await db.agent.update({
    where: { id: agent.id },
    data: { currentRevisionVersion: 2 },
  });
  const conversation = await db.conversation.create({
    data: {
      agentId: agent.id,
      agentRevisionId: previous.id,
      legacyRevisionUnresolved: false,
    },
  });
  await expect(
    requireAgentRevision(db, agent.id, previous.id),
  ).rejects.toMatchObject({ code: "ACP_ENGINE_VERSION_MISMATCH" });
  await expect(
    getAgentConversationRevisionDiff({
      workspaceId,
      agentId: agent.id,
      conversationId: conversation.id,
      targetVersion: 2,
    }),
  ).resolves.toMatchObject({
    changedFields: ["environment"],
    grantsNewPermissions: true,
  });
});

it("reports obfuscation changes while treating historical omission as disabled", () => {
  const before = { version: 1, config };
  const disabled = {
    version: 2,
    config: { ...config, secretObfuscation: false },
  };
  const enabled = {
    version: 2,
    config: { ...config, secretObfuscation: true },
  };
  expect(diffAgentRevisions(before, disabled).changedFields).not.toContain(
    "secretObfuscation",
  );
  expect(diffAgentRevisions(before, enabled).changedFields).toContain(
    "secretObfuscation",
  );
});
beforeAll(async () => {
  const user = await db.user.create({
    data: {
      email: `agent-upgrade-${stamp}@example.invalid`,
      passwordHash: "fixture",
    },
  });
  userId = user.id;
  outsiderId = (
    await db.user.create({
      data: {
        email: `agent-upgrade-outsider-${stamp}@example.invalid`,
        passwordHash: "fixture",
      },
    })
  ).id;
  workspaceId = (
    await db.workspace.create({
      data: {
        name: "Agent upgrade fixture",
        slug: `agent-upgrade-${stamp}`,
        ownerId: userId,
      },
    })
  ).id;
  agentId = (
    await db.agent.create({
      data: {
        workspaceId,
        slug: "upgrade",
        name: "Upgrade",
        runtimeKind: "pi-sdk",
      },
    })
  ).id;
  otherAgentId = (
    await db.agent.create({
      data: {
        workspaceId,
        slug: "other",
        name: "Other",
        runtimeKind: "pi-sdk",
      },
    })
  ).id;
  oldRevisionId = (
    await db.agentRevision.create({ data: { agentId, version: 1, config } })
  ).id;
  newRevisionId = (
    await db.agentRevision.create({
      data: {
        agentId,
        version: 2,
        config: { ...config, systemPrompt: "Updated prompt", maxSteps: 12 },
      },
    })
  ).id;
  await db.agent.update({
    where: { id: agentId },
    data: { currentRevisionVersion: 2 },
  });
  auth.userId = userId;
});
afterAll(async () => {
  if (workspaceId) await db.workspace.delete({ where: { id: workspaceId } });
  await db.user.deleteMany({
    where: { id: { in: [userId, outsiderId].filter(Boolean) } },
  });
  await db.$disconnect();
});

async function createSession(status: WorkSessionStatus = "idle") {
  const conversationId = randomUUID();
  const deployment = await db.deployment.create({
    data: {
      workspaceId,
      name: "Saved files",
      source: "sandbox",
      sourceRef: "docker",
      status: "stopped",
    },
  });
  const sandbox = await db.sandbox.create({
    data: {
      workspaceId,
      deploymentId: deployment.id,
      name: "Existing volume",
      slug: `sandbox-${randomUUID()}`,
      kind: "docker",
      image: config.environment.image,
      network: "isolated",
      config: {
        managedBy: "agent-conversation",
        scope: "session",
        ownerKind: "conversation",
        ownerId: conversationId,
        agentId,
        sourceSandboxId: "revision",
        agentRevisionId: oldRevisionId,
      },
    },
  });
  const conversation = await db.conversation.create({
    data: {
      id: conversationId,
      agentId,
      agentRevisionId: oldRevisionId,
      legacyRevisionUnresolved: false,
      sandboxId: sandbox.id,
      title: "Retained title",
      messages: {
        create: {
          role: "user",
          parts: [{ type: "text", text: "Retained transcript" }],
        },
      },
    },
    include: { messages: true },
  });
  const work = await db.workSession.create({
    data: {
      workspaceId,
      agentId,
      agentRevisionId: oldRevisionId,
      legacyRevisionUnresolved: false,
      runtimeKind: "pi-sdk",
      conversationId: conversation.id,
      sandboxId: sandbox.id,
      status,
      task: "Retained task",
      artifacts: ["/workspace/retained.txt"],
      runtimeSnapshot: {
        agentRevisionId: oldRevisionId,
        agentMaxSteps: 10,
        workingDirectory: "saved-project",
        deploymentIds: ["obsolete-deployment"],
        piPackages: [],
      },
    },
  });
  return { conversation, work, sandbox };
}
function request(
  method: "GET" | "POST",
  conversationId: string,
  targetVersion = 2,
  routeAgentId = agentId,
) {
  const url = `http://localhost/api/v1/agents/${routeAgentId}/conversations/${conversationId}/revision`;
  const req =
    method === "GET"
      ? new Request(`${url}?targetVersion=${targetVersion}`)
      : new Request(url, {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ targetVersion }),
        });
  return (method === "GET" ? GET : POST)(req, {
    params: Promise.resolve({ agentId: routeAgentId, conversationId }),
  });
}
it("upgrades Conversation and linked Work in place, retaining messages, sandbox and artifacts", async () => {
  const { conversation, work, sandbox } = await createSession();
  const preview = await request("GET", conversation.id);
  expect(preview.status).toBe(200);
  expect(await preview.json()).toMatchObject({
    diff: {
      fromVersion: 1,
      toVersion: 2,
      changedFields: ["systemPrompt", "maxSteps"],
    },
  });
  const response = await request("POST", conversation.id);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    conversationId: conversation.id,
    version: 2,
  });
  const saved = await db.conversation.findUniqueOrThrow({
    where: { id: conversation.id },
    include: { messages: true, workSession: true, sandbox: true },
  });
  expect(saved).toMatchObject({
    id: conversation.id,
    agentRevisionId: newRevisionId,
    title: "Retained title",
    sandboxId: sandbox.id,
  });
  expect(saved.messages).toEqual(conversation.messages);
  expect(saved.workSession).toMatchObject({
    id: work.id,
    agentRevisionId: newRevisionId,
    artifacts: ["/workspace/retained.txt"],
    task: "Retained task",
  });
  expect(saved.workSession?.runtimeSnapshot).toMatchObject({
    agentRevisionId: newRevisionId,
    agentMaxSteps: 12,
    systemPrompt: "Updated prompt",
    workingDirectory: "saved-project",
    deploymentIds: [],
    piPackages: [],
  });
  expect(saved.sandbox?.config).toMatchObject({
    agentRevisionId: newRevisionId,
  });
});
it("rejects another Agent's URL, non-current targets, and users outside the workspace", async () => {
  const { conversation } = await createSession();
  expect((await request("POST", conversation.id, 2, otherAgentId)).status).toBe(
    404,
  );
  const nonCurrent = await request("POST", conversation.id, 1);
  expect(nonCurrent.status).toBe(409);
  expect(await nonCurrent.json()).toEqual({
    error: "targetRevisionNotCurrent",
  });
  auth.userId = outsiderId;
  try {
    expect((await request("POST", conversation.id)).status).toBe(404);
  } finally {
    auth.userId = userId;
  }
  expect(
    (
      await db.conversation.findUniqueOrThrow({
        where: { id: conversation.id },
      })
    ).agentRevisionId,
  ).toBe(oldRevisionId);
});

it("rejects queue mutations without a running round and isolates conversation Agent/workspace ownership", async () => {
  const { conversation } = await createSession();
  const queue = (routeAgentId = agentId) =>
    queueMessage(
      new Request(
        `http://localhost/api/v1/agents/${routeAgentId}/conversations/${conversation.id}/queue`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            mode: "steer",
            text: "Do not persist rejected input",
          }),
        },
      ),
      {
        params: Promise.resolve({
          agentId: routeAgentId,
          conversationId: conversation.id,
        }),
      },
    );
  const idle = await queue();
  expect(idle.status).toBe(409);
  expect(await idle.json()).toEqual({ error: "AGENT_QUEUE_NOT_RUNNING" });
  const cleared = await clearQueue(
    new Request("http://localhost/queue", { method: "DELETE" }),
    {
      params: Promise.resolve({ agentId, conversationId: conversation.id }),
    },
  );
  expect(cleared.status).toBe(409);
  expect((await queue(otherAgentId)).status).toBe(404);
  auth.userId = outsiderId;
  try {
    expect((await queue()).status).toBe(404);
  } finally {
    auth.userId = userId;
  }
  auth.userId = null;
  try {
    expect((await queue()).status).toBe(401);
  } finally {
    auth.userId = userId;
  }
  expect(
    await db.message.count({ where: { conversationId: conversation.id } }),
  ).toBe(1);
  const historical = await db.conversation.create({
    data: {
      agentId,
      title: "Read-only queue fixture",
      legacyRevisionUnresolved: true,
    },
  });
  const readOnly = await queueMessage(
    new Request("http://localhost/queue", {
      method: "POST",
      body: JSON.stringify({ mode: "follow_up", text: "Cannot execute" }),
    }),
    { params: Promise.resolve({ agentId, conversationId: historical.id }) },
  );
  expect(readOnly.status).toBe(410);
  expect(await readOnly.json()).toEqual({ error: "CONVERSATION_READ_ONLY" });
});
it("rejects queued Work and an admitted conversation turn without moving either pin", async () => {
  const { conversation, work } = await createSession("queued");
  expect((await request("POST", conversation.id)).status).toBe(409);
  await db.workSession.update({
    where: { id: work.id },
    data: { status: "idle" },
  });
  const release = acquireConversationOperation(conversation.id);
  try {
    expect((await request("POST", conversation.id)).status).toBe(409);
  } finally {
    release?.();
  }
  expect(
    (
      await db.conversation.findUniqueOrThrow({
        where: { id: conversation.id },
      })
    ).agentRevisionId,
  ).toBe(oldRevisionId);
  expect(
    (await db.workSession.findUniqueOrThrow({ where: { id: work.id } }))
      .agentRevisionId,
  ).toBe(oldRevisionId);
});

it("upgrades the session's environment without moving its sibling's immutable pin", async () => {
  const { conversation, sandbox } = await createSession();
  const { conversation: other, sandbox: sibling } = await createSession();
  expect((await request("POST", conversation.id)).status).toBe(200);
  expect(
    (await db.sandbox.findUniqueOrThrow({ where: { id: sandbox.id } })).config,
  ).toMatchObject({ agentRevisionId: newRevisionId });
  expect(
    (await db.conversation.findUniqueOrThrow({ where: { id: other.id } }))
      .agentRevisionId,
  ).toBe(oldRevisionId);
  const changedEnvironment = await db.agentRevision.create({
    data: {
      agentId,
      version: 3,
      config: {
        ...config,
        environment: { ...config.environment, network: "none" },
      },
    },
  });
  await db.agent.update({
    where: { id: agentId },
    data: { currentRevisionVersion: 3 },
  });
  const response = await request("POST", conversation.id, 3);
  expect(response.status).toBe(200);
  expect(
    (
      await db.conversation.findUniqueOrThrow({
        where: { id: conversation.id },
      })
    ).agentRevisionId,
  ).toBe(changedEnvironment.id);
  expect(
    (await db.conversation.findUniqueOrThrow({ where: { id: other.id } }))
      .agentRevisionId,
  ).toBe(oldRevisionId);
  expect(
    await db.sandbox.findUniqueOrThrow({ where: { id: sibling.id } }),
  ).toMatchObject({
    network: "isolated",
    config: { agentRevisionId: oldRevisionId },
  });
});

it("shows exact historical prompt changes only to an authorized workspace member", async () => {
  auth.userId = userId;
  const response = await getContentDiff(
    new Request(
      `http://localhost/api/v1/agents/${agentId}/revisions/diff?fromVersion=1&toVersion=2`,
    ),
    { params: Promise.resolve({ agentId }) },
  );
  expect(response.status).toBe(200);
  const body = await response.json();
  const prompt = body.files.find(
    (file: { path: string }) => file.path === "systemPrompt.md",
  );
  expect(prompt.lines).toEqual([
    { id: "0", type: "removed", content: "Original prompt", oldLine: 1 },
    { id: "1", type: "added", content: "Updated prompt", newLine: 1 },
  ]);
  auth.userId = outsiderId;
  const denied = await getContentDiff(
    new Request(
      `http://localhost/api/v1/agents/${agentId}/revisions/diff?toVersion=2`,
    ),
    { params: Promise.resolve({ agentId }) },
  );
  expect(denied.status).toBe(404);
  expect(await denied.text()).not.toContain("Original prompt");
});

it("compares a candidate with its recorded parent rather than a newer unrelated publication", async () => {
  auth.userId = userId;
  const maximum = await db.agentRevision.aggregate({
    where: { agentId },
    _max: { version: true },
  });
  const candidate = await db.agentRevision.create({
    data: {
      agentId,
      version: (maximum._max.version ?? 0) + 1,
      purpose: "candidate",
      parentRevisionId: oldRevisionId,
      config: { ...config, systemPrompt: "Candidate prompt" },
    },
  });
  const response = await getContentDiff(
    new Request(
      `http://localhost/api/v1/agents/${agentId}/revisions/diff?toVersion=${candidate.version}`,
    ),
    { params: Promise.resolve({ agentId }) },
  );
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.fromVersion).toBe(1);
  const prompt = body.files.find(
    (file: { path: string }) => file.path === "systemPrompt.md",
  );
  expect(prompt.lines.map((line: { content: string }) => line.content)).toEqual(
    ["Original prompt", "Candidate prompt"],
  );
});

it("isolates stream rule drafts, rejects invalid regexes without writes, and preserves immutable revisions", async () => {
  const workspace = `agent-upgrade-${stamp}`;
  const url = `http://localhost/api/v1/agents/${agentId}/stream-rules`;
  const params = { params: Promise.resolve({ agentId }) };
  const rule = {
    id: "shell",
    name: "Shell",
    target: "tool_call",
    toolName: "bash",
    pattern: "forbidden",
    action: "block",
    message: "Blocked by rule.",
  };
  const request = (streamRules: unknown) =>
    new Request(url, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost",
      },
      body: JSON.stringify({ workspace, streamRules }),
    });
  auth.userId = null;
  expect(
    (await getStreamRules(new Request(`${url}?workspace=${workspace}`), params))
      .status,
  ).toBe(401);
  auth.userId = outsiderId;
  expect((await putStreamRules(request([rule]), params)).status).toBe(404);
  auth.userId = userId;
  const saved = await putStreamRules(request([rule]), params);
  expect(
    (await captureAgentRevisionConfig(db, agentId, config.environment))
      .streamRules,
  ).toEqual([rule]);
  expect(saved.status).toBe(200);
  expect(await saved.json()).toEqual({ streamRules: [rule] });
  const invalid = await putStreamRules(
    request([{ ...rule, pattern: "(" }]),
    params,
  );
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toEqual({
    error: "STREAM_RULE_PATTERN_INVALID",
  });
  const unsafe = await putStreamRules(
    request([{ ...rule, pattern: "(a+)+$" }]),
    params,
  );
  expect(await unsafe.json()).toEqual({ error: "STREAM_RULE_PATTERN_UNSAFE" });
  expect(
    await (
      await getStreamRules(new Request(`${url}?workspace=${workspace}`), params)
    ).json(),
  ).toEqual({ streamRules: [rule] });
  const old = await db.agentRevision.findUniqueOrThrow({
    where: { id: oldRevisionId },
  });
  expect(old.config).not.toHaveProperty("streamRules");
});

it("stops linked A2AContext session MCP sidecars before advancing A2AContext revision on upgrade", async () => {
  supervisorMocks.stopProcess.mockClear();
  const provider = await db.modelProvider.create({
    data: {
      workspaceId,
      name: `provider-${randomUUID()}`,
      format: "openai",
      baseUrl: "https://api.example.invalid/v1",
      apiKey: "test-key",
    },
  });
  const mcpAgent = await db.agent.create({
    data: {
      workspaceId,
      slug: `mcp-upgrade-${randomUUID()}`,
      name: "MCP Upgrade",
      runtimeKind: "pi-sdk",
    },
  });
  const templateDeployment = await db.deployment.create({
    data: {
      workspaceId,
      name: "Template sandbox",
      source: "sandbox",
      sourceRef: config.environment.image,
      status: "stopped",
    },
  });
  const templateSandbox = await db.sandbox.create({
    data: {
      workspaceId,
      deploymentId: templateDeployment.id,
      name: "Template sandbox",
      slug: `template-${randomUUID()}`,
      kind: "docker",
      image: config.environment.image,
      network: "isolated",
      config: { managedBy: "agent-template", agentId: mcpAgent.id },
    },
  });
  await db.agentSandbox.create({
    data: {
      agentId: mcpAgent.id,
      sandboxId: templateSandbox.id,
      isDefault: true,
    },
  });
  const mcpDeploymentId = "dep-mcp-1";
  const baseRevisionConfig: AgentRevisionConfig = {
    ...config,
    providerId: provider.id,
    model: "test-model",
    sandboxTemplateId: templateSandbox.id,
  };
  const rev1 = await db.agentRevision.create({
    data: {
      agentId: mcpAgent.id,
      version: 1,
      config: {
        ...baseRevisionConfig,
        mcpGrants: [
          {
            deploymentId: mcpDeploymentId,
            definitionChecksum: "a".repeat(64),
            runtimeFilesChecksum: "b".repeat(64),
            runtimeImageDigest: null,
            allowedToolNames: ["tool_a"],
          },
        ],
      },
    },
  });
  const rev2 = await db.agentRevision.create({
    data: { agentId: mcpAgent.id, version: 2, config: baseRevisionConfig },
  });
  await db.agent.update({
    where: { id: mcpAgent.id },
    data: { currentRevisionVersion: 2 },
  });
  const conversation = await db.conversation.create({
    data: {
      agentId: mcpAgent.id,
      agentRevisionId: rev1.id,
      legacyRevisionUnresolved: false,
      title: "Linked MCP upgrade",
    },
  });
  const work = await db.workSession.create({
    data: {
      workspaceId,
      agentId: mcpAgent.id,
      agentRevisionId: rev1.id,
      legacyRevisionUnresolved: false,
      runtimeKind: "pi-sdk",
      conversationId: conversation.id,
      status: "idle",
      task: "Task with context MCP",
    },
  });
  const context = await db.a2AContext.create({
    data: {
      workspaceId,
      agentId: mcpAgent.id,
      agentRevisionId: rev1.id,
      legacyRevisionUnresolved: false,
      targetKind: "local",
      targetBinding: `local:${mcpAgent.id}`,
      ownerKey: `work:${work.id}`,
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });
  const taskId = randomUUID();
  await db.a2ATask.create({
    data: {
      id: taskId,
      contextId: context.id,
      rootTaskId: taskId,
      state: TaskState.TASK_STATE_COMPLETED,
      snapshot: {},
      request: {},
      grant: { workspaceId },
      deadlineAt: new Date(Date.now() + 60_000),
      completedAt: new Date(),
    },
  });
  await db.a2AEntryBinding.create({
    data: {
      ownerKey: `work:${work.id}`,
      kind: "work",
      sourceId: work.id,
      contextId: context.id,
      lastTaskId: taskId,
    },
  });

  const response = await request("POST", conversation.id, 2, mcpAgent.id);
  expect(response.status).toBe(200);

  for (const inAgentSandbox of [false, true]) {
    expect(supervisorMocks.stopProcess).toHaveBeenCalledWith(
      sessionMcpProcessId(
        {
          workspaceId,
          agentId: mcpAgent.id,
          agentRevisionId: rev1.id,
          conversationId: conversation.id,
        },
        mcpDeploymentId,
        inAgentSandbox,
      ),
    );
    expect(supervisorMocks.stopProcess).toHaveBeenCalledWith(
      sessionMcpProcessId(
        {
          workspaceId,
          agentId: mcpAgent.id,
          agentRevisionId: rev1.id,
          a2aContextId: context.id,
        },
        mcpDeploymentId,
        inAgentSandbox,
      ),
    );
  }
  const updatedContext = await db.a2AContext.findUniqueOrThrow({
    where: { id: context.id },
  });
  expect(updatedContext.agentRevisionId).toBe(rev2.id);
});
