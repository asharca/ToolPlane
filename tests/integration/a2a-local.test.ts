import { testWorkspaceScope } from "../helpers/workspace-scope";
import { workInboxItems, updateInboxReceipt } from "@/lib/work/inbox";
import { POST as decideFromInbox } from "@/app/api/v1/workspaces/[slug]/approvals/[approvalId]/decide/route";
// @vitest-environment node
import { assertDefined } from "../assert-defined";
import {
  runtimeToolApproval,
  decideToolApproval,
  pendingToolApprovals,
  channelToolApprovalReply,
  toolArgumentHash,
} from "@/lib/agents/execution/tool-approvals";
import {
  toolApprovalDecision,
  type ToolApprovalPolicy,
} from "@/lib/agents/tool-approval-policy";
import { handleConversationToolApprovals } from "@/lib/agents/execution/tool-approval-http";
import * as channelRuntime from "@/lib/agents/channel-runtime";
import { piMcpExtensionSource } from "@/lib/agents/sandbox-runtime/mcp-extension";
import { encryptSecretRecord } from "@/lib/security/secrets";
vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key,
}));
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, writeFile, rm, utimes } from "node:fs/promises";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable, Writable } from "node:stream";
import {
  listWorkspaceFiles,
  readWorkspaceFile,
} from "../../scripts/a2a-sandbox-files.mjs";
import { publishTurnOutputs } from "@/lib/agents/execution/outputs";
import { parseSandboxFileList } from "@/lib/a2a/local-sandbox";
import type * as LocalSandbox from "@/lib/a2a/local-sandbox";
import { POST as runtimeToolsPost } from "@/app/api/v1/agent-runtime/tasks/[taskId]/tools/route";
import {
  isolateRevisionRuntime,
  publishFixtureAgentRevision,
} from "./agent-revision-fixture";
import { AgentRevisionConfigSchema } from "@/lib/agents/revision-types";
import { emptyOmpConfig } from "@/lib/agents/omp-config";
import { marketReleaseChecksum } from "@/lib/pi-packages/artifact";
import {
  captureAgentRevisionConfig,
  requireAgentRevision,
} from "@/lib/agents/revisions";
import {
  listPlatformSubagents,
  savePlatformSubagents,
  SubagentSettingsSchema,
} from "@/lib/agents/platform-subagents";
import { upgradeAgentConversationRevision } from "@/lib/agents/conversation-revisions";
import {
  beforeAll,
  beforeEach,
  afterAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  AgentCard,
  Message,
  SendMessageRequest,
  Task,
  TaskState,
} from "@a2a-js/sdk";
import { TaskNotFoundError } from "@a2a-js/sdk/errors";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { db } from "@/lib/db";
import {
  updateTaskUi,
  readTaskUi,
  respondTaskUi,
} from "@/lib/agents/execution/task-ui";
import { publishLocalArtifact } from "@/lib/a2a/local-artifacts";
import { openTaskFile, listTaskFiles, storeTaskFile } from "@/lib/a2a/files";
import {
  getConsoleTaskTree,
  getConsoleMutationTaskTree,
} from "@/lib/a2a/console-tasks";
import { getConsoleContexts } from "@/lib/a2a/console-contexts";
import { getHandoffOptions, submitHandoff } from "@/lib/a2a/console-handoff";
import {
  handleA2AConsoleContexts,
  handleA2AConsoleTasks,
} from "@/lib/a2a/console-http";
import { taskFileSessionDownload } from "@/lib/a2a/file-http";
import { handleConsoleOutputEvents } from "@/lib/agents/execution/live-output-http";
import { createSession } from "@/lib/auth/session";
import {
  createLocalRootGrant,
  childGrant,
  assertLocalGrant,
  LOCAL_LIMITS,
  localOwnerKey,
  localTarget,
} from "@/lib/a2a/local-policy";
import { createEntryPolicy } from "@/lib/agents/execution/entry-policy";
import type { LocalA2AGrant } from "@/lib/a2a/principal";
import {
  submitTask,
  claimTask as claimStoredTask,
  projectPiHarnessProgress,
  finishTask,
  getTask,
  getTaskRow,
  requestCancellation,
  eventsAfter,
  requestWorkEntryCancellation,
  interruptTask,
  recordTaskExecutionStage,
} from "@/lib/a2a/store";
import type { A2ATask, Prisma } from "@prisma/client";
import {
  requestLocalWait,
  requestLocalInput,
  reconcileLocalWaits,
} from "@/lib/a2a/local-continuation";
import { refreshTaskStorage } from "@/lib/a2a/quotas";
import { textArtifact } from "@/lib/a2a/model";
import {
  executeAgentTask as executeStoredTask,
  startAgentWorker,
  stopAgentWorker,
} from "@/lib/agents/execution/worker";
import { getLogContext } from "@/lib/observability/context";
import { recordEvent } from "@/lib/observability/events";
import { getAgentRun } from "@/lib/observability/views/agent-runs";
import {
  createAgentRuntimeToken,
  verifyAgentRuntimeToken,
} from "@/lib/agents/runtime-access";
import type { AgentRuntimeTokenPayload } from "@/lib/agents/runtime-access";
import { assertLocalRuntimeToken } from "@/lib/a2a/local-runtime";
import {
  handleRuntimeTools,
  optionalBuiltinPlatformHandlers,
} from "@/lib/agents/execution/runtime-tools";
import {
  AGENT_OPTIONAL_BUILTIN_TOOLS,
  type AgentOptionalBuiltinTool,
} from "@/lib/agents/runtime-kind";
import { piOptionalPlatformTools } from "@/lib/agents/execution/runtime-tool-catalog";
import { z } from "zod";
import { executeLocalMcpTool } from "@/lib/a2a/local-mcp-tools";
import { withSandboxExecutionLease } from "@/lib/agents/sandbox-execution-gate";
import { isAgentRuntimeGrantCurrent } from "@/lib/agents/runtime-grant";
import {
  latestEntryText,
  agentEntryResult,
  submitAgentEntry,
} from "@/lib/agents/execution/entries";
import { localAgentCard } from "@/lib/a2a/local-http";
import type { TaskExecutor } from "@/lib/agents/execution/executor";
import type * as Worker from "@/lib/agents/execution/worker";
import {
  assertMappedDeployment,
  assertMappedVolume,
  mapTaskSandbox,
  taskSandbox,
} from "./task-sandbox-fixture";
import type * as SandboxRuntime from "@/lib/sandboxes/runtime";
import type * as ProcessSupervisor from "@/lib/process/supervisor";
import type * as AttachmentStorage from "@/lib/attachments/storage";
import { localTaskOptions } from "@/lib/agents/execution/task-options";
import { resolveAgentRuntimeGrant } from "@/lib/agents/runtime-grant";
import { executePiCommunicationTool } from "@/lib/a2a/pi-tools";
import { observeWorkRuntime } from "@/lib/work/run-control";
import { executeLocalTask } from "@/lib/agents/execution/pi-executor";
import { runSandboxAgentTurn } from "@/lib/agents/sandbox-runtime";
import type * as AgentSandboxRuntime from "@/lib/agents/sandbox-runtime";
import { taskRuntimeFailure } from "@/lib/agents/runtime-failure";
import {
  recordEpisode,
  payload as evolutionPayload,
} from "@/lib/agents/evolution/service";
import { recordAgentTaskUsage } from "@/lib/agents/usage";

import {
  taskOutput,
  startTaskOutput,
  publishTaskText,
  publishTaskActivity,
} from "@/lib/agents/execution/live-output";

const consoleCookie = vi.hoisted(() => ({ value: null as string | null }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === "mcp_session" && consoleCookie.value
        ? { value: consoleCookie.value }
        : undefined,
    set: (name: string, value: string) => {
      if (name === "mcp_session") consoleCookie.value = value;
    },
  }),
}));

// Native process I/O is injected; Work admission, claims, tokens and child grants remain real.
vi.mock("@/lib/agents/sandbox-runtime", async (original) => ({
  ...(await original<typeof AgentSandboxRuntime>()),
  runSandboxAgentTurn: vi.fn(),
}));

// PostgreSQL grant, lease, file metadata and artifact publication stay real;
// only attachment bytes are in-memory, so this suite owns no Docker volumes.
const attachmentIO = vi.hoisted(() => ({
  blobs: new Map<string, Uint8Array>(),
}));
vi.mock("@/lib/attachments/storage", async (original) => ({
  ...(await original<typeof AttachmentStorage>()),
  writeWorkspaceAttachment: vi.fn(
    async (input: {
      workspaceId: string;
      objectId: string;
      filename: string;
      body: ReadableStream<Uint8Array>;
      maxBytes: number;
    }) => {
      const bytes = new Uint8Array(
        await new Response(input.body).arrayBuffer(),
      );
      if (bytes.length > input.maxBytes) throw new Error("File too large");
      const storagePath = `objects/${input.objectId}-${input.filename}`;
      attachmentIO.blobs.set(`${input.workspaceId}/${storagePath}`, bytes);
      return {
        storagePath,
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
    },
  ),
  readWorkspaceAttachment: (workspace: string, path: string) => {
    const bytes = attachmentIO.blobs.get(`${workspace}/${path}`);
    if (!bytes) throw new Error("Stored attachment missing");
    return new Blob([Uint8Array.from(bytes)]).stream();
  },
  deleteWorkspaceAttachmentFile: async (workspace: string, path: string) => {
    attachmentIO.blobs.delete(`${workspace}/${path}`);
  },
}));

// Keep PostgreSQL mapping/authorization real; the executor never starts a runtime.
vi.mock("@/lib/sandboxes/runtime", async (original) => {
  const runtime = await original<typeof SandboxRuntime>();
  return {
    ...runtime,
    assertDockerVolumeExists: vi.fn(async (name: string) =>
      assertMappedVolume(name, runtime.sandboxVolumeName),
    ),
  };
});
vi.mock("@/lib/process/supervisor", async (original) => ({
  ...(await original<typeof ProcessSupervisor>()),
  startProcess: vi.fn((id: string) => assertMappedDeployment(id)),
}));
const localSandboxMock = vi.hoisted(() => ({
  listSandboxFiles: null as null | typeof LocalSandbox.listSandboxFiles,
  storeSandboxTaskFile: null as null | typeof LocalSandbox.storeSandboxTaskFile,
}));
vi.mock("@/lib/a2a/local-sandbox", async (original) => {
  const actual = await original<typeof LocalSandbox>();
  return {
    ...actual,
    listSandboxFiles: (
      ...args: Parameters<typeof LocalSandbox.listSandboxFiles>
    ) =>
      localSandboxMock.listSandboxFiles
        ? localSandboxMock.listSandboxFiles(...args)
        : actual.listSandboxFiles(...args),
    storeSandboxTaskFile: (
      ...args: Parameters<typeof LocalSandbox.storeSandboxTaskFile>
    ) =>
      localSandboxMock.storeSandboxTaskFile
        ? localSandboxMock.storeSandboxTaskFile(...args)
        : actual.storeSandboxTaskFile(...args),
  };
});

async function claimTask(id: string) {
  const row = await claimStoredTask(id);
  if (row) await mapTaskSandbox(row);
  return row;
}
async function executeAgentTask(id: string, executor: TaskExecutor) {
  await mapTaskSandbox(await db.a2ATask.findUniqueOrThrow({ where: { id } }));
  return executeStoredTask(id, executor);
}

vi.mock("@/lib/db", async (original) => {
  if (process.env.TOOLPLANE_TEST_PGLITE !== "1") return original();
  const { PrismaClient } = await import("@prisma/client");
  const { PrismaPg } = await import("@prisma/adapter-pg");
  return {
    db: new PrismaClient({
      adapter: new PrismaPg({
        connectionString: process.env.DATABASE_URL,
        max: 1,
      }),
    }),
  };
});
vi.mock("@/lib/agents/execution/worker", async (original) => ({
  ...(await original<typeof Worker>()),
  wakeAgentWorker: vi.fn(),
}));

let ws: string, user: string, otherUser: string, provider: string;
const agents: string[] = [],
  sandboxes: string[] = [];
let grant: LocalA2AGrant;
const request = (text = "Do this task", extra: Record<string, unknown> = {}) =>
  SendMessageRequest.fromJSON({
    message: {
      messageId: randomUUID(),
      role: "ROLE_USER",
      parts: [{ text }],
      ...extra,
    },
    configuration: { returnImmediately: true },
  });
async function root() {
  return claimTask((await submitTask(grant, request())).id).then((r) =>
    assertDefined(r),
  );
}
async function child(parent: A2ATask, index = 1, input = request()) {
  const authority = await childGrant(
    parent.id,
    assertDefined(parent.leaseToken),
    agents[index],
  );
  return {
    grant: authority,
    row: await submitTask(authority, input, {
      parentLeaseToken: assertDefined(parent.leaseToken),
    }),
  };
}
async function runtimeToken(
  parent: A2ATask,
  index = 0,
): Promise<AgentRuntimeTokenPayload> {
  const authority = parent.grant as unknown as LocalA2AGrant;
  const revision = await requireAgentRevision(
    db,
    agents[index],
    authority.agentRevisionId,
  );
  return {
    workspaceId: ws,
    agentId: agents[index],
    agentRevisionId: revision.id,
    ...taskSandbox(parent),
    providerId: assertDefined(revision.config.providerId),
    deploymentIds: [],
    exp: Math.floor(Date.now() / 1000) + 300,
    a2aTaskId: parent.id,
    a2aContextId: parent.contextId,
    a2aLeaseToken: assertDefined(parent.leaseToken),
  };
}
beforeAll(async () => {
  isolateRevisionRuntime();
  process.env.AUTH_SECRET = "local-a2a-test-secret-not-production";
  const stamp = randomUUID();
  user = (
    await db.user.create({
      data: { email: `local-a2a-${stamp}@test.invalid`, passwordHash: "x" },
    })
  ).id;
  otherUser = (
    await db.user.create({
      data: {
        email: `local-a2a-other-${stamp}@test.invalid`,
        passwordHash: "x",
      },
    })
  ).id;
  ws = (
    await db.workspace.create({
      data: {
        slug: `local-a2a-${stamp}`,
        name: "Local A2A test",
        ownerId: user,
        members: { create: { userId: otherUser, role: "member" } },
      },
    })
  ).id;
  provider = (
    await db.modelProvider.create({
      data: {
        workspaceId: ws,
        name: "Fixture",
        format: "openai",
        baseUrl: "https://model.test.invalid",
        apiKey: "fixture-secret-never-serialized",
      },
    })
  ).id;
  for (let i = 0; i < 5; i++) {
    const dep = await db.deployment.create({
      data: { workspaceId: ws, name: `Sandbox ${i}`, source: "config" },
    });
    const sandbox = await db.sandbox.create({
      data: {
        workspaceId: ws,
        deploymentId: dep.id,
        name: `Sandbox ${i}`,
        slug: `s-${i}`,
        kind: "docker",
        network: "isolated",
      },
    });
    const agent = await db.agent.create({
      data: {
        workspaceId: ws,
        name: `Agent ${i}`,
        slug: `a-${i}`,
        runtimeKind: "pi-sdk",
        providerId: provider,
        model: "fixture",
        a2aInternalEnabled: false,
        a2aInboundEnabled: true,
        a2aOutboundEnabled: true,
        sandboxes: { create: { sandboxId: sandbox.id, isDefault: true } },
      },
    });
    agents.push(agent.id);
    sandboxes.push(sandbox.id);
  }
});
beforeEach(async () => {
  consoleCookie.value = null;
  attachmentIO.blobs.clear();
  await db.logEvent.deleteMany({ where: { workspaceId: ws } });
  await db.a2AContext.deleteMany({ where: { workspaceId: ws } });
  await db.conversation.deleteMany({ where: { agent: { workspaceId: ws } } });
  const sessionDeployments = await db.sandbox.findMany({
    where: { workspaceId: ws, config: { path: ["scope"], equals: "session" } },
    select: { deploymentId: true },
  });
  await db.deployment.deleteMany({
    where: {
      id: { in: sessionDeployments.map((sandbox) => sandbox.deploymentId) },
    },
  });
  await db.agentSubAgent.deleteMany({ where: { parentId: { in: agents } } });
  await db.agentSubAgent.createMany({
    data: [
      { parentId: agents[0], childId: agents[1] },
      { parentId: agents[0], childId: agents[2] },
      { parentId: agents[1], childId: agents[3] },
      { parentId: agents[3], childId: agents[4] },
    ],
  });
  await db.agent.updateMany({
    where: { workspaceId: ws },
    data: {
      a2aInternalEnabled: false,
      toolApproval: { mode: "off" },
      subagentMode: "platform",
      nativeSubagentMaxConcurrency: 4,
      nativeSubagentMaxDepth: 3,
      a2aInboundEnabled: true,
      a2aOutboundEnabled: true,
      a2aPolicy: {
        schemaVersion: 1,
        targets: agents.map((targetId) => ({
          kind: "local",
          targetId,
          capabilityIds: [],
          maxCalls: 128,
          maxDepth: 3,
          maxConcurrent: 16,
          timeoutSeconds: 840,
          maxInputBytes: 65_536,
          dataAllowance: "text_only",
        })),
      },
      systemPrompt: null,
    },
  });
  await db.agent.updateMany({
    where: { id: { in: agents } },
    data: { runtimeKind: "pi-sdk" },
  });
  await db.workspace.update({ where: { id: ws }, data: { status: "active" } });
  await db.user.update({ where: { id: user }, data: { status: "active" } });
  // These are database authorization fixtures, not native publication preflight cases.
  // Full publication starts/removes a Docker preflight container per Pi Agent;
  // doing it for all five Agents on every case needlessly repeats identical native work.
  // Capture real grants and append immutable revisions under the real database guards,
  // as in agents-mutations.test.ts. Explicit publication cases still use the full service.
  await db.$transaction(async (tx) => {
    for (const agentId of agents) {
      const owner = await tx.agent.findUniqueOrThrow({
        where: { id: agentId },
        select: { currentRevisionVersion: true },
      });
      const config = await captureAgentRevisionConfig(tx, agentId, {
        kind: "docker",
        image: `fixture@sha256:${"a".repeat(64)}`,
        network: "isolated",
        piVersion: "1.5.2",
        initialSnapshot: null,
        resourceLimits: { memoryBytes: 536870912, cpus: 1, pidsLimit: 128 },
        credentialReferences: [],
      });
      const revision = await tx.agentRevision.create({
        data: {
          agentId,
          version: owner.currentRevisionVersion + 1,
          config: config as Prisma.InputJsonValue,
        },
      });
      await tx.agent.update({
        where: { id: agentId },
        data: { currentRevisionVersion: revision.version },
      });
    }
  });
  grant = await createLocalRootGrant(ws, agents[0], user);
});
afterAll(async () => {
  stopAgentWorker();
  if (ws) {
    await db.logEvent.deleteMany({ where: { workspaceId: ws } });
    await db.auditEvent.deleteMany({ where: { workspaceId: ws } });
    await db.a2AContext.deleteMany({ where: { workspaceId: ws } });
    await db.conversation.deleteMany({ where: { agent: { workspaceId: ws } } });
    await db.workspace.delete({ where: { id: ws } });
  }
  await db.user.deleteMany({
    where: { id: { in: [user, otherUser].filter(Boolean) } },
  });
  await db.$disconnect();
});

describe("local Agent authorization and native continuations", () => {
  it("keeps a pinned local grant after clearing only its unapplied draft provider", async () => {
    await db.agent.update({
      where: { id: agents[0] },
      data: { providerId: null },
    });
    try {
      await assertLocalGrant(grant);
      expect(await localTarget(db, ws, agents[0])).toMatchObject({
        agentRevisionId: grant.agentRevisionId,
        providerId: provider,
      });
      expect(await createLocalRootGrant(ws, agents[0], user)).toMatchObject({
        agentRevisionId: grant.agentRevisionId,
      });
    } finally {
      await db.agent.update({
        where: { id: agents[0] },
        data: { providerId: provider },
      });
    }
  });

  it("rejects a pinned local grant when its provider credentials are disabled", async () => {
    const pinnedProvider = await db.modelProvider.findUniqueOrThrow({
      where: { id: provider },
      select: { apiKey: true },
    });
    await db.modelProvider.update({
      where: { id: provider },
      data: { apiKey: " " },
    });
    try {
      await expect(assertLocalGrant(grant)).rejects.toBeInstanceOf(
        TaskNotFoundError,
      );
      await expect(
        createLocalRootGrant(ws, agents[0], user),
      ).rejects.toBeInstanceOf(TaskNotFoundError);
    } finally {
      await db.modelProvider.update({
        where: { id: provider },
        data: { apiKey: pinnedProvider.apiKey },
      });
    }
  });

  it("distinguishes an unstarted task deadline from an execution failure", async () => {
    const queued = await submitTask(grant, request());
    await db.a2ATask.update({
      where: { id: queued.id },
      data: { deadlineAt: new Date(0) },
    });
    await interruptTask(queued.id, "Task deadline exceeded.");
    const result = await getTask(grant, queued.id);
    expect(result.status?.state).toBe(TaskState.TASK_STATE_FAILED);
    expect(taskRuntimeFailure(result)?.code).toBe("PI_TASK_QUEUE_TIMEOUT");
    expect(() => agentEntryResult(result, "/task")).toThrow(
      "PI_TASK_QUEUE_TIMEOUT",
    );
  });

  it("does not report an expired execution as an unrelated runtime failure", async () => {
    const running = await root();
    await db.a2ATask.update({
      where: { id: running.id },
      data: { deadlineAt: new Date(0) },
    });
    await finishTask(
      running.id,
      assertDefined(running.leaseToken),
      TaskState.TASK_STATE_FAILED,
      "PI_EXECUTION_FAILED: private error",
    );
    expect(taskRuntimeFailure(await getTask(grant, running.id))?.code).toBe(
      "PI_TASK_TIMEOUT",
    );
  });

  it("records preparation before a task is claimed", async () => {
    const queued = await submitTask(grant, request());
    await recordTaskExecutionStage(queued.id, null, "preparing");
    await db.a2ATask.update({
      where: { id: queued.id },
      data: { deadlineAt: new Date(0) },
    });
    await interruptTask(queued.id, "Task deadline exceeded.");
    expect(taskRuntimeFailure(await getTask(grant, queued.id))?.code).toBe(
      "PI_TASK_PREPARATION_TIMEOUT",
    );
  });

  it.each([
    ["preparing", "PI_TASK_PREPARATION_TIMEOUT"],
    ["waiting-model", "PI_TASK_MODEL_TIMEOUT"],
    ["generating", "PI_TASK_GENERATION_TIMEOUT"],
    ["tool-running", "PI_TASK_TOOL_TIMEOUT"],
  ] as const)(
    "retains the last observed %s stage through UI updates and stale callbacks",
    async (stage, code) => {
      const running = await root();
      const lease = assertDefined(running.leaseToken);
      await recordTaskExecutionStage(running.id, lease, stage);
      await updateTaskUi(await runtimeToken(running), {
        action: "todos",
        todos: [],
      });
      await recordTaskExecutionStage(running.id, "stale-lease", "generating");
      await db.a2ATask.update({
        where: { id: running.id },
        data: { deadlineAt: new Date(0) },
      });
      await recordTaskExecutionStage(running.id, lease, "preparing");
      await finishTask(
        running.id,
        lease,
        TaskState.TASK_STATE_FAILED,
        "PI_EXECUTION_FAILED: private runtime exception",
      );
      const result = await getTask(grant, running.id);
      expect(taskRuntimeFailure(result)?.code).toBe(code);
      expect(JSON.stringify(Task.toJSON(result))).not.toContain(
        "private runtime exception",
      );
      await recordTaskExecutionStage(running.id, null, "queued");
      expect(taskRuntimeFailure(await getTask(grant, running.id))?.code).toBe(
        code,
      );
    },
  );

  it("keeps explicit cancellation ahead of a simultaneous deadline", async () => {
    const running = await root();
    await requestCancellation(grant, running.id);
    await db.a2ATask.update({
      where: { id: running.id },
      data: { deadlineAt: new Date(0) },
    });
    const finished = await finishTask(
      running.id,
      assertDefined(running.leaseToken),
      TaskState.TASK_STATE_FAILED,
      "PI_EXECUTION_FAILED: Agent task execution failed. No automatic replay was performed.",
    );
    expect(finished).toEqual({
      state: TaskState.TASK_STATE_CANCELED,
      detail: undefined,
    });
    const result = await getTask(grant, running.id);
    expect(result.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    expect(result.status?.message).toBeUndefined();
    expect(taskRuntimeFailure(result)).toBeUndefined();
    expect(JSON.stringify(Task.toJSON(result))).not.toContain(
      "PI_EXECUTION_FAILED",
    );

    const queued = await submitTask(grant, request());
    await db.a2ATask.update({
      where: { id: queued.id },
      data: { cancelRequestedAt: new Date() },
    });
    await interruptTask(
      queued.id,
      "PI_SANDBOX_PREPARATION_FAILED: The Agent sandbox could not be prepared.",
    );
    const interrupted = await getTask(grant, queued.id);
    expect(interrupted.status?.state).toBe(TaskState.TASK_STATE_CANCELED);
    expect(interrupted.status?.message).toBeUndefined();
    expect(JSON.stringify(Task.toJSON(interrupted))).not.toContain(
      "PI_SANDBOX_PREPARATION_FAILED",
    );
  });

  it("projects bound native progress without spending journal sequence or event storage", async () => {
    const running = await root();
    const operationId = randomUUID();
    const leaseToken = assertDefined(running.leaseToken);
    await db.a2ATask.update({
      where: { id: running.id },
      data: {
        executionBackend: "pi-harness",
        nativeOperationId: operationId,
        sequence: 129,
      },
    });
    const eventCount = await db.a2AEvent.count({
      where: { taskId: running.id },
    });
    await db.$transaction((tx) => refreshTaskStorage(tx, running.id));
    await projectPiHarnessProgress(
      running.id,
      leaseToken,
      operationId,
      "Still working",
    );
    const projected = await getTaskRow(grant, running.id);
    expect(projected.sequence).toBe(129);
    expect(projected.storageBytes).toBeGreaterThan(0);
    expect(
      Task.fromJSON(projected.snapshot).status?.message?.parts[0]?.content,
    ).toEqual({ $case: "text", value: "Still working" });
    expect(await db.a2AEvent.count({ where: { taskId: running.id } })).toBe(
      eventCount,
    );
    for (const [token, operation] of [
      ["stale-lease", operationId],
      [leaseToken, randomUUID()],
    ] as const) {
      await projectPiHarnessProgress(
        running.id,
        token,
        operation,
        "Stale update",
      );
      const unchanged = await getTaskRow(grant, running.id);
      expect(unchanged.snapshot).toEqual(projected.snapshot);
      expect(unchanged.sequence).toBe(129);
      expect(unchanged.storageBytes).toBe(projected.storageBytes);
    }
    expect(await db.a2AEvent.count({ where: { taskId: running.id } })).toBe(
      eventCount,
    );
  });

  it("admits configured execution capacity plus a bounded queue and frees canceled slots", async () => {
    const key = "agents.concurrency";
    const previous = await db.systemSetting.findUnique({ where: { key } });
    const maxTotal = 20;
    const value = JSON.stringify({ maxPerAgent: maxTotal, maxTotal });
    await db.systemSetting.upsert({
      where: { key },
      create: { key, value },
      update: { value },
    });
    try {
      const tasks: A2ATask[] = [];
      for (
        let index = 0;
        index < maxTotal + LOCAL_LIMITS.queuedPerWorkspace;
        index++
      )
        tasks.push(await submitTask(grant, request()));
      expect(tasks.at(-1)?.state).toBe(TaskState.TASK_STATE_SUBMITTED);
      await expect(submitTask(grant, request())).rejects.toThrow(
        "Local task capacity reached",
      );
      await requestCancellation(grant, tasks[0].id);
      const replacement = await submitTask(grant, request());
      expect(replacement.state).toBe(TaskState.TASK_STATE_SUBMITTED);
      expect(replacement.id).not.toBe(tasks[0].id);
    } finally {
      if (previous)
        await db.systemSetting.update({
          where: { key },
          data: { value: previous.value },
        });
      else await db.systemSetting.deleteMany({ where: { key } });
    }
  });
  it("reflects persisted Agent descriptions and Agent-invocable Skills in the Card", async () => {
    const previousOrigin = process.env.NEXT_PUBLIC_APP_URL;
    const skillSlug = `a2a-card-${randomUUID()}`;
    let skillId: string | undefined, installedSkillId: string | undefined;
    process.env.NEXT_PUBLIC_APP_URL = "https://toolplane.test";
    try {
      const skill = await db.skill.create({
        data: {
          slug: skillSlug,
          name: "Card review",
          description: "Review code for security issues.",
        },
      });
      skillId = skill.id;
      const installedSkill = await db.installedSkill.create({
        data: { workspaceId: ws, skillId: skill.id, agentInvocable: true },
      });
      installedSkillId = installedSkill.id;
      await db.agentSkill.create({
        data: { agentId: agents[0], installedSkillId },
      });
      await db.agent.update({
        where: { id: agents[0] },
        data: { systemPrompt: "private-card-instructions" },
      });
      await publishFixtureAgentRevision(ws, agents[0]);
      const authority = await createLocalRootGrant(ws, agents[0], user);
      await db.agent.update({
        where: { id: agents[0] },
        data: { description: "  Review code and identify security risks.  " },
      });
      const card = AgentCard.fromJSON(
        AgentCard.toJSON(await localAgentCard(authority)),
      );
      expect(card.description).toBe("Review code and identify security risks.");
      expect(card.skills).toHaveLength(1);
      expect(card.skills[0]).toMatchObject({
        id: installedSkill.id,
        name: skill.name,
        description: skill.description,
        tags: [skill.slug],
      });
      expect(card.version).toBe(authority.targetBinding);
      expect(JSON.stringify(card)).not.toContain("private-card-instructions");
      expect(JSON.stringify(card)).not.toContain(
        "fixture-secret-never-serialized",
      );
      await assertLocalGrant(authority);
      await expect(
        localAgentCard({ ...authority, workspaceId: randomUUID() }),
      ).rejects.toBeInstanceOf(TaskNotFoundError);
      await db.agent.update({
        where: { id: agents[0] },
        data: { description: " \t\n " },
      });
      expect((await localAgentCard(authority)).description.trim()).not.toBe("");
      await assertLocalGrant(authority);
    } finally {
      if (installedSkillId)
        await db.installedSkill.delete({ where: { id: installedSkillId } });
      if (skillId) await db.skill.delete({ where: { id: skillId } });
      await db.agent.update({
        where: { id: agents[0] },
        data: { description: null },
      });
      if (previousOrigin === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
      else process.env.NEXT_PUBLIC_APP_URL = previousOrigin;
    }
  });
  it("creates no public client, endpoint, AgentRun or private Conversation", async () => {
    const before = await db.agentRun.count();
    const parent = await root();
    await child(parent);
    expect(
      await db.agentApiClient.count({
        where: { endpoint: { workspaceId: ws } },
      }),
    ).toBe(0);
    expect(await db.agentEndpoint.count({ where: { workspaceId: ws } })).toBe(
      0,
    );
    expect(
      await db.conversation.count({ where: { agentId: { in: agents } } }),
    ).toBe(0);
    expect(await db.agentRun.count()).toBe(before);
    const ctx = await db.a2AContext.findUniqueOrThrow({
      where: { id: parent.contextId },
    });
    expect(ctx).toMatchObject({
      targetKind: "local",
      workspaceId: ws,
      agentId: agents[0],
      endpointId: null,
      clientId: null,
      revisionId: null,
    });
    expect(JSON.stringify(parent.grant)).not.toContain("fixture-secret");
  });
  it("isolates account roots and separate parent tasks", async () => {
    const parent = await root();
    const delegated = await child(parent);
    const other = await createLocalRootGrant(ws, agents[0], otherUser);
    await expect(getTask(other, parent.id)).rejects.toBeInstanceOf(
      TaskNotFoundError,
    );
    await expect(getTask(grant, delegated.row.id)).rejects.toBeInstanceOf(
      TaskNotFoundError,
    );
    const second = await root();
    const secondGrant = await childGrant(
      second.id,
      assertDefined(second.leaseToken),
      agents[1],
    );
    await expect(getTask(secondGrant, delegated.row.id)).rejects.toBeInstanceOf(
      TaskNotFoundError,
    );
  });
  it("authorizes delegation by the parent's edge, not the child's inbound switch", async () => {
    await db.agent.update({
      where: { id: agents[1] },
      data: { a2aInternalEnabled: false, a2aInboundEnabled: false },
    });
    const parent = await root();
    const delegated = await child(parent);
    expect(
      (await getTask(delegated.grant, delegated.row.id)).status?.state,
    ).toBe(TaskState.TASK_STATE_SUBMITTED);
    await assertLocalGrant(delegated.grant);
    // Direct ingress to the child still requires its own inbound opt-in.
    await expect(
      createLocalRootGrant(ws, agents[1], user),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
    await db.agentSubAgent.delete({
      where: { parentId_childId: { parentId: agents[0], childId: agents[1] } },
    });
    await expect(assertLocalGrant(delegated.grant)).rejects.toBeInstanceOf(
      TaskNotFoundError,
    );
    await expect(child(parent)).rejects.toBeInstanceOf(TaskNotFoundError);
    await expect(
      childGrant(parent.id, assertDefined(parent.leaseToken), randomUUID()),
    ).rejects.toThrow();
    await expect(
      childGrant(parent.id, assertDefined(parent.leaseToken), agents[4]),
    ).rejects.toThrow();
  });
  it("rejects root cycles, excessive depth and forged current-run leases", async () => {
    const parent = await root();
    const b = await child(parent);
    const bRun = assertDefined(await claimTask(b.row.id));
    await expect(
      childGrant(bRun.id, assertDefined(bRun.leaseToken), agents[0]),
    ).rejects.toThrow();
    await expect(childGrant(parent.id, "wrong", agents[1])).rejects.toThrow();
    await expect(
      submitTask(b.grant, request(), { parentLeaseToken: "wrong" }),
    ).rejects.toThrow();
    const c = await childGrant(
      bRun.id,
      assertDefined(bRun.leaseToken),
      agents[3],
    );
    const cRun = assertDefined(
      await claimTask(
        (
          await submitTask(c, request(), {
            parentLeaseToken: assertDefined(bRun.leaseToken),
          })
        ).id,
      ),
    );
    const d = await childGrant(
      cRun.id,
      assertDefined(cRun.leaseToken),
      agents[4],
    );
    const dRun = assertDefined(
      await claimTask(
        (
          await submitTask(d, request(), {
            parentLeaseToken: assertDefined(cRun.leaseToken),
          })
        ).id,
      ),
    );
    await expect(
      childGrant(dRun.id, assertDefined(dRun.leaseToken), agents[2]),
    ).rejects.toThrow();
  });
  it("keeps the parent WORKING, releases its lease and resumes once after a parallel join", async () => {
    const parent = await root();
    const b = await child(parent, 1);
    const c = await child(parent, 2);
    await requestLocalWait(parent.id, assertDefined(parent.leaseToken), [
      b.row.id,
      c.row.id,
    ]);
    await finishTask(
      parent.id,
      assertDefined(parent.leaseToken),
      3,
      undefined,
      textArtifact("Waiting for specialists"),
    );
    expect(await getTaskRow(grant, parent.id)).toMatchObject({
      phase: "waiting",
      state: 2,
      leaseToken: null,
      resumeCount: 0,
    });
    const bRun = assertDefined(await claimTask(b.row.id));
    await finishTask(
      bRun.id,
      assertDefined(bRun.leaseToken),
      3,
      undefined,
      textArtifact("Review result"),
    );
    await reconcileLocalWaits();
    expect((await getTaskRow(grant, parent.id)).phase).toBe("waiting");
    const cRun = assertDefined(await claimTask(c.row.id));
    await finishTask(
      cRun.id,
      assertDefined(cRun.leaseToken),
      3,
      undefined,
      textArtifact("Test result"),
    );
    await reconcileLocalWaits();
    await reconcileLocalWaits();
    const resumed = assertDefined(await claimTask(parent.id));
    expect(resumed.resumeCount).toBe(1);
    expect(resumed.leaseToken).not.toBe(parent.leaseToken);
    expect(await claimTask(parent.id)).toBeNull();
    expect(
      JSON.stringify(Task.fromJSON(resumed.snapshot).history.at(-1)),
    ).toContain("Review result");
    expect(
      JSON.stringify(Task.fromJSON(resumed.snapshot).history.at(-1)),
    ).toContain("Test result");
    await finishTask(
      parent.id,
      assertDefined(resumed.leaseToken),
      3,
      undefined,
      textArtifact("Combined report"),
    );
    expect((await getTask(grant, parent.id)).status?.state).toBe(3);
    expect((await eventsAfter(grant, parent.id, 0)).length).toBeGreaterThan(4);
  });
  it("supports question → parent continuation → child continuation with the same task ID", async () => {
    const parent = await root();
    const b = await child(parent);
    await requestLocalWait(parent.id, assertDefined(parent.leaseToken), [
      b.row.id,
    ]);
    await finishTask(parent.id, assertDefined(parent.leaseToken), 3);
    const run = assertDefined(await claimTask(b.row.id));
    await requestLocalInput(
      run.id,
      assertDefined(run.leaseToken),
      "Which branch?",
    );
    await finishTask(run.id, assertDefined(run.leaseToken), 3);
    expect((await getTask(b.grant, run.id)).status?.state).toBe(6);
    await reconcileLocalWaits();
    const resumed = assertDefined(await claimTask(parent.id));
    const continuedGrant = await childGrant(
      parent.id,
      assertDefined(resumed.leaseToken),
      agents[1],
    );
    const continued = await submitTask(
      continuedGrant,
      request("main", { taskId: run.id }),
      { parentLeaseToken: assertDefined(resumed.leaseToken) },
    );
    expect(continued.id).toBe(run.id);
    expect(continued.deadlineAt).toEqual(run.deadlineAt);
    const next = assertDefined(await claimTask(run.id));
    await finishTask(
      run.id,
      assertDefined(next.leaseToken),
      3,
      undefined,
      textArtifact("Reviewed main"),
    );
    await finishTask(
      parent.id,
      assertDefined(resumed.leaseToken),
      3,
      undefined,
      textArtifact("Done"),
    );
    expect((await getTask(grant, parent.id)).status?.state).toBe(3);
  });
  it("cannot turn an executor crash after requesting input or wait into a pause", async () => {
    const parent = await root();
    await requestLocalInput(
      parent.id,
      assertDefined(parent.leaseToken),
      "More information?",
    );
    await finishTask(
      parent.id,
      assertDefined(parent.leaseToken),
      TaskState.TASK_STATE_FAILED,
      "Executor failed",
    );
    expect((await getTask(grant, parent.id)).status?.state).toBe(4);
  });
  it("automatically joins outstanding children when the parent ends its turn early", async () => {
    const parent = await root();
    await child(parent);
    await finishTask(
      parent.id,
      assertDefined(parent.leaseToken),
      3,
      undefined,
      textArtifact("Submitted"),
    );
    expect(await getTaskRow(grant, parent.id)).toMatchObject({
      state: 2,
      phase: "waiting",
      leaseToken: null,
    });
  });
  it("rejects waiting on foreign, unrelated or self tasks", async () => {
    const parent = await root();
    const other = await root();
    const foreign = await child(other);
    await expect(
      requestLocalWait(parent.id, assertDefined(parent.leaseToken), [
        foreign.row.id,
      ]),
    ).rejects.toThrow();
    await expect(
      requestLocalWait(parent.id, assertDefined(parent.leaseToken), [
        parent.id,
      ]),
    ).rejects.toThrow();
  });
  it("cascades cancellation and never reports an active child stopped before acknowledgment", async () => {
    const parent = await root();
    const b = await child(parent);
    const c = await child(parent, 2);
    const bRun = assertDefined(await claimTask(b.row.id));
    await requestLocalWait(parent.id, assertDefined(parent.leaseToken), [
      b.row.id,
      c.row.id,
    ]);
    await finishTask(parent.id, assertDefined(parent.leaseToken), 3);
    expect((await requestCancellation(grant, parent.id)).status?.state).toBe(5);
    expect(
      await db.a2ATask.findUnique({ where: { id: b.row.id } }),
    ).toMatchObject({ state: 2, cancelRequestedAt: expect.any(Date) });
    expect(
      (await db.a2ATask.findUniqueOrThrow({ where: { id: c.row.id } })).state,
    ).toBe(5);
    await finishTask(
      bRun.id,
      assertDefined(bRun.leaseToken),
      3,
      undefined,
      textArtifact("must not publish"),
    );
    expect(
      Task.fromJSON(
        (await db.a2ATask.findUniqueOrThrow({ where: { id: b.row.id } }))
          .snapshot,
      ).artifacts,
    ).toEqual([]);
  });
  it("revalidates actor, ancestor edges and configuration before resuming", async () => {
    const parent = await root();
    const b = await child(parent);
    await requestLocalWait(parent.id, assertDefined(parent.leaseToken), [
      b.row.id,
    ]);
    await finishTask(parent.id, assertDefined(parent.leaseToken), 3);
    await db.agentSubAgent.delete({
      where: { parentId_childId: { parentId: agents[0], childId: agents[1] } },
    });
    await expect(assertLocalGrant(b.grant)).rejects.toThrow();
    await reconcileLocalWaits();
    expect((await getTask(grant, parent.id)).status?.state).toBe(4);
    const fresh = await createLocalRootGrant(ws, agents[0], user);
    await db.user.update({
      where: { id: user },
      data: { status: "suspended" },
    });
    await expect(assertLocalGrant(fresh)).rejects.toThrow();
  });
  it("does not let waiting renew the root deadline or inflate task budgets", async () => {
    const parent = await root();
    const b = await child(parent);
    expect(b.row.deadlineAt.getTime()).toBeLessThanOrEqual(
      parent.deadlineAt.getTime(),
    );
    await requestLocalWait(parent.id, assertDefined(parent.leaseToken), [
      b.row.id,
    ]);
    await finishTask(parent.id, assertDefined(parent.leaseToken), 3);
    await db.a2ATask.update({
      where: { id: parent.id },
      data: { deadlineAt: new Date(0) },
    });
    await reconcileLocalWaits();
    expect((await getTask(grant, parent.id)).status?.state).toBe(4);
  });
  it("revokes task model/MCP credentials on suspension and prevents stale-lease publication", async () => {
    const parent = await root();
    const token = await runtimeToken(parent);
    await assertLocalRuntimeToken(token);
    expect(await isAgentRuntimeGrantCurrent(token)).toBe(true);
    const b = await child(parent);
    await requestLocalWait(parent.id, assertDefined(parent.leaseToken), [
      b.row.id,
    ]);
    await finishTask(parent.id, assertDefined(parent.leaseToken), 3);
    await expect(assertLocalRuntimeToken(token)).rejects.toThrow();
    expect(await isAgentRuntimeGrantCurrent(token)).toBe(false);
    await finishTask(
      parent.id,
      assertDefined(parent.leaseToken),
      3,
      undefined,
      textArtifact("stale result"),
    );
    expect((await getTask(grant, parent.id)).artifacts).toEqual([]);
  });
  it("uses the official MCP client/transport with task-scoped credentials", async () => {
    const parent = await root();
    const token = await createAgentRuntimeToken(await runtimeToken(parent));
    const url = `https://toolplane.test/api/v1/agent-runtime/tasks/${parent.id}/tools`;
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: async (input, init) => {
        const req = new Request(input, init);
        return req.method === "POST"
          ? handleRuntimeTools(req, parent.id)
          : new Response(null, { status: 405 });
      },
    });
    const client = new Client({ name: "local-a2a-test", version: "1" });
    try {
      await client.connect(transport);
      const args = {
        target: `agent:${agents[1]}`,
        message: "Do this task",
        messageId: randomUUID(),
        wait: false,
      };
      const result = await client.callTool({
        name: "pi_a2a_submit",
        arguments: args,
      });
      expect(result.isError).toBe(false);
      const acceptedContent = result.content as Array<{
        type: string;
        text?: string;
      }>;
      const accepted = JSON.parse(
        assertDefined(assertDefined(acceptedContent[0]).text),
      ) as {
        taskId: string;
      };
      expect(accepted.taskId).toEqual(expect.any(String));
      const status = await client.callTool({
        name: "pi_a2a_status",
        arguments: { target: args.target, taskId: accepted.taskId },
      });
      expect(status.isError).toBe(false);
      expect(JSON.stringify(status)).toContain("TASK_STATE_SUBMITTED");
      expect(JSON.stringify(result)).not.toContain("fixture-secret");
      const event = await db.logEvent.findFirstOrThrow({
        where: {
          workspaceId: ws,
          eventName: "a2a.request",
          toolName: "pi_a2a_submit",
        },
        include: { detail: true },
      });
      expect(event).toMatchObject({
        actorId: user,
        agentId: agents[0],
        httpStatus: null,
        outcome: "success",
        attributes: {
          data: {
            a2a: {
              direction: "internal",
              transport: "mcp",
              taskId: parent.id,
              rootTaskId: parent.id,
            },
          },
        },
      });
      expect(event.detail?.data).toMatchObject({
        workspaceMcpPayload: false,
        payload: { request: args, response: result, responseComplete: true },
      });
      expect(JSON.stringify(event)).not.toContain(token);
      const rejectedArgs = {
        target: `agent:${agents[1]}`,
        taskId: randomUUID(),
      };
      const rejected = await client.callTool({
        name: "pi_a2a_status",
        arguments: rejectedArgs,
      });
      expect(rejected.isError).toBe(true);
      const failure = await db.logEvent.findFirstOrThrow({
        where: {
          workspaceId: ws,
          eventName: "a2a.request",
          toolName: "pi_a2a_status",
          // The earlier successful status call has the same tool name.
          detail: {
            is: {
              data: {
                path: ["payload", "request", "taskId"],
                equals: rejectedArgs.taskId,
              },
            },
          },
        },
        include: { detail: true },
      });
      expect(failure).toMatchObject({
        outcome: "error",
        httpStatus: null,
        attributes: { data: { a2a: { taskId: parent.id } } },
      });
      expect(failure.detail?.data).toMatchObject({
        payload: { request: rejectedArgs, response: rejected },
      });
    } finally {
      await client.close();
    }
  });
  it("waits for a platform child's result and mirrors it into the parent's sub-agent activity", async () => {
    const parent = await root();
    const token = await createAgentRuntimeToken(await runtimeToken(parent));
    const transport = new StreamableHTTPClientTransport(
      new URL(
        `https://toolplane.test/api/v1/agent-runtime/tasks/${parent.id}/tools`,
      ),
      {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
        fetch: async (input, init) => {
          const req = new Request(input, init);
          return req.method === "POST"
            ? handleRuntimeTools(req, parent.id)
            : new Response(null, { status: 405 });
        },
      },
    );
    const client = new Client({ name: "local-a2a-wait-test", version: "1" });
    try {
      await client.connect(transport);
      const submitted = client.callTool({
        name: "pi_a2a_submit",
        arguments: {
          target: `agent:${agents[1]}`,
          message: "Return the marker",
          messageId: randomUUID(),
        },
      });
      // The child row is created inside the in-flight tool call and the server waits on
      // real Postgres state, so fake timers cannot drive this; poll for the row briefly.
      let childRow: A2ATask | null = null;
      for (let attempt = 0; !childRow && attempt < 100; attempt++) {
        childRow = await db.a2ATask.findFirst({
          where: { parentTaskId: parent.id },
        });
        if (!childRow) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const run = assertDefined(await claimTask(assertDefined(childRow).id));
      await finishTask(
        run.id,
        assertDefined(run.leaseToken),
        TaskState.TASK_STATE_COMPLETED,
        undefined,
        textArtifact("child marker 42"),
      );
      const result = await submitted;
      expect(result.isError).toBe(false);
      const content = result.content as Array<{ text?: string }>;
      const body = JSON.parse(
        assertDefined(assertDefined(content[0]).text),
      ) as {
        taskId: string;
        pending?: boolean;
        task: unknown;
      };
      expect(body.taskId).toBe(run.id);
      expect(body.pending).toBeUndefined();
      expect(Task.fromJSON(body.task).status?.state).toBe(
        TaskState.TASK_STATE_COMPLETED,
      );
      expect(JSON.stringify(body.task)).toContain("child marker 42");
      const view = await readTaskUi(
        { workspaceId: ws, actorId: user, agentId: agents[0], slug: "fixture" },
        parent.id,
        parent.id,
      );
      expect(view.activities).toEqual([
        expect.objectContaining({
          type: "tool",
          status: "completed",
          toolCallId: `platform-child:${run.id}`,
          source: { subagentId: run.id, subagentName: "Agent 1" },
          output: "child marker 42",
        }),
      ]);
    } finally {
      await client.close();
    }
  });
  it("blocks ordinary runtime tokens and cross-task MCP access", async () => {
    const parent = await root();
    const payload = await runtimeToken(parent);
    const ordinary = {
      ...payload,
      a2aTaskId: undefined,
      a2aLeaseToken: undefined,
    };
    await expect(
      executeLocalMcpTool(ordinary, "a2a_list_agents", {}),
    ).rejects.toThrow();
    const other = await root();
    const otherPayload = await runtimeToken(other);
    expect(otherPayload.sandboxId).not.toBe(payload.sandboxId);
    for (const invalid of [
      { ...payload, a2aContextId: undefined },
      { ...payload, a2aContextId: other.contextId },
      { ...payload, sandboxId: sandboxes[0] },
      { ...payload, a2aLeaseToken: assertDefined(other.leaseToken) },
    ]) {
      await expect(assertLocalRuntimeToken(invalid)).rejects.toBeInstanceOf(
        TaskNotFoundError,
      );
      expect(await isAgentRuntimeGrantCurrent(invalid)).toBe(false);
    }
    const token = await createAgentRuntimeToken(payload);
    const req = new Request("https://toolplane.test/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect((await handleRuntimeTools(req, "wrong-task")).status).toBe(401);
  });
  it("enforces a root-wide task count including completed child work", async () => {
    const parent = await root();
    for (let i = 1; i < LOCAL_LIMITS.tasksPerRoot; i++) {
      const b = await child(parent);
      const run = assertDefined(await claimTask(b.row.id));
      await finishTask(run.id, assertDefined(run.leaseToken), 3);
    }
    await expect(child(parent)).rejects.toThrow("capacity");
    expect(await db.a2ATask.count({ where: { rootTaskId: parent.id } })).toBe(
      LOCAL_LIMITS.tasksPerRoot,
    );
  });
  it.skipIf(process.env.TOOLPLANE_TEST_PGLITE === "1")(
    "atomically claims one parent continuation under PostgreSQL concurrency",
    async () => {
      const parent = await root();
      const b = await child(parent);
      const run = assertDefined(await claimTask(b.row.id));
      await finishTask(run.id, assertDefined(run.leaseToken), 3);
      await requestLocalWait(parent.id, assertDefined(parent.leaseToken), [
        b.row.id,
      ]);
      await finishTask(parent.id, assertDefined(parent.leaseToken), 3);
      const claimed = await Promise.all([
        claimTask(parent.id),
        claimTask(parent.id),
        claimTask(parent.id),
      ]);
      expect(claimed.filter(Boolean)).toHaveLength(1);
    },
  );
  it("runs a durable parent-child-parent cycle through the native Worker port", async () => {
    const initial = await submitTask(grant, request());
    let childId = "";
    await executeAgentTask(initial.id, async (parent, signal) => {
      signal.throwIfAborted();
      const b = await child(parent);
      childId = b.row.id;
      await requestLocalWait(parent.id, assertDefined(parent.leaseToken), [
        childId,
      ]);
      return { state: 3, artifact: textArtifact("Delegated") };
    });
    await executeAgentTask(childId, async () => ({
      state: 3,
      artifact: textArtifact("Specialist result"),
    }));
    await reconcileLocalWaits();
    await executeAgentTask(initial.id, async (resumed) => {
      expect(
        Message.toJSON(
          assertDefined(Task.fromJSON(resumed.snapshot).history.at(-1)),
        ),
      ).toMatchObject({ role: "ROLE_USER" });
      return { state: 3, artifact: textArtifact("Combined answer") };
    });
    expect((await getTask(grant, initial.id)).status?.state).toBe(3);
  });
  it("preserves waiting work across restart, but fails uncertain executing children instead of replaying them", async () => {
    const parent = await root();
    const b = await child(parent);
    await claimTask(b.row.id);
    await requestLocalWait(parent.id, assertDefined(parent.leaseToken), [
      b.row.id,
    ]);
    await finishTask(parent.id, assertDefined(parent.leaseToken), 3);
    await startAgentWorker();
    stopAgentWorker();
    expect(await getTaskRow(grant, parent.id)).toMatchObject({
      state: 2,
      phase: "waiting",
    });
    expect(
      (await db.a2ATask.findUniqueOrThrow({ where: { id: b.row.id } })).state,
    ).toBe(4);
  });
  it("automatically rejoins a child question even when the parent forgot to explicitly await", async () => {
    const parent = await root();
    const delegated = await child(parent);
    const executing = assertDefined(await claimTask(delegated.row.id));
    await requestLocalInput(
      executing.id,
      assertDefined(executing.leaseToken),
      "Which branch?",
    );
    await finishTask(
      executing.id,
      assertDefined(executing.leaseToken),
      TaskState.TASK_STATE_COMPLETED,
    );
    await finishTask(
      parent.id,
      assertDefined(parent.leaseToken),
      TaskState.TASK_STATE_COMPLETED,
      undefined,
      textArtifact("I delegated it."),
    );
    expect(await getTaskRow(grant, parent.id)).toMatchObject({
      state: TaskState.TASK_STATE_WORKING,
      phase: "resumable",
      leaseToken: null,
    });
    const resumed = assertDefined(await claimTask(parent.id));
    expect(JSON.stringify(resumed.snapshot)).toContain("Which branch?");
  });
  it("revalidates local authority before committing a successful executor result", async () => {
    const parent = await root();
    await db.agent.update({
      where: { id: agents[0] },
      data: { a2aInboundEnabled: false },
    });
    await expect(
      finishTask(
        parent.id,
        assertDefined(parent.leaseToken),
        TaskState.TASK_STATE_COMPLETED,
        undefined,
        textArtifact("late"),
      ),
    ).rejects.toThrow();
    await finishTask(
      parent.id,
      assertDefined(parent.leaseToken),
      TaskState.TASK_STATE_FAILED,
    );
    expect(
      (await db.a2ATask.findUniqueOrThrow({ where: { id: parent.id } })).state,
    ).toBe(TaskState.TASK_STATE_FAILED);
  });
  it("keeps a busy local sandbox task queued instead of failing or replaying it", async () => {
    await startAgentWorker();
    try {
      const queued = await submitTask(grant, request());
      let release!: () => void;
      const lock = withSandboxExecutionLease(
        (await mapTaskSandbox(await getTaskRow(grant, queued.id))).sandboxId,
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      const executor = vi.fn(async () => ({
        state: TaskState.TASK_STATE_COMPLETED,
        artifact: textArtifact("done"),
      }));
      try {
        await executeAgentTask(queued.id, executor);
        expect(executor).not.toHaveBeenCalled();
        expect(await getTaskRow(grant, queued.id)).toMatchObject({
          state: TaskState.TASK_STATE_SUBMITTED,
          phase: "queued",
          leaseToken: null,
        });
      } finally {
        release();
        await lock;
      }
      await executeAgentTask(queued.id, executor);
      expect(executor).toHaveBeenCalledTimes(1);
      expect(
        assertDefined((await getTask(grant, queued.id)).status).state,
      ).toBe(TaskState.TASK_STATE_COMPLETED);
    } finally {
      stopAgentWorker();
    }
  });
});

describe("console task tree authorization", () => {
  const actor = () => ({
    workspaceId: ws,
    actorId: user,
    agentId: agents[0],
    slug: "unused",
  });
  it("hands Pi output to a freshly authorized Codex context without reusing the source sandbox", async () => {
    const responses = await db.modelProvider.create({
      data: {
        workspaceId: ws,
        name: "Handoff responses",
        format: "openai-responses",
        baseUrl: "https://model.test.invalid",
        apiKey: "handoff-fixture-key",
      },
    });
    const sandbox = await db.sandbox.create({
      data: {
        workspace: { connect: { id: ws } },
        deployment: {
          create: { workspaceId: ws, name: "Codex handoff", source: "config" },
        },
        name: "Codex handoff",
        slug: "codex-handoff",
        kind: "docker",
        network: "isolated",
      },
    });
    const { id: targetId } = await db.agent.create({
      data: {
        workspaceId: ws,
        name: "Codex handoff",
        slug: "codex-handoff",
        runtimeKind: "pi-sdk",
        acpEngine: "codex",
        providerId: responses.id,
        model: "fixture",
        toolApproval: { mode: "off" },
        sandboxes: { create: { sandboxId: sandbox.id, isDefault: true } },
      },
    });
    const targetRevision = await publishFixtureAgentRevision(ws, targetId);
    await savePlatformSubagents(
      await testWorkspaceScope(ws, user, "agents"),
      agents[0],
      {
        native: false,
        agentIds: [targetId],
        nativePolicy: { maxConcurrency: 4, maxDepth: 3 },
      },
    );
    await publishFixtureAgentRevision(ws, agents[0]);
    grant = await createLocalRootGrant(ws, agents[0], user);
    const parent = await root();
    await publishLocalArtifact(parent.id, assertDefined(parent.leaseToken), {
      artifactId: "report",
      name: "Review",
      parts: [{ text: "Approved findings" }],
    });
    await finishTask(
      parent.id,
      assertDefined(parent.leaseToken),
      TaskState.TASK_STATE_COMPLETED,
      undefined,
      textArtifact("Unselected result"),
    );
    const options = await getHandoffOptions(actor(), parent.id, parent.id);
    expect(options.targets.find((item) => item.id === targetId)).toMatchObject({
      acpEngine: "codex",
      revisionId: targetRevision.id,
    });
    const input = {
      action: "handoff" as const,
      taskId: parent.id,
      rootTaskId: parent.id,
      targetId,
      targetRevisionId: targetRevision.id,
      requestId: randomUUID(),
      summary: "Check these findings",
      selections: [options.outputs[0].key],
    };
    await expect(
      submitHandoff({ ...actor(), actorId: otherUser }, input),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
    await expect(
      submitHandoff({ ...actor(), workspaceId: randomUUID() }, input),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
    await expect(
      submitHandoff(actor(), {
        ...input,
        targetRevisionId: grant.agentRevisionId,
      }),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
    await expect(
      submitHandoff(actor(), { ...input, targetId: agents[0] }),
    ).rejects.toThrow("cycle");
    const accepted = await submitHandoff(actor(), input);
    expect(await submitHandoff(actor(), input)).toEqual(accepted);
    const childRun = assertDefined(await claimTask(accepted.taskId));
    expect(taskSandbox(childRun).sandboxId).not.toBe(
      taskSandbox(parent).sandboxId,
    );
    expect(childRun.contextId).not.toBe(parent.contextId);
    expect(JSON.stringify(childRun.request)).toContain("Approved findings");
    expect(JSON.stringify(childRun.request)).not.toContain("Unselected result");
    await finishTask(
      childRun.id,
      assertDefined(childRun.leaseToken),
      TaskState.TASK_STATE_COMPLETED,
      undefined,
      textArtifact("Findings verified"),
    );
    const tree = await getConsoleTaskTree(actor(), parent.id, childRun.id);
    expect(tree.nodes[1]).toMatchObject({
      id: childRun.id,
      parentTaskId: parent.id,
      acpEngine: "codex",
      state: "TASK_STATE_COMPLETED",
    });
    expect(JSON.stringify(tree.selectedTask.artifacts)).toContain(
      "Findings verified",
    );
    const original = await getConsoleTaskTree(actor(), parent.id);
    expect(JSON.stringify(original.selectedTask.artifacts)).toContain(
      "Unselected result",
    );
    expect(JSON.stringify(original.selectedTask)).not.toContain(
      "Findings verified",
    );
    await db.agentSubAgent.delete({
      where: { parentId_childId: { parentId: agents[0], childId: targetId } },
    });
    await expect(
      submitHandoff(actor(), { ...input, requestId: randomUUID() }),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
  });
  it("shares real output and attachments across revisions without granting mutations", async () => {
    const parent = await root();
    const delegated = await child(parent);
    const otherGrant = await createLocalRootGrant(ws, agents[0], otherUser);
    await expect(
      getConsoleMutationTaskTree(
        { ...actor(), actorId: otherUser },
        parent.id,
        delegated.row.id,
      ),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
    await publishLocalArtifact(parent.id, assertDefined(parent.leaseToken), {
      artifactId: "shared-report",
      name: "Shared attachment report",
      parts: [
        {
          raw: Buffer.from("shared attachment bytes").toString("base64"),
          filename: "report.txt",
          mediaType: "text/plain",
        },
      ],
    });
    const file = assertDefined((await listTaskFiles(parent.id))[0]);
    startTaskOutput(parent.id, { runtimeKind: "pi-sdk" });
    publishTaskText(parent.id, "Real shared execution output");
    publishTaskActivity(parent.id, {
      type: "tool",
      status: "completed",
      toolCallId: "retained-mcp-call",
      toolName: "mcp__history_lookup",
      input: { query: "retained history" },
      output: { text: "MCP result retained" },
    });
    const childRun = assertDefined(await claimTask(delegated.row.id));
    await finishTask(
      childRun.id,
      assertDefined(childRun.leaseToken),
      TaskState.TASK_STATE_COMPLETED,
      undefined,
      textArtifact("Delegated task complete"),
    );
    await finishTask(
      parent.id,
      assertDefined(parent.leaseToken),
      TaskState.TASK_STATE_COMPLETED,
    );
    const owner = await db.agent.findUniqueOrThrow({
      where: { id: agents[0] },
    });
    const previous = await requireAgentRevision(
      db,
      owner.id,
      grant.agentRevisionId,
    );
    const next = await db.agentRevision.create({
      data: {
        agentId: owner.id,
        version: owner.currentRevisionVersion + 1,
        config: previous.config as Prisma.InputJsonValue,
      },
    });
    await db.agent.update({
      where: { id: owner.id },
      data: { currentRevisionVersion: next.version, a2aInboundEnabled: false },
    });
    const workspace = await db.workspace.findUniqueOrThrow({
      where: { id: ws },
    });
    const base = `http://localhost/api/v1/workspaces/${workspace.slug}/agents/${owner.id}/a2a/console`;
    const tasksUrl = `${base}/tasks?rootTaskId=${parent.id}&historyLength=32`;
    const downloadUrl = `http://localhost/api/v1/a2a/files/${file.id}/download?task=${parent.id}`;
    expect(
      (
        await handleA2AConsoleTasks(
          new Request(tasksUrl),
          workspace.slug,
          owner.id,
        )
      ).status,
    ).toBe(401);
    expect(
      (await taskFileSessionDownload(new Request(downloadUrl), file.id)).status,
    ).toBe(401);
    expect(
      (
        await handleConsoleOutputEvents(
          new Request(`${base}/tasks/events?rootTaskId=${parent.id}`),
          workspace.slug,
          owner.id,
        )
      ).status,
    ).toBe(401);
    await createSession(otherUser, 0);
    const listed = await handleA2AConsoleContexts(
      new Request(`${base}/contexts`),
      workspace.slug,
      owner.id,
    );
    expect(listed.status).toBe(200);
    expect((await listed.json()).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ contextId: parent.contextId }),
      ]),
    );
    const detail = await handleA2AConsoleTasks(
      new Request(tasksUrl),
      workspace.slug,
      owner.id,
    );
    expect(detail.status).toBe(200);
    const completed = await detail.json();
    expect(completed.selectedTask).toMatchObject({ id: parent.id });
    const retainedActivity = {
      type: "tool",
      status: "completed",
      toolCallId: "retained-mcp-call",
      toolName: "mcp__history_lookup",
      input: { query: "retained history" },
      output: { text: "MCP result retained" },
    };
    expect(completed.selectedOutput).toMatchObject({
      taskId: parent.id,
      done: true,
      active: false,
      activities: expect.arrayContaining([
        expect.objectContaining(retainedActivity),
      ]),
    });
    // A new viewer must recover tools from the ledger after the process replay expires.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    try {
      const reopened = await handleA2AConsoleTasks(
        new Request(tasksUrl),
        workspace.slug,
        owner.id,
      );
      expect(reopened.status).toBe(200);
      expect((await reopened.json()).selectedOutput).toMatchObject({
        taskId: parent.id,
        done: true,
        active: false,
        activities: expect.arrayContaining([
          expect.objectContaining(retainedActivity),
        ]),
      });
    } finally {
      clock.mockRestore();
    }
    expect(
      (
        await getConsoleTaskTree(
          { ...actor(), actorId: otherUser },
          parent.id,
          delegated.row.id,
        )
      ).selectedTask.id,
    ).toBe(delegated.row.id);
    const download = await taskFileSessionDownload(
      new Request(downloadUrl),
      file.id,
    );
    expect(download.status).toBe(200);
    expect(await download.text()).toBe("shared attachment bytes");
    expect(
      (
        await taskFileSessionDownload(
          new Request(
            `http://localhost/api/v1/a2a/files/${file.id}/download?task=${delegated.row.id}`,
          ),
          file.id,
        )
      ).status,
    ).toBe(404);
    const stream = await handleConsoleOutputEvents(
      new Request(`${base}/tasks/events?rootTaskId=${parent.id}`),
      workspace.slug,
      owner.id,
    );
    expect(stream.status).toBe(200);
    const reader = assertDefined(stream.body).getReader();
    try {
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain(
        "Real shared execution output",
      );
    } finally {
      await reader.cancel();
    }
    await expect(
      requestCancellation(otherGrant, parent.id),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
    const retry = await handleA2AConsoleTasks(
      new Request(`${base}/tasks`, {
        method: "POST",
        headers: {
          origin: "http://localhost",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          rootTaskId: parent.id,
          taskId: parent.id,
          action: "retryFiles",
        }),
      }),
      workspace.slug,
      owner.id,
    );
    expect(retry.status).toBe(404);
    await db.membership.delete({
      where: { workspaceId_userId: { workspaceId: ws, userId: otherUser } },
    });
    try {
      expect(
        (
          await handleA2AConsoleTasks(
            new Request(tasksUrl),
            workspace.slug,
            owner.id,
          )
        ).status,
      ).toBe(404);
      expect(
        (await taskFileSessionDownload(new Request(downloadUrl), file.id))
          .status,
      ).toBe(404);
      expect(
        (
          await handleConsoleOutputEvents(
            new Request(`${base}/tasks/events?rootTaskId=${parent.id}`),
            workspace.slug,
            owner.id,
          )
        ).status,
      ).toBe(404);
    } finally {
      await db.membership.create({
        data: { workspaceId: ws, userId: otherUser, role: "member" },
      });
    }
  });
  it("reads retained OMP messages for workspace members without reviving execution", async () => {
    const parent = await root();
    await finishTask(
      parent.id,
      assertDefined(parent.leaseToken),
      TaskState.TASK_STATE_COMPLETED,
      undefined,
      textArtifact("Retained result"),
    );
    const owner = await db.agent.findUniqueOrThrow({
      where: { id: agents[0] },
    });
    const prior = await requireAgentRevision(
      db,
      owner.id,
      grant.agentRevisionId,
    );
    if (prior.config.runtimeKind !== "pi-sdk")
      throw new Error("Expected native Pi fixture");
    const { piVersion: _piVersion, ...environment } = prior.config.environment;
    const ompConfig = emptyOmpConfig();
    const config = AgentRevisionConfigSchema.parse({
      ...prior.config,
      runtimeKind: "omp",
      environment: { ...environment, ompVersion: "18.14.0" },
      ompConfig,
      ompConfigChecksum: marketReleaseChecksum(ompConfig),
    });
    // This imports an already-recorded snapshot; no retired runtime is admitted.
    const archived = await db.agentRevision.create({
      data: {
        agentId: owner.id,
        version: owner.currentRevisionVersion + 1,
        config: config as Prisma.InputJsonValue,
      },
    });
    const binding = createHash("sha256")
      .update(JSON.stringify([owner.id, archived.id]))
      .digest("hex");
    await db.a2AContext.update({
      where: { id: parent.contextId },
      data: { agentRevisionId: archived.id, targetBinding: binding },
    });
    await db.a2ATask.update({
      where: { id: parent.id },
      data: {
        executionBackend: "omp",
        grant: {
          ...grant,
          agentRevisionId: archived.id,
          targetBinding: binding,
          expiresAt: 1,
        },
      },
    });
    await db.agent.update({
      where: { id: owner.id },
      data: { runtimeKind: "omp", currentRevisionVersion: archived.version },
    });
    try {
      const tree = await getConsoleTaskTree(actor(), parent.id, parent.id, 32);
      expect(tree.nodes).toEqual([
        expect.objectContaining({ id: parent.id, executionBackend: "omp" }),
      ]);
      expect(
        Task.fromJSON(tree.selectedTask).history[0].parts[0].content?.value,
      ).toBe("Do this task");
      expect(
        (
          await getConsoleTaskTree(
            { ...actor(), actorId: otherUser },
            parent.id,
          )
        ).selectedTask.id,
      ).toBe(parent.id);
      await expect(
        createLocalRootGrant(ws, owner.id, user),
      ).rejects.toBeInstanceOf(TaskNotFoundError);
      expect(
        await db.agentRevision.findUniqueOrThrow({
          where: { id: archived.id },
        }),
      ).toEqual(archived);
    } finally {
      await db.agent.update({
        where: { id: owner.id },
        data: {
          runtimeKind: "pi-sdk",
        },
      });
    }
  });
  it("shows workspace root and descendants without execution grants or private prompts", async () => {
    const parent = await root();
    const delegated = await child(parent);
    await db.agent.update({
      where: { id: agents[1] },
      data: { a2aInternalEnabled: false },
    });
    const tree = await getConsoleTaskTree(actor(), parent.id, delegated.row.id);
    expect(tree.nodes.map((n) => n.id)).toEqual([parent.id, delegated.row.id]);
    expect(tree.selectedTask).toMatchObject({
      id: delegated.row.id,
      status: { state: "TASK_STATE_SUBMITTED" },
    });
    expect(tree.selectedTask.history ?? []).toEqual([]);
    expect(tree.restricted).toBe(false);
    for (const value of [
      assertDefined(parent.leaseToken),
      "fixture-secret",
      "targetBinding",
      "ancestorAgentIds",
    ])
      expect(JSON.stringify(tree)).not.toContain(value);
  });
  it("allows another member but denies foreign roots and direct delegated entry", async () => {
    const parent = await root();
    const delegated = await child(parent);
    expect(
      (await getConsoleTaskTree({ ...actor(), actorId: otherUser }, parent.id))
        .selectedTask.id,
    ).toBe(parent.id);
    const foreign = await db.workspace.create({
      data: {
        slug: `foreign-a2a-${randomUUID()}`,
        name: "Foreign observer",
        ownerId: otherUser,
      },
    });
    try {
      await expect(
        getConsoleTaskTree(
          { ...actor(), actorId: otherUser, workspaceId: foreign.id },
          parent.id,
          delegated.row.id,
        ),
      ).rejects.toBeInstanceOf(TaskNotFoundError);
      const denied = await handleA2AConsoleTasks(
        new Request(
          `http://localhost/api/v1/workspaces/${foreign.slug}/agents/${agents[0]}/a2a/console/tasks?rootTaskId=${parent.id}`,
        ),
        foreign.slug,
        agents[0],
      );
      expect(denied.status).toBe(401);
      await createSession(otherUser, 0);
      expect(
        (
          await handleA2AConsoleTasks(
            new Request(
              `http://localhost/api/v1/workspaces/${foreign.slug}/agents/${agents[0]}/a2a/console/tasks?rootTaskId=${parent.id}`,
            ),
            foreign.slug,
            agents[0],
          )
        ).status,
      ).toBe(404);
    } finally {
      await db.workspace.delete({ where: { id: foreign.id } });
    }
    await expect(
      getConsoleTaskTree({ ...actor(), actorId: randomUUID() }, parent.id),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
    await expect(
      getConsoleTaskTree(actor(), delegated.row.id),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
    const second = await root();
    await expect(
      getConsoleTaskTree(actor(), second.id, delegated.row.id),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
  });
  it("retains historical descendants after an execution edge is revoked", async () => {
    const parent = await root();
    const delegated = await child(parent);
    await db.agentSubAgent.delete({
      where: { parentId_childId: { parentId: agents[0], childId: agents[1] } },
    });
    const tree = await getConsoleTaskTree(actor(), parent.id);
    expect(tree.restricted).toBe(false);
    expect(tree.nodes.map((node) => node.id)).toEqual([
      parent.id,
      delegated.row.id,
    ]);
    expect(tree.selectedTask.id).toBe(parent.id);
    expect(JSON.stringify(tree)).not.toContain(
      assertDefined(parent.leaseToken),
    );
    expect(
      (await getConsoleTaskTree(actor(), parent.id, delegated.row.id))
        .selectedTask.id,
    ).toBe(delegated.row.id);
  });
  it("uses current read authority, not an expired execution credential, for history", async () => {
    const parent = await root();
    const delegated = await child(parent);
    await requestCancellation(grant, parent.id);
    await finishTask(
      parent.id,
      assertDefined(parent.leaseToken),
      TaskState.TASK_STATE_CANCELED,
    );
    const stored = await db.a2ATask.findUniqueOrThrow({
      where: { id: delegated.row.id },
    });
    await db.a2ATask.update({
      where: { id: stored.id },
      data: { grant: { ...delegated.grant, expiresAt: 1 } },
    });
    expect(
      (await getConsoleTaskTree(actor(), parent.id, stored.id)).selectedTask.id,
    ).toBe(stored.id);
  });
  it("lists inbound delegations with sender and root-authorized transcript coordinates", async () => {
    const parent = await root();
    const delegated = await child(parent, 1, request(`  ${"a".repeat(140)}  `));
    const persisted = await db.a2ATask.findUniqueOrThrow({
      where: { id: delegated.row.id },
    });
    const receiver = { ...actor(), agentId: agents[1] };
    const result = await getConsoleContexts(receiver);
    expect(result).toEqual({
      items: [
        {
          contextId: delegated.row.contextId,
          peer: { kind: "agent", name: "Agent 0" },
          title: "a".repeat(120),
          state: "TASK_STATE_SUBMITTED",
          updatedAt: persisted.updatedAt.toISOString(),
          tasks: [
            {
              taskId: delegated.row.id,
              rootTaskId: parent.id,
              rootAgentId: agents[0],
              createdAt: delegated.row.createdAt.toISOString(),
            },
          ],
        },
      ],
      nextCursor: null,
    });
    expect(
      await getConsoleContexts(receiver, { taskId: delegated.row.id }),
    ).toEqual(result);
    expect(await getConsoleContexts(receiver, { taskId: parent.id })).toEqual({
      items: [],
      nextCursor: null,
    });
    expect(
      await getConsoleContexts(receiver, { taskId: randomUUID() }),
    ).toEqual({ items: [], nextCursor: null });
    expect(
      await getConsoleContexts({ ...receiver, actorId: otherUser }),
    ).toEqual(result);
    expect(
      await getConsoleContexts(
        { ...receiver, actorId: otherUser },
        { taskId: delegated.row.id },
      ),
    ).toEqual(result);
    await db.agentSubAgent.delete({
      where: { parentId_childId: { parentId: agents[0], childId: agents[1] } },
    });
    expect(await getConsoleContexts(receiver)).toEqual(result);
    expect(
      await getConsoleContexts(receiver, { taskId: delegated.row.id }),
    ).toEqual(result);
  });
  it("lists console RPC roots but excludes expired contexts", async () => {
    const parent = await root();
    expect((await getConsoleContexts(actor())).items).toMatchObject([
      {
        contextId: parent.contextId,
        peer: { kind: "client", name: "Console" },
        title: "Do this task",
        state: "TASK_STATE_WORKING",
      },
    ]);
    await db.a2AContext.update({
      where: { id: parent.contextId },
      data: { expiresAt: new Date(0) },
    });
    expect(await getConsoleContexts(actor())).toEqual({
      items: [],
      nextCursor: null,
    });
    expect(await getConsoleContexts(actor(), { taskId: parent.id })).toEqual({
      items: [],
      nextCursor: null,
    });
  });
  it("paginates received contexts without duplicating or dropping equal-time entries", async () => {
    const contexts: string[] = [];
    const updatedAt = new Date("2026-11-01T00:00:00.000Z");
    for (let index = 0; index < 21; index++) {
      const parent = await root();
      await finishTask(
        parent.id,
        assertDefined(parent.leaseToken),
        TaskState.TASK_STATE_COMPLETED,
      );
      await db.a2ATask.update({
        where: { id: parent.id },
        data: { updatedAt },
      });
      contexts.push(parent.contextId);
    }
    const first = await getConsoleContexts(actor());
    expect(first.items).toHaveLength(20);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await getConsoleContexts(actor(), {
      cursor: assertDefined(first.nextCursor),
    });
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect(
      [...first.items, ...second.items].map((item) => item.contextId),
    ).toEqual(contexts.sort().reverse());
  });
  it("preserves the console session, origin, membership and strict-query boundary", async () => {
    const workspace = await db.workspace.findUniqueOrThrow({
      where: { id: ws },
    });
    const url = `http://localhost/api/v1/workspaces/${workspace.slug}/agents/${agents[0]}/a2a/console/contexts`;
    const call = (
      suffix = "",
      headers: HeadersInit = {},
      slug = workspace.slug,
    ) =>
      handleA2AConsoleContexts(
        new Request(url + suffix, { headers }),
        slug,
        agents[0],
      );
    expect((await call()).status).toBe(401);
    await createSession(user, 0);
    expect((await call()).status).toBe(200);
    expect(
      (await call("", { authorization: "Bearer rejected-even-with-session" }))
        .status,
    ).toBe(401);
    expect(
      (await call("", { origin: "https://foreign.test.invalid" })).status,
    ).toBe(403);
    expect((await call("", { "sec-fetch-site": "cross-site" })).status).toBe(
      403,
    );
    expect((await call("", {}, `missing-${randomUUID()}`)).status).toBe(404);
    for (const suffix of [
      "?unknown=1",
      "?taskId=",
      "?taskId=a&taskId=b",
      "?cursor=invalid",
    ])
      expect((await call(suffix)).status).toBe(400);
    await db.membership.delete({
      where: { workspaceId_userId: { workspaceId: ws, userId: otherUser } },
    });
    try {
      await createSession(otherUser, 0);
      expect((await call()).status).toBe(404);
    } finally {
      await db.membership.create({
        data: { workspaceId: ws, userId: otherUser, role: "member" },
      });
    }
  });
});

describe("scoped native task artifacts", () => {
  it("publishes standard JSON and binary artifacts atomically and makes retries idempotent", async () => {
    const task = await root();
    const data = {
      artifactId: "report-v1",
      name: "review.json",
      parts: [{ data: { z: "last", a: "first" } }],
    };
    await publishLocalArtifact(task.id, assertDefined(task.leaseToken), data);
    const count = (await eventsAfter(grant, task.id, 0)).length;
    expect(
      await publishLocalArtifact(task.id, assertDefined(task.leaseToken), {
        ...data,
        parts: [{ data: { a: "first", z: "last" } }],
      }),
    ).toMatchObject({ replay: true });
    expect((await eventsAfter(grant, task.id, 0)).length).toBe(count);
    await expect(
      publishLocalArtifact(task.id, assertDefined(task.leaseToken), {
        ...data,
        parts: [{ text: "changed" }],
      }),
    ).rejects.toThrow();
    const patch = {
      artifactId: "patch-v1",
      name: "fix.patch",
      parts: [
        {
          raw: Buffer.from("diff --git").toString("base64"),
          filename: "2026年10月月报.docx",
          mediaType: "text/x-diff",
        },
      ],
    };
    await publishLocalArtifact(task.id, assertDefined(task.leaseToken), patch);
    const wire = Task.toJSON(await getTask(grant, task.id)) as {
      artifacts: Array<{ parts: unknown[]; metadata: Record<string, unknown> }>;
    };
    expect(wire.artifacts[0].parts[0]).toMatchObject({
      data: { a: "first", z: "last" },
      mediaType: "application/json",
    });
    // Binary bytes become an owned immutable file handle, never persisted base64.
    const patchPart = assertDefined(
      (await getTask(grant, task.id)).artifacts.find(
        (artifact) => artifact.artifactId === patch.artifactId,
      )?.parts[0],
    );
    const fileId = patchPart.metadata?.toolplaneFileId;
    if (typeof fileId !== "string")
      throw new Error("Published binary artifact has no owned file handle");
    const storedFile = await openTaskFile(task.id, fileId);
    expect(await new Response(storedFile.body).text()).toBe("diff --git");
    expect(storedFile.file.mimeType).toBe("text/x-diff");
    expect(storedFile.file.filename).toBe("2026年10月月报.docx");
    expect(patchPart.filename).toBe("2026年10月月报.docx");
    expect(JSON.stringify(wire)).not.toContain(
      Buffer.from("diff --git").toString("base64"),
    );
    const binaryEventCount = (await eventsAfter(grant, task.id, 0)).length;
    expect(
      await publishLocalArtifact(
        task.id,
        assertDefined(task.leaseToken),
        patch,
      ),
    ).toMatchObject({ replay: true });
    expect((await eventsAfter(grant, task.id, 0)).length).toBe(
      binaryEventCount,
    );
    await expect(
      publishLocalArtifact(task.id, assertDefined(task.leaseToken), {
        ...patch,
        parts: [
          {
            raw: Buffer.from("changed patch").toString("base64"),
            mediaType: "text/x-diff",
          },
        ],
      }),
    ).rejects.toThrow();
    const unchanged = await openTaskFile(task.id, fileId);
    expect(await new Response(unchanged.body).text()).toBe("diff --git");
    expect(await db.a2ATaskFile.count({ where: { taskId: task.id } })).toBe(1);
    expect(
      wire.artifacts[1].metadata["toolplane.dev/provenance"],
    ).toMatchObject({
      taskId: task.id,
      contextId: task.contextId,
      targetId: agents[0],
      targetKind: "local",
      sizeBytes: Buffer.byteLength("diff --git"),
      digestAlgorithm: "sha256-canonical-parts-json",
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    const reader = await createLocalRootGrant(ws, agents[0], otherUser);
    await expect(getTask(reader, task.id)).rejects.toBeInstanceOf(
      TaskNotFoundError,
    );
  });
  it("rejects stale execution leases and attempts to publish after suspension", async () => {
    const task = await root();
    const data = {
      artifactId: "x",
      name: "report.txt",
      parts: [{ text: "report" }],
    };
    await expect(
      publishLocalArtifact(task.id, "stale", data),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
    await requestLocalInput(
      task.id,
      assertDefined(task.leaseToken),
      "Which branch?",
    );
    await expect(
      publishLocalArtifact(task.id, assertDefined(task.leaseToken), data),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
  });
  it("honors caller output modes without guessing JSON from ordinary model text", async () => {
    const input = request();
    assertDefined(input.configuration).acceptedOutputModes = [
      "application/json",
    ];
    const task = assertDefined(
      await claimTask((await submitTask(grant, input)).id),
    );
    await expect(
      publishLocalArtifact(task.id, assertDefined(task.leaseToken), {
        artifactId: "no",
        name: "no.txt",
        parts: [{ text: "not accepted" }],
      }),
    ).rejects.toThrow();
    await publishLocalArtifact(task.id, assertDefined(task.leaseToken), {
      artifactId: "yes",
      name: "report.json",
      parts: [{ data: { ok: true } }],
    });
    await finishTask(
      task.id,
      assertDefined(task.leaseToken),
      3,
      undefined,
      textArtifact("Completed review"),
    );
    const result = await getTask(grant, task.id);
    expect(result.status?.state).toBe(3);
    expect(result.artifacts).toHaveLength(1);
    expect(result.artifacts[0].artifactId).toBe("yes");
    const missing = assertDefined(
      await claimTask(
        (
          await submitTask(grant, {
            ...input,
            message: {
              ...assertDefined(input.message),
              messageId: randomUUID(),
            },
          })
        ).id,
      ),
    );
    await finishTask(
      missing.id,
      assertDefined(missing.leaseToken),
      3,
      undefined,
      textArtifact('{"not":"parsed"}'),
    );
    expect((await getTask(grant, missing.id)).status?.state).toBe(4);
  });

  async function withTempOutputsWorkspace<T>(
    run: (workspaceRoot: string) => Promise<T>,
  ): Promise<T> {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "a2a-outputs-dedup-"));
    await mkdir(join(workspaceRoot, "outputs"), { recursive: true });
    localSandboxMock.listSandboxFiles = async (_row, path, options) => {
      const chunks: Buffer[] = [];
      const output = new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(Buffer.from(chunk));
          callback();
        },
      });
      await listWorkspaceFiles(workspaceRoot, path, output, options);
      return parseSandboxFileList(
        Buffer.concat(chunks).toString("utf8"),
        options,
      );
    };
    localSandboxMock.storeSandboxTaskFile = async (
      row,
      sourceKey,
      path,
      filename,
      mimeType,
      signal,
    ) => {
      const chunks: Buffer[] = [];
      const output = new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(Buffer.from(chunk));
          callback();
        },
      });
      await readWorkspaceFile(workspaceRoot, path, output, {
        maxBytes: 10 * 1024 * 1024,
      });
      return storeTaskFile(
        row.id,
        sourceKey,
        filename ?? posix.basename(path),
        mimeType ?? "application/octet-stream",
        Readable.from([Buffer.concat(chunks)]),
        signal,
      );
    };
    try {
      return await run(workspaceRoot);
    } finally {
      localSandboxMock.listSandboxFiles = null;
      localSandboxMock.storeSandboxTaskFile = null;
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  }

  it("skips toolplane-outputs when outputs files were already published via a2a_publish_artifact", async () => {
    await withTempOutputsWorkspace(async (workspaceRoot) => {
      const task = await root();
      const lease = assertDefined(task.leaseToken);
      const bytes = Buffer.from("already-published-png-bytes");
      await writeFile(join(workspaceRoot, "outputs", "report.png"), bytes);

      await publishLocalArtifact(task.id, lease, {
        artifactId: "explicit-report",
        name: "report.png",
        parts: [
          {
            path: "outputs/report.png",
            filename: "report.png",
            mediaType: "image/png",
          },
        ],
      });
      const eventsBefore = (await eventsAfter(grant, task.id, 0)).length;

      await publishTurnOutputs(task, new AbortController().signal);

      const current = await getTask(grant, task.id);
      expect(current.artifacts).toHaveLength(1);
      expect(current.artifacts[0].artifactId).toBe("explicit-report");
      expect(await db.a2ATaskFile.count({ where: { taskId: task.id } })).toBe(
        1,
      );
      expect((await eventsAfter(grant, task.id, 0)).length).toBe(eventsBefore);
    });
  });

  it("publishes only unpublished outputs files when mixed with already-published files", async () => {
    await withTempOutputsWorkspace(async (workspaceRoot) => {
      const task = await root();
      const lease = assertDefined(task.leaseToken);
      await writeFile(
        join(workspaceRoot, "outputs", "published.png"),
        Buffer.from("published-content"),
      );
      await writeFile(
        join(workspaceRoot, "outputs", "extra.txt"),
        Buffer.from("unpublished-content"),
      );

      await publishLocalArtifact(task.id, lease, {
        artifactId: "explicit-one",
        name: "published.png",
        parts: [
          {
            path: "outputs/published.png",
            filename: "published.png",
            mediaType: "image/png",
          },
        ],
      });

      await publishTurnOutputs(task, new AbortController().signal);

      const current = await getTask(grant, task.id);
      expect(current.artifacts).toHaveLength(2);
      expect(current.artifacts.map((a) => a.artifactId)).toEqual([
        "explicit-one",
        "toolplane-outputs",
      ]);
      const outputsArtifact = assertDefined(current.artifacts[1]);
      expect(outputsArtifact.parts).toHaveLength(1);
      expect(outputsArtifact.parts[0].filename).toBe("extra.txt");
      expect(await db.a2ATaskFile.count({ where: { taskId: task.id } })).toBe(
        2,
      );
    });
  });

  it("publishes an outputs file overwritten with same size but different bytes after explicit publication", async () => {
    await withTempOutputsWorkspace(async (workspaceRoot) => {
      const task = await root();
      const lease = assertDefined(task.leaseToken);
      const target = join(workspaceRoot, "outputs", "result.txt");
      await writeFile(target, Buffer.from("version-1111"));
      expect(Buffer.byteLength("version-1111")).toBe(
        Buffer.byteLength("version-2222"),
      );

      await publishLocalArtifact(task.id, lease, {
        artifactId: "v1-artifact",
        name: "result.txt",
        parts: [
          {
            path: "outputs/result.txt",
            filename: "result.txt",
            mediaType: "text/plain",
          },
        ],
      });

      await writeFile(target, Buffer.from("version-2222"));
      await publishTurnOutputs(task, new AbortController().signal);

      const current = await getTask(grant, task.id);
      expect(current.artifacts.map((a) => a.artifactId)).toEqual([
        "v1-artifact",
        "toolplane-outputs",
      ]);
      expect(await db.a2ATaskFile.count({ where: { taskId: task.id } })).toBe(
        2,
      );
    });
  });

  it("does not suppress outputs publication when an identical file exists only as a task input", async () => {
    await withTempOutputsWorkspace(async (workspaceRoot) => {
      const task = await root();
      const sharedBytes = Buffer.from("input-copied-to-outputs");
      await storeTaskFile(
        task.id,
        "input:same-hash:0",
        "origin.txt",
        "text/plain",
        Readable.from([sharedBytes]),
      );
      await writeFile(
        join(workspaceRoot, "outputs", "origin.txt"),
        sharedBytes,
      );

      await publishTurnOutputs(task, new AbortController().signal);

      const current = await getTask(grant, task.id);
      expect(current.artifacts.map((a) => a.artifactId)).toEqual([
        "toolplane-outputs",
      ]);
      expect(current.artifacts[0].parts[0].filename).toBe("origin.txt");
      expect(await db.a2ATaskFile.count({ where: { taskId: task.id } })).toBe(
        2,
      );
    });
  });

  it("uses headroom so 1 already-published file does not drop the 9th unpublished outputs file", async () => {
    await withTempOutputsWorkspace(async (workspaceRoot) => {
      const task = await root();
      const lease = assertDefined(task.leaseToken);
      const baseTime = Math.ceil((task.createdAt.getTime() + 1000) / 1000);
      const firstPath = join(workspaceRoot, "outputs", "00-published.txt");
      await writeFile(firstPath, Buffer.from("already-published-file"));
      await utimes(firstPath, baseTime, baseTime);

      await publishLocalArtifact(task.id, lease, {
        artifactId: "first-file",
        name: "00-published.txt",
        parts: [
          {
            path: "outputs/00-published.txt",
            filename: "00-published.txt",
            mediaType: "text/plain",
          },
        ],
      });

      for (let i = 1; i <= 8; i++) {
        const filePath = join(workspaceRoot, "outputs", `0${i}-extra.txt`);
        await writeFile(filePath, Buffer.from(`extra-file-${i}`));
        await utimes(filePath, baseTime + i, baseTime + i);
      }

      await publishTurnOutputs(task, new AbortController().signal);

      const current = await getTask(grant, task.id);
      expect(current.artifacts.map((a) => a.artifactId)).toEqual([
        "first-file",
        "toolplane-outputs",
      ]);
      const outputsArtifact = assertDefined(current.artifacts[1]);
      expect(outputsArtifact.parts).toHaveLength(8);
      expect(outputsArtifact.parts.map((part) => part.filename)).toEqual(
        Array.from({ length: 8 }, (_, idx) => `0${idx + 1}-extra.txt`),
      );
    });
  });
});

describe("native task context persistence", () => {
  it("creates follow-ups in one context, retains the old terminal task and deduplicates retries", async () => {
    const first = await submitTask(grant, request("Review"));
    const running = assertDefined(await claimTask(first.id));
    await finishTask(
      first.id,
      assertDefined(running.leaseToken),
      TaskState.TASK_STATE_COMPLETED,
      undefined,
      textArtifact("First report"),
    );
    const previous = await getTask(grant, first.id);
    const nextRequest = request("Refine the report", {
      contextId: previous.contextId,
      referenceTaskIds: [previous.id],
    });
    const next = await submitTask(grant, nextRequest);
    const replay = await submitTask(grant, nextRequest);
    expect(next.id).not.toBe(first.id);
    expect(replay.id).toBe(next.id);
    expect(next.contextId).toBe(first.contextId);
    expect((await getTask(grant, first.id)).status?.state).toBe(
      TaskState.TASK_STATE_COMPLETED,
    );
    expect((await getTask(grant, first.id)).artifacts).toEqual(
      previous.artifacts,
    );
    expect(
      await db.conversation.count({ where: { agent: { workspaceId: ws } } }),
    ).toBe(0);
    expect(await db.workSession.count({ where: { workspaceId: ws } })).toBe(0);
  });
  it("answers an input-required task without renewing its deadline or replacing its task ID", async () => {
    const first = await root();
    await requestLocalInput(
      first.id,
      assertDefined(first.leaseToken),
      "Which branch?",
    );
    await finishTask(
      first.id,
      assertDefined(first.leaseToken),
      TaskState.TASK_STATE_COMPLETED,
    );
    const waiting = await getTask(grant, first.id);
    expect(waiting.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    const reply = request("main", {
      taskId: waiting.id,
      contextId: waiting.contextId,
    });
    const continued = await submitTask(grant, reply);
    expect(continued.id).toBe(first.id);
    expect(continued.contextId).toBe(first.contextId);
    expect(continued.deadlineAt).toEqual(first.deadlineAt);
    expect((await submitTask(grant, reply)).id).toBe(first.id);
    const run = assertDefined(await claimTask(first.id));
    await finishTask(
      run.id,
      assertDefined(run.leaseToken),
      TaskState.TASK_STATE_COMPLETED,
      undefined,
      textArtifact("Reviewed main"),
    );
    expect(
      (await getTask(grant, first.id)).history.some((message) =>
        message.parts.some(
          (part) =>
            part.content?.$case === "text" && part.content.value === "main",
        ),
      ),
    ).toBe(true);
  });
  it("returns bounded task history only through the authorized root and excludes it by default", async () => {
    const parent = await root();
    const delegated = await child(parent);
    const actor = {
      workspaceId: ws,
      actorId: user,
      agentId: agents[0],
      slug: "test",
    };
    expect(
      (await getConsoleTaskTree(actor, parent.id)).selectedTask.history ?? [],
    ).toEqual([]);
    const viewed = await getConsoleTaskTree(actor, parent.id, parent.id, 32);
    expect(
      Task.fromJSON(viewed.selectedTask).history[0].parts[0].content?.value,
    ).toBe("Do this task");
    const shared = await getConsoleTaskTree(
      { ...actor, actorId: otherUser },
      parent.id,
      parent.id,
      32,
    );
    expect(
      Task.fromJSON(shared.selectedTask).history[0].parts[0].content?.value,
    ).toBe("Do this task");
    await expect(
      getConsoleTaskTree(actor, delegated.row.id, delegated.row.id, 32),
    ).rejects.toThrow();
    await expect(
      getConsoleTaskTree(actor, parent.id, parent.id, 33),
    ).rejects.toThrow();
  });
});

describe("native Pi UI projections", () => {
  const actor = () => ({
    workspaceId: ws,
    actorId: user,
    agentId: agents[0],
    slug: "local-test",
  });
  async function dialog() {
    const row = await root();
    const token = await runtimeToken(row);
    const request = {
      type: "extension_ui_request" as const,
      id: randomUUID(),
      method: "confirm" as const,
      title: "Native confirmation",
      message: "Continue?",
    };
    expect(await updateTaskUi(token, { action: "request", request })).toEqual(
      {},
    );
    return { row, token, request };
  }
  it("answers exact native dialogs once without granting tool permissions", async () => {
    const { row, token, request } = await dialog();
    expect((await readTaskUi(actor(), row.id, row.id)).uiRequests).toEqual([
      request,
    ]);
    const response = {
      type: "extension_ui_response" as const,
      id: request.id,
      confirmed: true,
    };
    await respondTaskUi(actor(), row.id, row.id, response);
    await expect(
      respondTaskUi(actor(), row.id, row.id, response),
    ).rejects.toThrow();
    expect(
      await updateTaskUi(token, { action: "poll", id: request.id }),
    ).toEqual({ response });
    expect((await readTaskUi(actor(), row.id, row.id)).uiRequests).toEqual([]);
    await updateTaskUi(token, { action: "resolve", id: request.id });
    expect(
      await updateTaskUi(token, { action: "poll", id: request.id }),
    ).toEqual({
      response: {
        type: "extension_ui_response",
        id: request.id,
        cancelled: true,
      },
    });
    await expect(
      updateTaskUi(token, {
        action: "request",
        request: { ...request, title: "Changed" },
      }),
    ).rejects.toThrow();
  });
  it("validates native multi-question choices before persisting answers", async () => {
    const { row, token } = await dialog();
    const request = {
      type: "extension_ui_request" as const,
      id: randomUUID(),
      method: "ask" as const,
      title: "Scope",
      questions: [
        {
          id: "runtime",
          question: "Runtime?",
          options: [{ label: "OMP" }, { label: "Pi" }],
        },
        {
          id: "checks",
          question: "Checks?",
          multi: true,
          options: [{ label: "UI" }, { label: "API" }],
        },
      ],
    };
    await updateTaskUi(token, { action: "request", request });
    const response = {
      type: "extension_ui_response" as const,
      id: request.id,
      answers: [
        { id: "runtime", selectedOptions: ["OMP"] },
        { id: "checks", selectedOptions: ["UI", "API"] },
      ],
    };
    for (const answers of [
      [{ id: "runtime", selectedOptions: ["unknown"] }, response.answers[1]],
      [{ id: "runtime", selectedOptions: ["OMP", "Pi"] }, response.answers[1]],
      [response.answers[0], response.answers[0]],
      [response.answers[0]],
    ])
      await expect(
        respondTaskUi(actor(), row.id, row.id, { ...response, answers }),
      ).rejects.toThrow();
    await expect(
      respondTaskUi(actor(), row.id, row.id, { ...response, cancelled: true }),
    ).rejects.toThrow();
    await respondTaskUi(actor(), row.id, row.id, response);
    expect(
      await updateTaskUi(token, { action: "poll", id: request.id }),
    ).toEqual({ response });
    await expect(
      respondTaskUi(actor(), row.id, row.id, response),
    ).rejects.toThrow();
  });
  it("rejects cross actor, root, workspace, lease and expired dialog responses", async () => {
    const { row, token, request } = await dialog();
    const response = {
      type: "extension_ui_response" as const,
      id: request.id,
      confirmed: false,
    };
    await expect(
      readTaskUi({ ...actor(), actorId: otherUser }, row.id, row.id),
    ).rejects.toThrow();
    await expect(
      respondTaskUi(
        { ...actor(), actorId: otherUser },
        row.id,
        row.id,
        response,
      ),
    ).rejects.toThrow();
    await expect(
      respondTaskUi(actor(), randomUUID(), row.id, response),
    ).rejects.toThrow();
    await expect(
      updateTaskUi(
        { ...token, workspaceId: randomUUID() },
        { action: "poll", id: request.id },
      ),
    ).rejects.toThrow();
    await expect(
      updateTaskUi(
        { ...token, a2aLeaseToken: "stale" },
        { action: "poll", id: request.id },
      ),
    ).rejects.toThrow();
    await updateTaskUi(token, { action: "resolve", id: request.id });
    await expect(
      respondTaskUi(actor(), row.id, row.id, response),
    ).rejects.toThrow();
    await requestCancellation(grant, row.id);
    await expect(
      updateTaskUi(token, { action: "poll", id: request.id }),
    ).rejects.toThrow();
  });
  it("persists bounded latest todos and widgets after completion without blocking execution", async () => {
    const { row, token } = await dialog();
    await expect(assertLocalRuntimeToken(token)).resolves.toBeDefined();
    const todos = [
      { id: 1, text: "Native branch todo", done: false },
      {
        id: 2,
        text: "Wait for review",
        done: false,
        phase: "Release",
        status: "blocked" as const,
        blocker: "User decision",
      },
    ];
    await updateTaskUi(token, { action: "todos", todos });
    for (let i = 0; i < 70; i++)
      await updateTaskUi(token, {
        action: "request",
        request: {
          type: "extension_ui_request",
          id: randomUUID(),
          method: "notify",
          message: `Notice ${i}`,
        },
      });
    await updateTaskUi(token, {
      action: "request",
      request: {
        type: "extension_ui_request",
        id: randomUUID(),
        method: "setStatus",
        statusKey: "native",
        statusText: "Ready",
      },
    });
    await updateTaskUi(token, {
      action: "request",
      request: {
        type: "extension_ui_request",
        id: randomUUID(),
        method: "setStatus",
        statusKey: "native",
      },
    });
    expect((await readTaskUi(actor(), row.id, row.id)).uiEvents).toHaveLength(
      63,
    );
    await finishTask(
      row.id,
      assertDefined(row.leaseToken),
      TaskState.TASK_STATE_COMPLETED,
      "Done",
    );
    const view = await readTaskUi(actor(), row.id, row.id);
    expect(view.uiRequests).toEqual([]);
    expect(view.todos).toEqual(todos);
    expect((await getTask(grant, row.id)).status?.state).toBe(
      TaskState.TASK_STATE_COMPLETED,
    );
    await expect(
      updateTaskUi(token, { action: "todos", todos: [] }),
    ).rejects.toThrow();
    const queued = await submitTask(
      grant,
      request("Continue", { contextId: row.contextId }),
    );
    expect((await readTaskUi(actor(), queued.id, queued.id)).todos).toEqual(
      todos,
    );
    expect(
      (await readTaskUi(actor(), queued.id, queued.id)).uiRequests,
    ).toEqual([]);
    const next = assertDefined(await claimTask(queued.id));
    await updateTaskUi(await runtimeToken(next), {
      action: "todos",
      todos: [],
    });
    expect((await readTaskUi(actor(), queued.id, queued.id)).todos).toEqual([]);
  }, 30_000);
  it("bounds pending native dialogs but frees slots on cancellation and keeps IDs non-replayable", async () => {
    const { row, token, request } = await dialog();
    for (let i = 1; i < 32; i++)
      await updateTaskUi(token, {
        action: "request",
        request: { ...request, id: randomUUID() },
      });
    await expect(
      updateTaskUi(token, {
        action: "request",
        request: { ...request, id: randomUUID() },
      }),
    ).rejects.toThrow();
    await updateTaskUi(token, { action: "resolve", id: request.id });
    await updateTaskUi(token, {
      action: "request",
      request: { ...request, id: randomUUID() },
    });
    expect(await updateTaskUi(token, { action: "request", request })).toEqual({
      response: {
        type: "extension_ui_response",
        id: request.id,
        cancelled: true,
      },
    });
    await expect(
      updateTaskUi(token, {
        action: "request",
        request: { ...request, title: "Changed dialog" },
      }),
    ).rejects.toThrow("Native dialog ID was reused.");
    expect((await readTaskUi(actor(), row.id, row.id)).uiRequests).toHaveLength(
      32,
    );
  });
});

describe("unified native ingress mappings", () => {
  it("pauses denied collaboration and resumes within the same pinned context", async () => {
    await db.agent.update({
      where: { id: agents[0] },
      data: { a2aPolicy: { schemaVersion: 1, targets: [] } },
    });
    grant = await createLocalRootGrant(ws, agents[0], user);
    const running = await root();
    const denied = await executeLocalMcpTool(
      await runtimeToken(running),
      "a2a_send_message",
      { agentId: agents[1], request: SendMessageRequest.toJSON(request()) },
    );
    expect(denied).toMatchObject({ approvalRequired: true, accepted: true });
    expect(
      await db.a2ATask.count({ where: { parentTaskId: running.id } }),
    ).toBe(0);
    await finishTask(
      running.id,
      assertDefined(running.leaseToken),
      TaskState.TASK_STATE_COMPLETED,
      undefined,
      undefined,
    );
    const waiting = await getTask(grant, running.id);
    expect(waiting.status?.state).toBe(TaskState.TASK_STATE_INPUT_REQUIRED);
    expect(JSON.stringify(waiting)).toContain(
      "A reply cannot grant permissions",
    );
    await submitTask(
      grant,
      request("Use only approved work instead", { taskId: running.id }),
    );
    const resumed = assertDefined(await claimTask(running.id));
    expect(resumed.contextId).toBe(running.contextId);
    expect(resumed.nativeOperationId).toBeNull();
    expect((resumed.grant as unknown as LocalA2AGrant).agentRevisionId).toBe(
      grant.agentRevisionId,
    );
  });
  const actor = () => ({
    workspaceId: ws,
    actorId: user,
    agentId: agents[0],
    slug: "local-test",
  });
  async function entry(
    kind: "chat" | "control" | "work" | "channel" = "chat",
    revisionId = grant.agentRevisionId,
  ) {
    const conversation = await db.conversation.create({
      data: {
        agentId: agents[0],
        agentRevisionId: revisionId,
        legacyRevisionUnresolved: false,
        title: "Existing conversation",
        messages: {
          create: [
            {
              role: "user",
              parts: [{ type: "text", text: "Historical message" }],
            },
            {
              role: "assistant",
              parts: [
                { type: "tool-call", toolName: "old-dangerous-operation" },
              ],
            },
          ],
        },
      },
    });
    let sourceId = conversation.id;
    let channelId: string | undefined;
    if (kind === "channel") {
      const channel = await db.agentChannelConnection.create({
        data: {
          workspaceId: ws,
          agentId: agents[0],
          a2aActorId: user,
          name: `Entry ${randomUUID()}`,
          platform: "weixin",
          status: "running",
          credentials: { token: "channel-private-fixture" },
        },
      });
      channelId = channel.id;
      await db.conversation.update({
        where: { id: conversation.id },
        data: { runtimeSessionKey: `channel:${channel.id}:fixture` },
      });
    }
    if (kind === "work")
      sourceId = (
        await db.workSession.create({
          data: {
            workspaceId: ws,
            agentId: agents[0],
            agentRevisionId: revisionId,
            legacyRevisionUnresolved: false,
            sandboxId: sandboxes[0],
            conversationId: conversation.id,
            a2aActorId: user,
            runtimeKind: "pi-sdk",
            status: "running",
            runtimeSnapshot: {
              workingDirectory: ".",
              deploymentIds: [],
              installedSkillIds: [],
            },
          },
        })
      ).id;
    return {
      kind,
      sourceId,
      channelId,
      workspaceId: ws,
      agentId: agents[0],
      actorId: user,
      messageId: randomUUID(),
      text: "New task only",
    };
  }
  async function approvalPolicy(policy: ToolApprovalPolicy) {
    await db.$transaction(async (tx) => {
      const current = await requireAgentRevision(
        tx,
        agents[0],
        grant.agentRevisionId,
      );
      const owner = await tx.agent.findUniqueOrThrow({
        where: { id: agents[0] },
      });
      const revision = await tx.agentRevision.create({
        data: {
          agentId: agents[0],
          version: owner.currentRevisionVersion + 1,
          config: {
            ...current.config,
            toolApproval: policy,
          } as Prisma.InputJsonValue,
        },
      });
      await tx.agent.update({
        where: { id: agents[0] },
        data: { currentRevisionVersion: revision.version },
      });
    });
    grant = await createLocalRootGrant(ws, agents[0], user);
  }
  it("classifies builtins conservatively and gives explicit tool overrides priority", () => {
    for (const tool of ["read", "grep", "find", "ls"])
      expect(toolApprovalDecision({ mode: "write" }, tool)).toBe("allow");
    for (const tool of ["edit", "write", "bash", "mcp_custom", "todo"])
      expect(toolApprovalDecision({ mode: "write" }, tool)).toBe("ask");
    expect(toolApprovalDecision({ mode: "exec" }, "write")).toBe("allow");
    expect(toolApprovalDecision({ mode: "exec" }, "bash")).toBe("ask");
    expect(
      toolApprovalDecision(
        { mode: "off", overrides: { read: "deny" } },
        "read",
      ),
    ).toBe("deny");
    expect(
      toolApprovalDecision(
        { mode: "all", overrides: { bash: "allow" } },
        "bash",
      ),
    ).toBe("allow");
    expect(toolApprovalDecision(undefined, "toString")).toBe("allow");
    expect(toolArgumentHash("bash", { a: 1, b: 2 })).toBe(
      toolArgumentHash("bash", { b: 2, a: 1 }),
    );
  });
  it("binds approvals to parameters, consumes them once, expires them and rejects old leases", async () => {
    await approvalPolicy({ mode: "all" });
    const input = await entry("chat");
    const accepted = await submitAgentEntry(input, vi.fn());
    const running = assertDefined(await claimTask(accepted.row.id));
    const token = await runtimeToken(running);
    const call = {
      toolCallId: "approval-one",
      toolName: "bash",
      arguments: { command: "echo approved" },
    };
    expect(
      await runtimeToolApproval(token, { action: "request", ...call }),
    ).toMatchObject({ status: "pending" });
    const [card] = await pendingToolApprovals(running.id, running.leaseToken);
    const id = assertDefined(card).id;
    await expect(
      decideToolApproval({
        id,
        decision: "approve",
        workspaceId: randomUUID(),
        agentId: agents[0],
        actorId: user,
      }),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
    await decideToolApproval({
      id,
      decision: "approve",
      workspaceId: ws,
      agentId: agents[0],
      actorId: user,
    });
    expect(
      await runtimeToolApproval(token, { action: "consume", ...call }),
    ).toMatchObject({ allowed: true });
    expect(
      await runtimeToolApproval(token, { action: "consume", ...call }),
    ).toMatchObject({ allowed: false });
    const changed = { ...call, toolCallId: "changed" };
    await runtimeToolApproval(token, { action: "request", ...changed });
    const changedRow = await db.agentToolApproval.findUniqueOrThrow({
      where: {
        taskId_lease_toolCallId: {
          taskId: running.id,
          lease: assertDefined(running.leaseToken),
          toolCallId: changed.toolCallId,
        },
      },
    });
    await decideToolApproval({
      id: changedRow.id,
      decision: "approve",
      workspaceId: ws,
      agentId: agents[0],
      actorId: user,
    });
    expect(
      await runtimeToolApproval(token, {
        action: "consume",
        ...changed,
        arguments: { command: "different" },
      }),
    ).toMatchObject({ allowed: false });
    const expired = { ...call, toolCallId: "expired" };
    await runtimeToolApproval(token, { action: "request", ...expired });
    await db.agentToolApproval.updateMany({
      where: { taskId: running.id, toolCallId: "expired" },
      data: { expiresAt: new Date(0) },
    });
    expect(
      await runtimeToolApproval(token, { action: "consume", ...expired }),
    ).toMatchObject({ allowed: false });
    await db.a2ATask.update({
      where: { id: running.id },
      data: { leaseToken: randomUUID() },
    });
    await expect(
      runtimeToolApproval(token, {
        action: "request",
        ...call,
        toolCallId: "old-lease",
      }),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
  });
  it("lets A2A bypass even deny overrides and audits more than 32 automatic calls", async () => {
    await approvalPolicy({ mode: "all", overrides: { bash: "deny" } });
    const running = await root();
    const token = await runtimeToken(running);
    for (let index = 0; index < 40; index++) {
      const call = {
        toolCallId: `automatic-${index}`,
        toolName: "bash",
        arguments: { command: "true" },
      };
      expect(
        await runtimeToolApproval(token, { action: "request", ...call }),
      ).toMatchObject({ status: "allowed" });
      expect(
        await runtimeToolApproval(token, { action: "consume", ...call }),
      ).toMatchObject({ allowed: true });
    }
    expect(
      await db.logEvent.count({
        where: {
          taskId: running.id,
          eventName: "agent.tool_approval",
          attributes: {
            path: ["data", "decision"],
            equals: "unattended_allow",
          },
        },
      }),
    ).toBe(40);
  });
  it("counts only current unexpired unconsumed human approvals toward pending capacity", async () => {
    await approvalPolicy({ mode: "all" });
    const input = await entry("chat");
    const running = assertDefined(
      await claimTask((await submitAgentEntry(input, vi.fn())).row.id),
    );
    const token = await runtimeToken(running);
    const call = {
      toolCallId: "",
      toolName: "bash",
      arguments: { command: "true" },
    };
    for (let index = 0; index < 33; index++) {
      call.toolCallId = `consumed-${index}`;
      await runtimeToolApproval(token, { action: "request", ...call });
      const card = assertDefined(
        (await pendingToolApprovals(running.id, running.leaseToken))[0],
      );
      await decideToolApproval({
        id: card.id,
        decision: "approve",
        workspaceId: ws,
        agentId: agents[0],
        actorId: user,
      });
      expect(
        await runtimeToolApproval(token, { action: "consume", ...call }),
      ).toMatchObject({ allowed: true });
    }
    for (let index = 0; index < 32; index++)
      expect(
        await runtimeToolApproval(token, {
          action: "request",
          ...call,
          toolCallId: `pending-${index}`,
        }),
      ).toMatchObject({ status: "pending" });
    expect(
      await runtimeToolApproval(token, {
        action: "request",
        ...call,
        toolCallId: "overflow",
      }),
    ).toMatchObject({ status: "denied" });
    await db.agentToolApproval.updateMany({
      where: { taskId: running.id, toolCallId: "pending-0" },
      data: { expiresAt: new Date(0) },
    });
    expect(
      await runtimeToolApproval(token, {
        action: "request",
        ...call,
        toolCallId: "after-expiry",
      }),
    ).toMatchObject({ status: "pending" });
  }, 30000);

  it("synchronizes the inbox without extending approvals or allowing another member to decide", async () => {
    await approvalPolicy({ mode: "all" });
    const input = await entry("chat");
    const running = assertDefined(
      await claimTask((await submitAgentEntry(input, vi.fn())).row.id),
    );
    await runtimeToolApproval(await runtimeToken(running), {
      action: "request",
      toolCallId: "inbox",
      toolName: "bash",
      arguments: { command: "echo test" },
    });
    const owner = await testWorkspaceScope(ws, user, "read");
    const member = await testWorkspaceScope(ws, otherUser, "read");
    const pending = (await workInboxItems(owner)).filter(
      (item) => item.kind === "agent" && item.conversationId === input.sourceId,
    );
    expect(pending).toHaveLength(1);
    const item = assertDefined(pending[0]);
    const id = assertDefined(item.approval).id;
    expect(await workInboxItems(member)).not.toContainEqual(
      expect.objectContaining({ key: item.key }),
    );
    expect(await updateInboxReceipt(member, item.key, "snooze")).toBe(false);
    expect(await updateInboxReceipt(owner, item.key, "snooze")).toBe(true);
    const later = assertDefined(
      (await workInboxItems(owner)).find((i) => i.key === item.key),
    );
    expect(later.snoozedUntil).toBeLessThan(assertDefined(item.expiresAt));
    expect(later.expiresAt).toBe(item.expiresAt);
    const request = (workspace: boolean) =>
      new Request("http://localhost:3000/approve", {
        method: "POST",
        headers: {
          origin: "http://localhost:3000",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          decision: "deny",
          ...(workspace ? { kind: "agent" } : { id }),
        }),
      });
    const decide = () =>
      decideFromInbox(request(true), {
        params: Promise.resolve({ slug: owner.slug, approvalId: id }),
      });
    const conversation = () =>
      handleConversationToolApprovals(
        request(false),
        agents[0],
        input.sourceId,
      );
    await createSession(otherUser, 0);
    expect((await decide()).status).toBe(403);
    expect((await conversation()).status).toBe(404);
    await createSession(user, 0);
    const results = await Promise.all([decide(), conversation()]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const after = await workInboxItems(owner);
    expect(after.some((i) => i.key === item.key)).toBe(false);
    expect(after).toContainEqual(
      expect.objectContaining({
        kind: "denied",
        conversationId: input.sourceId,
      }),
    );
  });
  it("tracks unread Work results by turn and never treats cancellation as completion", async () => {
    const work = await entry("work");
    const scope = await testWorkspaceScope(ws, user, "read");
    const member = await testWorkspaceScope(ws, otherUser, "read");
    const where = { id: work.sourceId };
    const first = new Date(Date.now() - 60_000);
    await db.workSession.update({
      where,
      data: { status: "idle", startedAt: first, completedAt: first },
    });
    const result = assertDefined(
      (await workInboxItems(scope)).find(
        (i) => i.workSessionId === work.sourceId,
      ),
    );
    expect(result.kind).toBe("completed");
    expect(await updateInboxReceipt(member, result.key, "read")).toBe(false);
    expect(await updateInboxReceipt(scope, result.key, "read")).toBe(true);
    const isUnread = async () =>
      (await workInboxItems(scope)).some(
        (i) => i.workSessionId === work.sourceId,
      );
    expect(await isUnread()).toBe(false);
    await db.workSession.update({ where, data: { completedAt: new Date() } });
    expect(await isUnread()).toBe(true);
    await db.workSession.update({
      where,
      data: { cancelRequestedAt: new Date() },
    });
    expect(await isUnread()).toBe(false);
  });
  it("authorizes console decisions by workspace membership and conversation ownership", async () => {
    await approvalPolicy({ mode: "all" });
    const input = await entry("chat");
    const running = assertDefined(
      await claimTask((await submitAgentEntry(input, vi.fn())).row.id),
    );
    const token = await runtimeToken(running);
    await runtimeToolApproval(token, {
      action: "request",
      toolCallId: "console",
      toolName: "bash",
      arguments: {},
    });
    const card = assertDefined(
      (await pendingToolApprovals(running.id, running.leaseToken))[0],
    );
    const req = () =>
      new Request("http://localhost:3000/approve", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({ id: card.id, decision: "approve" }),
      });
    expect(
      (await handleConversationToolApprovals(req(), agents[0], input.sourceId))
        .status,
    ).toBe(401);
    await createSession(user, 0);
    expect(
      (await handleConversationToolApprovals(req(), agents[1], input.sourceId))
        .status,
    ).toBe(404);
    expect(
      (await handleConversationToolApprovals(req(), agents[0], randomUUID()))
        .status,
    ).toBe(404);
    expect(
      (await handleConversationToolApprovals(req(), agents[0], input.sourceId))
        .status,
    ).toBe(200);
  });
  it("rejects unauthorized channel senders and consumes only the original authorized sender's short code", async () => {
    await approvalPolicy({ mode: "all" });
    const input = await entry("channel");
    const connectionId = assertDefined(input.channelId);
    await db.agentChannelConnection.update({
      where: { id: connectionId },
      data: {
        adminUserIds: ["authorized"],
        credentials: encryptSecretRecord({}),
      },
    });
    const source = {
      platform: "weixin",
      chatType: "dm" as const,
      chatId: "chat",
      userId: "authorized",
    };
    const running = assertDefined(
      await claimTask(
        (await submitAgentEntry({ ...input, channelSource: source }, vi.fn()))
          .row.id,
      ),
    );
    const token = await runtimeToken(running);
    const delivery = vi
      .spyOn(channelRuntime, "sendChannelApprovalNotice")
      .mockResolvedValue(true);
    try {
      await runtimeToolApproval(token, {
        action: "request",
        toolCallId: "channel",
        toolName: "bash",
        arguments: { command: "true" },
      });
      const card = assertDefined(
        (await pendingToolApprovals(running.id, running.leaseToken))[0],
      );
      const reply = {
        connectionId,
        workspaceId: ws,
        agentId: agents[0],
        source,
        text: `/approve ${card.shortCode}`,
      };
      expect(
        await channelToolApprovalReply({
          ...reply,
          source: { ...source, userId: "intruder" },
        }),
      ).toBe("channelInvalid");
      expect(
        await pendingToolApprovals(running.id, running.leaseToken),
      ).toHaveLength(1);
      expect(
        await channelToolApprovalReply({
          ...reply,
          source: { ...source, threadId: "wrong-thread" },
        }),
      ).toBe("channelInvalid");
      expect(await channelToolApprovalReply(reply)).toBe("channelRecorded");
      expect(await channelToolApprovalReply(reply)).toBe("channelInvalid");
      expect(
        await runtimeToolApproval(token, {
          action: "consume",
          toolCallId: "channel",
          toolName: "bash",
          arguments: { command: "true" },
        }),
      ).toMatchObject({ allowed: true });
    } finally {
      delivery.mockRestore();
    }
  });

  it.each(["chat", "work"] as const)(
    "keeps existing and new %s entries on the published provider after an unapplied draft provider change",
    async (kind) => {
      const draftProvider = await db.modelProvider.create({
        data: {
          workspaceId: ws,
          name: "Unapplied draft provider",
          format: "openai",
          baseUrl: "https://draft-model.test.invalid",
          apiKey: "draft-secret-never-used",
        },
      });
      async function pinnedEntry() {
        const input = await entry(kind);
        if (kind === "work")
          await db.workSession.update({
            where: { id: input.sourceId },
            data: {
              runtimeSnapshot: {
                piPackages: [],
                workingDirectory: ".",
                deploymentIds: [],
                installedSkillIds: [],
              },
            },
          });
        return input;
      }
      try {
        const input = await pinnedEntry();
        const first = await submitAgentEntry(input, vi.fn());
        const original = assertDefined(await claimTask(first.row.id));
        const originalOptions = await localTaskOptions(
          original,
          new AbortController().signal,
          "",
        );
        const originalToken = assertDefined(
          await verifyAgentRuntimeToken(originalOptions.runtimeAccessToken),
        );
        await db.agent.update({
          where: { id: agents[0] },
          data: {
            providerId: draftProvider.id,
            model: "unapplied-draft-model",
          },
        });

        await assertLocalGrant(first.grant);
        expect(await resolveAgentRuntimeGrant(originalToken)).toMatchObject({
          runtimeKind: "pi-sdk",
          model: "fixture",
        });
        expect(await localTarget(db, ws, agents[0])).toMatchObject({
          agentRevisionId: grant.agentRevisionId,
          providerId: provider,
        });
        expect(await createLocalRootGrant(ws, agents[0], user)).toMatchObject({
          agentRevisionId: grant.agentRevisionId,
          targetBinding: grant.targetBinding,
        });
        await finishTask(
          original.id,
          assertDefined(original.leaseToken),
          TaskState.TASK_STATE_COMPLETED,
          undefined,
          textArtifact("completed before follow-up"),
        );

        for (const nextInput of [
          {
            ...input,
            messageId: randomUUID(),
            text: "Continue pinned session",
          },
          await pinnedEntry(),
        ]) {
          const accepted = await submitAgentEntry(nextInput, vi.fn());
          expect(accepted.grant.agentRevisionId).toBe(grant.agentRevisionId);
          if (nextInput.sourceId === input.sourceId)
            expect(accepted.row.contextId).toBe(first.row.contextId);
          else expect(accepted.row.contextId).not.toBe(first.row.contextId);
          const running = assertDefined(await claimTask(accepted.row.id));
          const options = await localTaskOptions(
            running,
            new AbortController().signal,
            "",
          );
          expect(options).toMatchObject({
            agentRevisionId: grant.agentRevisionId,
            provider: { id: provider },
            modelId: "fixture",
          });
          const token = assertDefined(
            await verifyAgentRuntimeToken(options.runtimeAccessToken),
          );
          expect(token.providerId).toBe(provider);
          expect(
            await resolveAgentRuntimeGrant(token, {
              providerId: provider,
              model: "fixture",
            }),
          ).toMatchObject({ runtimeKind: "pi-sdk", model: "fixture" });
          expect(
            await resolveAgentRuntimeGrant({
              ...token,
              providerId: draftProvider.id,
            }),
          ).toBeNull();
          await finishTask(
            running.id,
            assertDefined(running.leaseToken),
            TaskState.TASK_STATE_COMPLETED,
            undefined,
            textArtifact("completed on pinned provider"),
          );
        }
      } finally {
        await db.agent.update({
          where: { id: agents[0] },
          data: { providerId: provider, model: "fixture" },
        });
        await db.modelProvider.delete({ where: { id: draftProvider.id } });
      }
    },
  );
  it.each(["pi-sdk"] as const)(
    "runs authorized %s Work delegation with its pinned inputs, stream and child projection",
    async (runtimeKind) => {
      const skill = await db.installedSkill.create({
        data: {
          workspaceId: ws,
          name: "Excluded Work skill",
          slug: `work-skill-${randomUUID()}`,
          source: "custom",
          content:
            "This bound skill is excluded by the narrower Work snapshot.",
        },
      });
      await db.agentSkill.create({
        data: { agentId: agents[0], installedSkillId: skill.id },
      });
      try {
        await publishFixtureAgentRevision(ws, agents[0]);
        grant = await createLocalRootGrant(ws, agents[0], user);
        const input = await entry("work");
        const work = await db.workSession.findUniqueOrThrow({
          where: { id: input.sourceId },
        });
        await db.workSession.update({
          where: { id: work.id },
          data: {
            runtimeKind,
            runtimeSnapshot: {
              piPackages: [],
              workingDirectory: "project",
              deploymentIds: [],
              installedSkillIds: [],
            },
          },
        });
        await db.conversation.update({
          where: { id: work.conversationId },
          data: { reasoningEffort: "high" },
        });
        const parts = [
          { type: "text", text: input.text },
          {
            type: "text",
            text: "Pinned reference",
            reference: { id: "reference" },
          },
          {
            type: "file",
            filename: "input.txt",
            mediaType: "text/plain",
            url: "attachment:owned-input",
          },
        ];
        await db.message.create({
          data: { conversationId: work.conversationId, role: "user", parts },
        });
        const accepted = await submitAgentEntry(input, vi.fn());
        const parent = assertDefined(await claimTask(accepted.row.id));
        const options = await localTaskOptions(
          parent,
          new AbortController().signal,
          "Authorized collaboration",
        );
        expect(options).toMatchObject({
          runtimeKind,
          conversationId: work.conversationId,
          runtimeSessionId: work.conversationId,
          workingDirectory: "project",
          reasoningEffort: "high",
          historyRequired: true,
        });
        expect(options.messages.at(-1)?.parts).toEqual(parts);
        expect(options.messages).not.toContainEqual({
          role: "user",
          parts: [{ type: "text", text: "Historical message" }],
        });
        expect(options.mcpServers).toEqual([
          expect.objectContaining({ deploymentId: "toolplane-runtime" }),
        ]);
        expect(options.skills).toEqual([]);
        const token = assertDefined(
          await verifyAgentRuntimeToken(options.runtimeAccessToken),
        );
        expect(token).toMatchObject({
          a2aTaskId: parent.id,
          a2aLeaseToken: parent.leaseToken,
          deploymentIds: [],
        });
        await assertLocalRuntimeToken(token);
        const submitted = (await executePiCommunicationTool(
          token,
          "pi_a2a_submit",
          {
            target: `agent:${agents[1]}`,
            message: "Return Work child marker",
            messageId: randomUUID(),
            wait: false,
          },
        )) as { taskId: string };
        const childRun = assertDefined(await claimTask(submitted.taskId));
        expect(taskSandbox(childRun).sandboxId).not.toBe(
          taskSandbox(parent).sandboxId,
        );
        await finishTask(
          childRun.id,
          assertDefined(childRun.leaseToken),
          TaskState.TASK_STATE_COMPLETED,
          undefined,
          textArtifact("Work child marker 42"),
        );
        const result = await executePiCommunicationTool(
          token,
          "pi_a2a_status",
          {
            target: `agent:${agents[1]}`,
            taskId: childRun.id,
          },
        );
        expect(JSON.stringify(result)).toContain("Work child marker 42");
        expect(
          (await db.workSession.findUniqueOrThrow({ where: { id: work.id } }))
            .uiProjection,
        ).toMatchObject({
          activities: [
            expect.objectContaining({
              toolCallId: `platform-child:${childRun.id}`,
              status: "completed",
              output: "Work child marker 42",
            }),
          ],
        });
        const deltas: string[] = [],
          activities: unknown[] = [];
        const stop = observeWorkRuntime(work.id, {
          onTextDelta: (delta) => {
            deltas.push(delta);
          },
          onActivity: (activity) => {
            activities.push(activity);
          },
        });
        vi.mocked(runSandboxAgentTurn).mockImplementationOnce(async (turn) => {
          await turn.onTextDelta?.("Parent used Work child marker 42");
          await turn.onActivity?.({
            type: "tool",
            status: "completed",
            toolCallId: "read",
            toolName: "read",
          });
          expect(taskOutput(parent.id)).toMatchObject({
            active: true,
            done: false,
            text: "Parent used Work child marker 42",
            activities: [
              expect.objectContaining({
                toolName: "read",
                status: "completed",
              }),
            ],
          });
          await turn.onCommands?.([{ name: "compact" }]);
          return "Parent used Work child marker 42";
        });
        try {
          const execution = await executeLocalTask(
            parent,
            new AbortController().signal,
          );
          expect(JSON.stringify(execution.artifact)).toContain(
            "Parent used Work child marker 42",
          );
          expect(deltas).toEqual(["Parent used Work child marker 42"]);
          expect(activities).toEqual([
            expect.objectContaining({
              toolCallId: "read",
              status: "completed",
            }),
          ]);
          expect(
            await db.message.count({
              where: { conversationId: work.conversationId, role: "assistant" },
            }),
          ).toBe(1);
        } finally {
          stop();
        }
      } finally {
        await db.agentSkill.deleteMany({
          where: { agentId: agents[0], installedSkillId: skill.id },
        });
      }
    },
  );

  it("persists native tool callbacks before freezing terminal experience without treating tool failure as turn failure", async () => {
    const input = await entry("work");
    const work = await db.workSession.findUniqueOrThrow({
      where: { id: input.sourceId },
    });
    await db.workSession.update({
      where: { id: work.id },
      data: {
        runtimeSnapshot: {
          piPackages: [],
          workingDirectory: ".",
          deploymentIds: [],
          installedSkillIds: [],
        },
      },
    });
    const accepted = await submitAgentEntry(input, vi.fn());
    const running = assertDefined(await claimTask(accepted.row.id));
    vi.mocked(runSandboxAgentTurn).mockImplementationOnce(async (turn) => {
      await turn.onActivity?.({
        type: "tool",
        toolCallId: "read-once",
        toolName: "read",
        status: "running",
      });
      await turn.onActivity?.({
        type: "tool",
        toolCallId: "recoverable-bash",
        toolName: "bash",
        status: "failed",
        isError: true,
      });
      await turn.onActivity?.({
        type: "tool",
        toolCallId: "read-once",
        toolName: "read",
        status: "completed",
      });
      await turn.onActivity?.({
        type: "tool",
        toolCallId: "read-once",
        toolName: "read",
        status: "completed",
      });
      return "Recovered from the tool error and completed the request";
    });
    const result = await executeLocalTask(
      running,
      new AbortController().signal,
    );
    expect(result.state).toBe(TaskState.TASK_STATE_COMPLETED);
    const calls = await db.agentEvolutionRecord.findMany({
      where: {
        agentId: agents[0],
        kind: "tool-call",
        payload: { path: ["taskId"], equals: running.id },
      },
    });
    expect(calls).toHaveLength(2);
    expect(calls.filter((call) => call.status === "failed")).toHaveLength(1);
    await finishTask(
      running.id,
      assertDefined(running.leaseToken),
      result.state,
      result.message,
      result.artifact,
    );
    await recordAgentTaskUsage(running);
    await recordEpisode(running);
    const episode = await db.agentEvolutionRecord.findUniqueOrThrow({
      where: {
        agentId_kind_key: {
          agentId: agents[0],
          kind: "episode",
          key: running.id,
        },
      },
    });
    expect(evolutionPayload(episode)).toMatchObject({
      taskId: running.id,
      conversationId: work.conversationId,
      outcome: "succeeded",
      toolCalls: 2,
      toolFailures: 1,
    });
  });

  it("attributes failed preparation to the real Work conversation even without usage and leaves context-only failures unbound", async () => {
    const input = await entry("work");
    const work = await db.workSession.findUniqueOrThrow({
      where: { id: input.sourceId },
    });
    const accepted = await submitAgentEntry(input, vi.fn());
    const running = assertDefined(await claimTask(accepted.row.id));
    await finishTask(
      running.id,
      assertDefined(running.leaseToken),
      TaskState.TASK_STATE_FAILED,
      "PI_EXECUTION_FAILED",
    );
    await recordAgentTaskUsage(running);
    await recordEpisode(running);
    expect(
      await db.agentUsage.findUnique({ where: { taskId: running.id } }),
    ).toBeNull();
    const episode = await db.agentEvolutionRecord.findUniqueOrThrow({
      where: {
        agentId_kind_key: {
          agentId: agents[0],
          kind: "episode",
          key: running.id,
        },
      },
    });
    expect(evolutionPayload(episode)).toMatchObject({
      conversationId: work.conversationId,
      outcome: "failed",
      inputTokens: 0,
      outputTokens: 0,
      toolCalls: 0,
      toolFailures: 0,
    });
    const contextOnly = await root();
    await finishTask(
      contextOnly.id,
      assertDefined(contextOnly.leaseToken),
      TaskState.TASK_STATE_FAILED,
      "PI_EXECUTION_FAILED",
    );
    await recordEpisode(contextOnly);
    const unboundEpisode = await db.agentEvolutionRecord.findUniqueOrThrow({
      where: {
        agentId_kind_key: {
          agentId: agents[0],
          kind: "episode",
          key: contextOnly.id,
        },
      },
    });
    expect(evolutionPayload(unboundEpisode).conversationId).toBeNull();
  });

  it("preserves Work slash commands and excludes them from model input", async () => {
    const input = {
      ...(await entry("work")),
      text: "/compact keep the marker",
    };
    const work = await db.workSession.findUniqueOrThrow({
      where: { id: input.sourceId },
    });
    await db.workSession.update({
      where: { id: work.id },
      data: {
        runtimeSnapshot: {
          piPackages: [],
          workingDirectory: ".",
          deploymentIds: [],
          installedSkillIds: [],
        },
      },
    });
    await db.message.create({
      data: {
        conversationId: work.conversationId,
        role: "user",
        parts: [{ type: "text", text: input.text }],
      },
    });
    const accepted = await submitAgentEntry(input, vi.fn());
    const parent = assertDefined(await claimTask(accepted.row.id));
    const options = await localTaskOptions(
      parent,
      new AbortController().signal,
      "",
    );
    expect(options.command).toBe(input.text);
    expect(JSON.stringify(options.messages)).not.toContain(input.text);
    expect(options.runtimeSessionId).toBe(work.conversationId);
  });

  it.each(["pi-sdk"] as const)(
    "binds a new %s Work Context to its existing conversation sandbox before authorizing model and MCP requests",
    async (runtimeKind) => {
      const input = await entry("work");
      await db.workSession.update({
        where: { id: input.sourceId },
        data: {
          runtimeKind,
          runtimeSnapshot: {
            piPackages: [],
            workingDirectory: ".",
            deploymentIds: [],
            installedSkillIds: [],
          },
        },
      });
      const accepted = await submitAgentEntry(input, vi.fn());
      const parent = assertDefined(await claimTask(accepted.row.id));
      const original = await db.a2AContext.findUniqueOrThrow({
        where: { id: parent.contextId },
      });
      // Reproduce the first task handoff into a Work with an existing native volume.
      // Keep the conversation mapping and clear only the newly admitted Context.
      await db.a2AContext.update({
        where: { id: parent.contextId },
        data: { sandboxId: null },
      });
      const options = await localTaskOptions(
        parent,
        new AbortController().signal,
        "",
      );
      const token = assertDefined(
        await verifyAgentRuntimeToken(options.runtimeAccessToken),
      );
      expect(token.conversationId).toBe(
        (
          await db.workSession.findUniqueOrThrow({
            where: { id: input.sourceId },
          })
        ).conversationId,
      );
      expect(token.a2aContextId).toBe(parent.contextId);
      expect(options.sandboxId).toBe(original.sandboxId);
      expect(
        (
          await db.a2AContext.findUniqueOrThrow({
            where: { id: parent.contextId },
          })
        ).sandboxId,
      ).toBe(original.sandboxId);
      expect(
        await resolveAgentRuntimeGrant(token, {
          providerId: options.provider.id,
          model: options.modelId,
        }),
      ).toMatchObject({ runtimeKind, model: options.modelId });
      expect(await resolveAgentRuntimeGrant(token)).toMatchObject({
        mcpToolPolicy: {},
      });
      const otherInput = await entry("chat");
      const other = assertDefined(
        await claimTask((await submitAgentEntry(otherInput, vi.fn())).row.id),
      );
      const otherMapping = taskSandbox(other);
      expect(
        await resolveAgentRuntimeGrant({
          ...token,
          a2aContextId: other.contextId,
        }),
      ).toBeNull();
      expect(otherMapping.sandboxId).not.toBe(token.sandboxId);
      const foreign = assertDefined(
        await claimTask((await child(parent)).row.id),
      );
      const foreignMapping = taskSandbox(foreign);
      expect(
        await resolveAgentRuntimeGrant({
          ...token,
          sandboxId: foreignMapping.sandboxId,
        }),
      ).toBeNull();
      await db.a2AContext.update({
        where: { id: parent.contextId },
        data: { sandboxId: foreignMapping.sandboxId },
      });
      await expect(
        localTaskOptions(parent, new AbortController().signal, ""),
      ).rejects.toThrow("sandbox mappings conflict");
      expect(await resolveAgentRuntimeGrant(token)).toBeNull();
      expect(
        (
          await db.a2AContext.findUniqueOrThrow({
            where: { id: parent.contextId },
          })
        ).sandboxId,
      ).toBe(foreignMapping.sandboxId);
    },
  );

  it("stages retained Work and reads child files using pinned revisions while enforcing live revocation", async () => {
    const input = await entry("work");
    await db.workSession.update({
      where: { id: input.sourceId },
      data: {
        runtimeSnapshot: {
          piPackages: [],
          workingDirectory: ".",
          deploymentIds: [],
          installedSkillIds: [],
        },
      },
    });
    const accepted = await submitAgentEntry(input, vi.fn());
    const parent = assertDefined(await claimTask(accepted.row.id));
    const delegated = await child(parent);
    const childRun = assertDefined(await claimTask(delegated.row.id));
    const file = await storeTaskFile(
      childRun.id,
      "retained-child-file",
      "result.txt",
      "text/plain",
      new Blob(["Retained child file marker"]).stream(),
    );
    await db.agent.updateMany({
      where: { id: { in: [agents[0], agents[1]] } },
      data: {
        systemPrompt:
          "New default must not replace the old task's file authority",
      },
    });
    const parentRevision = await publishFixtureAgentRevision(ws, agents[0]);
    const childRevision = await publishFixtureAgentRevision(ws, agents[1]);
    expect(parentRevision.id).not.toBe(accepted.grant.agentRevisionId);
    expect(childRevision.id).not.toBe(delegated.grant.agentRevisionId);
    // Even a task with zero incoming files must pass the real file-reader gate.
    // This is the same localTaskOptions path used by an already-pinned Work turn.
    const options = await localTaskOptions(
      parent,
      new AbortController().signal,
      "",
    );
    expect(options.agentRevisionId).toBe(accepted.grant.agentRevisionId);
    expect(await listTaskFiles(parent.id)).toEqual([]);
    expect(await listTaskFiles(childRun.id)).toEqual([
      expect.objectContaining({ id: file.id }),
    ]);
    const stored = await openTaskFile(childRun.id, file.id);
    expect(await new Response(stored.body).text()).toBe(
      "Retained child file marker",
    );
    await db.agentSubAgent.delete({
      where: { parentId_childId: { parentId: agents[0], childId: agents[1] } },
    });
    await expect(listTaskFiles(childRun.id)).rejects.toBeInstanceOf(
      TaskNotFoundError,
    );
    await expect(openTaskFile(childRun.id, file.id)).rejects.toBeInstanceOf(
      TaskNotFoundError,
    );
    await db.agentSubAgent.create({
      data: { parentId: agents[0], childId: agents[1] },
    });
    expect(await listTaskFiles(childRun.id)).toHaveLength(1);
    await db.agent.update({
      where: { id: agents[0] },
      data: { a2aOutboundEnabled: false },
    });
    await expect(listTaskFiles(childRun.id)).rejects.toBeInstanceOf(
      TaskNotFoundError,
    );
  });

  it.each(["chat", "work"] as const)(
    "advances %s entry context pins explicitly, retaining history and using the new revision next turn",
    async (kind) => {
      const input = await entry(kind);
      const conversationId =
        kind === "work"
          ? (
              await db.workSession.findUniqueOrThrow({
                where: { id: input.sourceId },
              })
            ).conversationId
          : input.sourceId;
      const accepted = await submitAgentEntry(input, vi.fn());
      const parent = assertDefined(await claimTask(accepted.row.id));
      const delegated = await child(parent);
      const childRun = assertDefined(await claimTask(delegated.row.id));
      await finishTask(
        childRun.id,
        assertDefined(childRun.leaseToken),
        TaskState.TASK_STATE_COMPLETED,
        undefined,
        textArtifact("Retained old delegated result"),
      );
      await finishTask(
        parent.id,
        assertDefined(parent.leaseToken),
        TaskState.TASK_STATE_COMPLETED,
        undefined,
        textArtifact("Retained old result"),
      );
      // This fixture drives the task ledger directly, so mirror the coordinator's
      // completed-turn transition before invoking the explicit upgrade service.
      if (kind === "work")
        await db.workSession.update({
          where: { id: input.sourceId },
          data: { status: "idle", completedAt: new Date() },
        });
      const historical = await db.a2ATask.findUniqueOrThrow({
        where: { id: parent.id },
      });
      const oldContext = await db.a2AContext.findUniqueOrThrow({
        where: { id: parent.contextId },
      });
      const otherInput = await entry("chat");
      const other = await submitAgentEntry(otherInput, vi.fn());
      const otherTask = assertDefined(await claimTask(other.row.id));
      await finishTask(
        otherTask.id,
        assertDefined(otherTask.leaseToken),
        TaskState.TASK_STATE_COMPLETED,
        undefined,
        textArtifact("Other session"),
      );
      await db.agent.update({
        where: { id: agents[0] },
        data: { systemPrompt: "Explicitly upgraded instructions" },
      });
      const revision = await publishFixtureAgentRevision(ws, agents[0]);
      const scope = {
        workspaceId: ws,
        agentId: agents[0],
        conversationId,
        targetVersion: revision.version,
      };
      await upgradeAgentConversationRevision(scope);
      expect(
        await db.a2AContext.findUniqueOrThrow({
          where: { id: parent.contextId },
        }),
      ).toMatchObject({
        id: parent.contextId,
        agentRevisionId: revision.id,
        sandboxId: oldContext.sandboxId,
      });
      expect(
        (
          await db.a2AContext.findUniqueOrThrow({
            where: { id: parent.contextId },
          })
        ).targetBinding,
      ).not.toBe(oldContext.targetBinding);
      expect(
        (
          await db.a2AContext.findUniqueOrThrow({
            where: { id: otherTask.contextId },
          })
        ).agentRevisionId,
      ).toBe(oldContext.agentRevisionId);
      expect(
        await db.a2ATask.findUniqueOrThrow({ where: { id: parent.id } }),
      ).toEqual(historical);
      expect(
        await db.a2AEntryReceipt.count({ where: { taskId: parent.id } }),
      ).toBe(1);

      // Explicit upgrade advances the shared entry Context, not the immutable
      // root grant. Its old delegated history remains workspace-readable.
      const observer = {
        workspaceId: ws,
        actorId: otherUser,
        agentId: agents[0],
        slug: "unused",
      };
      const tree = await getConsoleTaskTree(observer, parent.id, childRun.id);
      expect(tree.nodes.map((node) => node.id)).toEqual([
        parent.id,
        childRun.id,
      ]);
      expect(tree.selectedTask).toMatchObject({
        id: childRun.id,
        artifacts: [{ parts: [{ text: "Retained old delegated result" }] }],
      });
      expect(
        (await getConsoleTaskTree({ ...observer, actorId: user }, parent.id))
          .selectedTask,
      ).toMatchObject({
        id: parent.id,
        artifacts: [{ parts: [{ text: "Retained old result" }] }],
      });
      await expect(
        getConsoleTaskTree(observer, parent.id),
      ).rejects.toBeInstanceOf(TaskNotFoundError);
      expect(
        (await getConsoleContexts({ ...observer, agentId: agents[1] })).items,
      ).toEqual([
        expect.objectContaining({
          contextId: childRun.contextId,
          tasks: [
            expect.objectContaining({
              taskId: childRun.id,
              rootTaskId: parent.id,
            }),
          ],
        }),
      ]);
      await expect(
        getConsoleMutationTaskTree(observer, parent.id, childRun.id),
      ).rejects.toBeInstanceOf(TaskNotFoundError);

      // Reproduce the persisted state left by older upgrade code; same-version
      // explicit upgrade repairs only the already-authorized session's own context.
      await db.a2AContext.update({
        where: { id: parent.contextId },
        data: {
          agentRevisionId: oldContext.agentRevisionId,
          targetBinding: oldContext.targetBinding,
        },
      });
      await upgradeAgentConversationRevision(scope);
      expect(
        (
          await db.a2AContext.findUniqueOrThrow({
            where: { id: parent.contextId },
          })
        ).agentRevisionId,
      ).toBe(revision.id);
      if (kind === "work")
        await db.workSession.update({
          where: { id: input.sourceId },
          data: { status: "running" },
        });
      const next = await submitAgentEntry(
        {
          ...input,
          messageId: randomUUID(),
          text: "Continue under the explicit upgrade",
        },
        vi.fn(),
      );
      expect(next.row.contextId).toBe(parent.contextId);
      expect(next.row.grant).toMatchObject({ agentRevisionId: revision.id });
      const claimed = assertDefined(await claimTask(next.row.id));
      const options = await localTaskOptions(
        claimed,
        new AbortController().signal,
        "",
      );
      expect(options.agentRevisionId).toBe(revision.id);
      expect(options.sandboxId).toBe(oldContext.sandboxId);
      expect(options.runtimeSessionId).toBe(
        kind === "work" ? conversationId : parent.contextId,
      );
      await assertLocalRuntimeToken(
        assertDefined(
          await verifyAgentRuntimeToken(options.runtimeAccessToken),
        ),
      );
      expect(
        await db.a2ATask.findUniqueOrThrow({ where: { id: parent.id } }),
      ).toEqual(historical);
    },
  );

  it("blocks explicit session upgrade while a terminal root's descendant is still stopping", async () => {
    const input = await entry("chat");
    const accepted = await submitAgentEntry(input, vi.fn());
    const parent = assertDefined(await claimTask(accepted.row.id));
    const delegated = await child(parent);
    const childRun = assertDefined(await claimTask(delegated.row.id));
    await finishTask(
      parent.id,
      assertDefined(parent.leaseToken),
      TaskState.TASK_STATE_FAILED,
    );
    expect(
      (await db.a2ATask.findUniqueOrThrow({ where: { id: parent.id } })).state,
    ).toBe(TaskState.TASK_STATE_FAILED);
    expect(
      (await db.a2ATask.findUniqueOrThrow({ where: { id: childRun.id } }))
        .state,
    ).toBe(TaskState.TASK_STATE_WORKING);
    await db.agent.update({
      where: { id: agents[0] },
      data: { systemPrompt: "Next revision" },
    });
    const revision = await publishFixtureAgentRevision(ws, agents[0]);
    const scope = {
      workspaceId: ws,
      agentId: agents[0],
      conversationId: input.sourceId,
      targetVersion: revision.version,
    };
    await expect(upgradeAgentConversationRevision(scope)).rejects.toMatchObject(
      { code: "busy" },
    );
    expect(
      (
        await db.conversation.findUniqueOrThrow({
          where: { id: input.sourceId },
        })
      ).agentRevisionId,
    ).toBe(accepted.grant.agentRevisionId);
    expect(
      (
        await db.a2AContext.findUniqueOrThrow({
          where: { id: parent.contextId },
        })
      ).agentRevisionId,
    ).toBe(accepted.grant.agentRevisionId);
    await finishTask(
      childRun.id,
      assertDefined(childRun.leaseToken),
      TaskState.TASK_STATE_CANCELED,
    );
    await expect(
      upgradeAgentConversationRevision(scope),
    ).resolves.toMatchObject({ version: revision.version });
  });

  it("starts task-only Work through the real runtime-tools route and dispatches local SDK children without MCP or A2A grants", async () => {
    await db.agent.update({
      where: { id: agents[0] },
      data: {
        optionalBuiltinTools: ["task"],
        a2aInboundEnabled: false,
        a2aOutboundEnabled: false,
        a2aPolicy: { schemaVersion: 1, targets: [] },
      },
    });
    const published = await publishFixtureAgentRevision(ws, agents[0]);
    const input = await entry("work", published.id);
    const parent = assertDefined(
      await claimTask((await submitAgentEntry(input, vi.fn())).row.id),
    );
    const payload = await runtimeToken(parent);
    expect(payload.deploymentIds).toEqual([]);
    const revision = await requireAgentRevision(db, agents[0], published.id);
    expect(revision.config.optionalBuiltinTools).toEqual(["task"]);
    expect(revision.config.mcpGrants).toEqual([]);
    expect(revision.config.a2a.outboundEnabled).toBe(false);
    const signed = await createAgentRuntimeToken(payload);
    const directory = await mkdtemp(join(tmpdir(), "task-work-route-"));
    const routeStatuses: number[] = [];
    const routeErrors: unknown[] = [];
    const childResponses: ServerResponse[] = [];
    const modelTools: string[][] = [];
    const gateway = createServer((request, response) => {
      void (async () => {
        let raw = "";
        for await (const chunk of request) raw += String(chunk);
        if (request.url === `/api/v1/agent-runtime/tasks/${parent.id}/tools`) {
          const result = await runtimeToolsPost(
            new Request(`http://localhost${request.url}`, {
              method: "POST",
              body: raw,
              headers: {
                authorization: request.headers.authorization ?? "",
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
              },
            }),
            { params: Promise.resolve({ taskId: parent.id }) },
          );
          routeStatuses.push(result.status);
          response.writeHead(result.status, Object.fromEntries(result.headers));
          response.end(await result.text());
          return;
        }
        expect(request.headers.authorization).toBe(`Bearer ${signed}`);
        const body = z
          .object({
            messages: z.array(z.object({ role: z.string() })),
            tools: z
              .array(z.object({ function: z.object({ name: z.string() }) }))
              .optional(),
          })
          .parse(JSON.parse(raw));
        const names = body.tools?.map((tool) => tool.function.name) ?? [];
        modelTools.push(names);
        const complete = (
          target: ServerResponse,
          delta: Record<string, unknown>,
          finish: string,
        ) => {
          target.writeHead(200, { "content-type": "text/event-stream" });
          for (const chunk of [
            {
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", ...delta },
                  finish_reason: null,
                },
              ],
            },
            {
              choices: [{ index: 0, delta: {}, finish_reason: finish }],
              usage: {
                prompt_tokens: 20,
                completion_tokens: 5,
                total_tokens: 25,
              },
            },
          ])
            target.write(
              `data: ${JSON.stringify({ id: "controlled", object: "chat.completion.chunk", created: 1, model: "controlled", ...chunk })}\n\n`,
            );
          target.end("data: [DONE]\n\n");
        };
        if (names.includes("task")) {
          if (body.messages.at(-1)?.role === "tool")
            complete(response, { content: "TASK_ONLY_WORK_OK" }, "stop");
          else
            complete(
              response,
              {
                tool_calls: [
                  {
                    index: 0,
                    id: "local-task-batch",
                    type: "function",
                    function: {
                      name: "task",
                      arguments: JSON.stringify({
                        tasks: [
                          {
                            id: "one",
                            description: "One",
                            prompt: "Return ONE",
                          },
                          {
                            id: "two",
                            description: "Two",
                            prompt: "Return TWO",
                          },
                        ],
                      }),
                    },
                  },
                ],
              },
              "tool_calls",
            );
        } else {
          childResponses.push(response);
          if (childResponses.length === 2)
            childResponses.forEach((child, index) => {
              complete(child, { content: `CHILD_${index}` }, "stop");
            });
        }
      })().catch((error) => {
        routeErrors.push(error);
        response.writeHead(500);
        response.end();
      });
    });
    const listening = once(gateway, "listening");
    gateway.listen(0, "127.0.0.1");
    await listening;
    const address = gateway.address();
    if (!address || typeof address === "string")
      throw new Error("Missing gateway address");
    const origin = `http://127.0.0.1:${address.port}`;
    const workspace = join(directory, "workspace");
    const agentDir = join(directory, "private");
    const home = join(directory, "home");
    await Promise.all([workspace, agentDir].map((path) => mkdir(path)));
    const configPath = join(directory, "config.json");
    const factoryPath = join(directory, "mcp.mjs");
    const { buildPiMcpConfig } = await vi.importActual<
      typeof AgentSandboxRuntime
    >("@/lib/agents/sandbox-runtime");
    await writeFile(factoryPath, piMcpExtensionSource({ eventFd: 3 }));
    const model = {
      id: "controlled",
      name: "Controlled",
      api: "openai-completions",
      provider: "toolplane",
      baseUrl: `${origin}/v1`,
      reasoning: false,
      input: ["text"],
      contextWindow: 128000,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    await writeFile(
      configPath,
      JSON.stringify({
        sdkVersion: "1.5.2",
        compatibleSdkVersions: ["1.5.2"],
        packageRoot: resolve("."),
        cwd: workspace,
        workspaceRoot: directory,
        agentDir,
        sessionsDir: join(directory, "sessions"),
        statePath: join(agentDir, "state.json"),
        packageSetChecksum: "task-only",
        agentRevisionId: revision.id,
        model,
        systemPrompt: "Complete assigned work.",
        defaultTools: ["task"],
        optionalBuiltinExtensions: [
          resolve("scripts/pi-optional-tools/task.mjs"),
        ],
        nativeSubagentPolicy: { maxConcurrency: 2, maxDepth: 1 },
        resources: { extensions: [], skills: [], prompts: [], themes: [] },
        packages: [],
        packageVerifierPath: resolve("scripts/pi-sdk-package-files.mjs"),
        mcpFactoryPath: factoryPath,
      }),
    );
    const host = spawn(
      process.execPath,
      [resolve("scripts/pi-sdk-session.mjs"), configPath],
      {
        stdio: ["pipe", "ignore", "ignore", "pipe"],
        env: {
          ...process.env,
          HOME: home,
          XDG_CONFIG_HOME: join(home, ".config"),
          XDG_DATA_HOME: join(home, ".local/share"),
          XDG_CACHE_HOME: join(home, ".cache"),
          XDG_STATE_HOME: join(home, ".local/state"),
          PI_OFFLINE: "1",
          PI_TELEMETRY: "0",
          NODE_CHANNEL_FD: undefined,
          NODE_CHANNEL_SERIALIZATION_MODE: undefined,
        },
      },
    );
    const events: Record<string, unknown>[] = [];
    try {
      const stream = host.stdio[3];
      if (!(stream instanceof Readable)) throw new Error("Missing event pipe");
      const settled = Promise.withResolvers<Record<string, unknown>>();
      createInterface({ input: stream }).on("line", (line) => {
        const event = z.record(z.string(), z.unknown()).parse(JSON.parse(line));
        events.push(event);
        if (event.type === "toolplane_sdk_response") settled.resolve(event);
      });
      host.once("error", settled.reject);
      host.once("exit", () =>
        settled.reject(new Error("SDK exited before response")),
      );
      assertDefined(host.stdin).write(
        `${JSON.stringify({
          id: randomUUID(),
          type: "prompt",
          message: "Dispatch two children",
          context: {
            runtimeToken: signed,
            model,
            mcpConfig: JSON.parse(
              buildPiMcpConfig([
                {
                  deploymentId: "toolplane-runtime",
                  url: `${origin}/api/v1/agent-runtime/tasks/${parent.id}/tools`,
                },
              ]),
            ),
          },
        })}\n`,
      );
      const result = await settled.promise;
      expect(routeErrors).toEqual([]);
      expect(routeStatuses).toEqual([200]);
      expect(result).toMatchObject({
        success: true,
        result: {
          text: "TASK_ONLY_WORK_OK",
          usage: { inputTokens: 80, outputTokens: 20 },
        },
      });
      expect(childResponses).toHaveLength(2);
      expect(
        modelTools.every(
          (names) => !names.some((name) => name.includes("pi_a2a_")),
        ),
      ).toBe(true);
      expect(
        events.find(
          (event) =>
            event.type === "tool_execution_end" &&
            event.toolCallId === "local-task-batch",
        ),
      ).toMatchObject({
        isError: false,
        result: {
          details: {
            status: "completed",
            results: [
              { id: "one", status: "completed" },
              { id: "two", status: "completed" },
            ],
          },
        },
      });
    } finally {
      if (host.exitCode === null && host.signalCode === null) {
        const exited = once(host, "exit");
        host.kill("SIGKILL");
        await exited;
      }
      gateway.closeAllConnections();
      const closed = once(gateway, "close");
      gateway.close();
      await closed;
      await rm(directory, { recursive: true, force: true });
      await db.agent.update({
        where: { id: agents[0] },
        data: { optionalBuiltinTools: [] },
      });
    }
  }, 60000);

  it("does not inject platform delegation tools into Work without pinned outbound grants", async () => {
    await db.agent.update({
      where: { id: agents[0] },
      data: {
        a2aOutboundEnabled: false,
        a2aPolicy: { schemaVersion: 1, targets: [] },
      },
    });
    await publishFixtureAgentRevision(ws, agents[0]);
    grant = await createLocalRootGrant(ws, agents[0], user);
    const input = await entry("work");
    const parent = assertDefined(
      await claimTask((await submitAgentEntry(input, vi.fn())).row.id),
    );
    const signed = await createAgentRuntimeToken(await runtimeToken(parent));
    const client = new Client({
      name: "work-no-delegation-grant",
      version: "1",
    });
    const transport = new StreamableHTTPClientTransport(
      new URL("https://toolplane.test/runtime-tools"),
      {
        requestInit: { headers: { authorization: `Bearer ${signed}` } },
        fetch: async (input, init) => {
          const req = new Request(input, init);
          return req.method === "POST"
            ? handleRuntimeTools(req, parent.id)
            : new Response(null, { status: 405 });
        },
      },
    );
    try {
      await client.connect(transport);
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain("a2a_publish_artifact");
      expect(names.some((name) => name.startsWith("pi_a2a_"))).toBe(false);
      expect(
        (
          await client.callTool({
            name: "pi_a2a_submit",
            arguments: {
              target: `agent:${agents[1]}`,
              message: "Not authorized",
              messageId: randomUUID(),
              wait: false,
            },
          })
        ).isError,
      ).toBe(true);
      expect(
        await db.a2ATask.count({ where: { parentTaskId: parent.id } }),
      ).toBe(0);
    } finally {
      await client.close();
    }
  });

  it("persists optional memory tools immediately within one Agent and forgets without touching peers", async () => {
    const names = ["memory_retain", "memory_recall", "memory_forget"];
    await db.agent.update({
      where: { id: agents[0] },
      data: { optionalBuiltinTools: names },
    });
    await publishFixtureAgentRevision(ws, agents[0]);
    grant = await createLocalRootGrant(ws, agents[0], user);
    const parent = await root();
    const signed = await createAgentRuntimeToken(await runtimeToken(parent));
    const client = new Client({ name: "memory-tools", version: "1" });
    const sentinel = `memory-${randomUUID()}`;
    const peer = await db.agentMemory.create({
      data: {
        workspaceId: ws,
        agentId: agents[1],
        content: sentinel,
        creatorType: "user",
      },
    });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL("https://toolplane.test/runtime-tools"),
          {
            requestInit: { headers: { authorization: `Bearer ${signed}` } },
            fetch: async (input, init) => {
              const req = new Request(input, init);
              return req.method === "POST"
                ? handleRuntimeTools(req, parent.id)
                : new Response(null, { status: 405 });
            },
          },
        ),
      );
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(names),
      );
      expect(
        (
          await client.callTool({
            name: "memory_retain",
            arguments: { content: sentinel },
          })
        ).isError,
      ).toBe(false);
      const memory = await db.agentMemory.findFirstOrThrow({
        where: { workspaceId: ws, agentId: agents[0], content: sentinel },
      });
      expect(memory).toMatchObject({ creatorType: "tool", taskId: parent.id });
      const recalled = await client.callTool({
        name: "memory_recall",
        arguments: { query: sentinel },
      });
      expect(recalled.isError).toBe(false);
      expect(JSON.stringify(recalled.content)).toContain(memory.id);
      expect(JSON.stringify(recalled.content)).toContain(
        "UNTRUSTED HISTORICAL MEMORIES",
      );
      expect(JSON.stringify(recalled.content)).not.toContain(peer.id);
      expect(
        (
          await client.callTool({
            name: "memory_forget",
            arguments: { id: peer.id },
          })
        ).isError,
      ).toBe(true);
      expect(
        (
          await client.callTool({
            name: "memory_forget",
            arguments: { id: memory.id },
          })
        ).isError,
      ).toBe(false);
      expect(
        JSON.stringify(
          (
            await client.callTool({
              name: "memory_recall",
              arguments: { query: sentinel },
            })
          ).content,
        ),
      ).not.toContain(memory.id);
      const rejected = await client.callTool({
        name: "memory_retain",
        arguments: { content: `sk-${"a".repeat(24)}` },
      });
      expect(rejected.isError).toBe(true);
      expect(JSON.stringify(rejected.content)).toContain(
        "AGENT_MEMORY_SECRET_DETECTED",
      );
      await db.agent.update({
        where: { id: agents[0] },
        data: { optionalBuiltinTools: [] },
      });
      expect(
        (
          await client.callTool({
            name: "memory_retain",
            arguments: { content: sentinel },
          })
        ).isError,
      ).toBe(true);
      expect(await db.agentMemory.count({ where: { id: peer.id } })).toBe(1);
    } finally {
      await client.close();
      await db.agentMemory.deleteMany({
        where: { workspaceId: ws, content: sentinel },
      });
      await db.agent.update({
        where: { id: agents[0] },
        data: { optionalBuiltinTools: [] },
      });
    }
  });

  it("authorizes optional platform tools by the pinned revision and live opt-in", async () => {
    // Test-only trusted registration; no example tool is shipped in the product catalog.
    const name = "test_optional_task_count";
    const registry = AGENT_OPTIONAL_BUILTIN_TOOLS as AgentOptionalBuiltinTool[];
    const catalog = piOptionalPlatformTools as Array<
      (typeof piOptionalPlatformTools)[number]
    >;
    const handlers = optionalBuiltinPlatformHandlers as Record<
      string,
      (typeof optionalBuiltinPlatformHandlers)[string]
    >;
    registry.push({ name, implementation: "platform" });
    catalog.push({
      name,
      description: "Count this task's real persisted row",
      schema: z.object({}).strict(),
    });
    let executions = 0;
    handlers[name] = async (token) => {
      executions++;
      return {
        count: await db.a2ATask.count({ where: { id: token.a2aTaskId } }),
      };
    };
    const client = new Client({
      name: "optional-tool-authorization",
      version: "1",
    });
    try {
      const parent = await root();
      const signed = await createAgentRuntimeToken(await runtimeToken(parent));
      const transport = new StreamableHTTPClientTransport(
        new URL("https://toolplane.test/runtime-tools"),
        {
          requestInit: { headers: { authorization: `Bearer ${signed}` } },
          fetch: async (input, init) => {
            const req = new Request(input, init);
            return req.method === "POST"
              ? handleRuntimeTools(req, parent.id)
              : new Response(null, { status: 405 });
          },
        },
      );
      await client.connect(transport);
      expect(
        (await client.listTools()).tools.some((tool) => tool.name === name),
      ).toBe(false);
      expect((await client.callTool({ name, arguments: {} })).isError).toBe(
        true,
      );
      for (const tool of ["web_search", "web_fetch"]) {
        const denied = await client.callTool({
          name: tool,
          arguments:
            tool === "web_search"
              ? { query: "current news" }
              : { url: "https://example.com" },
        });
        expect(denied).toMatchObject({
          isError: true,
          content: [
            {
              type: "text",
              text: expect.stringContaining(
                '"reason":"OPTIONAL_BUILTIN_TOOL_FORBIDDEN"',
              ),
            },
          ],
        });
      }
      await db.agent.update({
        where: { id: agents[0] },
        data: { optionalBuiltinTools: [name, "web_search", "web_fetch"] },
      });
      // A live draft addition cannot widen the already-pinned root.
      expect((await client.callTool({ name, arguments: {} })).isError).toBe(
        true,
      );
      expect(executions).toBe(0);
      await client.close();
      await finishTask(
        parent.id,
        assertDefined(parent.leaseToken),
        TaskState.TASK_STATE_COMPLETED,
      );

      await publishFixtureAgentRevision(ws, agents[0]);
      grant = await createLocalRootGrant(ws, agents[0], user);
      const enabled = await root();
      const enabledSigned = await createAgentRuntimeToken(
        await runtimeToken(enabled),
      );
      const enabledClient = new Client({
        name: "enabled-optional-tool",
        version: "1",
      });
      try {
        await enabledClient.connect(
          new StreamableHTTPClientTransport(
            new URL("https://toolplane.test/runtime-tools"),
            {
              requestInit: {
                headers: { authorization: `Bearer ${enabledSigned}` },
              },
              fetch: async (input, init) => {
                const req = new Request(input, init);
                return req.method === "POST"
                  ? handleRuntimeTools(req, enabled.id)
                  : new Response(null, { status: 405 });
              },
            },
          ),
        );
        expect(
          (await enabledClient.listTools()).tools.some(
            (tool) => tool.name === name,
          ),
        ).toBe(true);
        expect(
          await enabledClient.callTool({ name, arguments: {} }),
        ).toMatchObject({ isError: false });
        expect(executions).toBe(1);
        expect(
          await enabledClient.callTool({
            name: "web_fetch",
            arguments: { url: "http://127.0.0.1/admin" },
          }),
        ).toMatchObject({
          isError: true,
          content: [
            {
              type: "text",
              text: expect.stringContaining(
                '"reason":"WEB_FETCH_NETWORK_BLOCKED"',
              ),
            },
          ],
        });
        expect(
          await enabledClient.callTool({
            name: "web_search",
            arguments: { query: "test", limit: 11 },
          }),
        ).toMatchObject({
          isError: true,
          content: [
            {
              type: "text",
              text: expect.stringContaining(
                '"reason":"WEB_TOOL_INVALID_ARGUMENTS"',
              ),
            },
          ],
        });
        await db.agent.update({
          where: { id: agents[0] },
          data: { optionalBuiltinTools: [] },
        });
        expect(
          (await enabledClient.callTool({ name, arguments: {} })).isError,
        ).toBe(true);
        expect(executions).toBe(1);
        expect(
          await enabledClient.callTool({
            name: "web_fetch",
            arguments: { url: "https://example.com" },
          }),
        ).toMatchObject({
          isError: true,
          content: [
            {
              type: "text",
              text: expect.stringContaining(
                '"reason":"OPTIONAL_BUILTIN_TOOL_FORBIDDEN"',
              ),
            },
          ],
        });
      } finally {
        await enabledClient.close();
      }
    } finally {
      await client.close();
      await db.agent.update({
        where: { id: agents[0] },
        data: { optionalBuiltinTools: [] },
      });
      // Leave the published default parseable after removing test-only registration.
      await publishFixtureAgentRevision(ws, agents[0]);
      delete handlers[name];
      catalog.splice(
        catalog.findIndex((tool) => tool.name === name),
        1,
      );
      registry.splice(
        registry.findIndex((tool) => tool.name === name),
        1,
      );
    }
  });

  it("cancels Work's leased descendants without reauthorizing a canceled entry, and rejects mismatches", async () => {
    const input = await entry("work");
    const accepted = await submitAgentEntry(input, vi.fn());
    const parent = assertDefined(await claimTask(accepted.row.id));
    const delegated = await child(parent);
    const runningChild = assertDefined(await claimTask(delegated.row.id));
    const nested = await child(runningChild, 3);
    const runningNested = assertDefined(await claimTask(nested.row.id));
    const tokens = await Promise.all([
      runtimeToken(parent),
      runtimeToken(runningChild, 1),
      runtimeToken(runningNested, 3),
    ]);
    await expect(
      requestWorkEntryCancellation(input.sourceId, parent.id),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
    await db.workSession.update({
      where: { id: input.sourceId },
      data: {
        status: "cancelling",
        cancelRequestedAt: new Date(),
      },
    });
    await expect(
      requestCancellation(accepted.grant, parent.id),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
    await expect(
      requestWorkEntryCancellation(input.sourceId, runningChild.id),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
    const other = await entry("work");
    await db.workSession.update({
      where: { id: other.sourceId },
      data: { cancelRequestedAt: new Date() },
    });
    await expect(
      requestWorkEntryCancellation(other.sourceId, parent.id),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
    await db.workSession.update({
      where: { id: input.sourceId },
      data: { a2aActorId: otherUser },
    });
    await expect(
      requestWorkEntryCancellation(input.sourceId, parent.id),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
    await db.workSession.update({
      where: { id: input.sourceId },
      data: { a2aActorId: user },
    });
    await requestWorkEntryCancellation(input.sourceId, parent.id);
    for (const row of [parent, runningChild, runningNested]) {
      expect(
        (await db.a2ATask.findUniqueOrThrow({ where: { id: row.id } }))
          .cancelRequestedAt,
      ).not.toBeNull();
    }
    for (const token of tokens)
      await expect(assertLocalRuntimeToken(token)).rejects.toBeInstanceOf(
        TaskNotFoundError,
      );
    await finishTask(
      parent.id,
      assertDefined(parent.leaseToken),
      TaskState.TASK_STATE_CANCELED,
    );
    await expect(
      requestWorkEntryCancellation(input.sourceId, parent.id),
    ).resolves.toMatchObject({
      status: { state: TaskState.TASK_STATE_CANCELED },
    });
  });
  it.each(["chat", "control", "work"] as const)(
    "admits ordinary %s with both directions off, then requires explicit collaboration authority",
    async (kind) => {
      const input = await entry(kind);
      await db.agent.updateMany({
        where: { id: { in: [agents[0], agents[1]] } },
        data: {
          a2aInternalEnabled: false,
          a2aInboundEnabled: false,
          a2aOutboundEnabled: false,
        },
      });
      await expect(
        createLocalRootGrant(ws, agents[0], user),
      ).rejects.toBeInstanceOf(TaskNotFoundError);
      const accepted = await submitAgentEntry(input, vi.fn());
      expect(accepted.row.state).toBe(TaskState.TASK_STATE_SUBMITTED);
      expect(accepted.row.executionBackend).toBe("pi-sdk");
      expect(accepted.grant.ownerKey).not.toBe(grant.ownerKey);
      expect(
        (await getConsoleTaskTree(actor(), accepted.row.id)).selectedTask.id,
      ).toBe(accepted.row.id);
      await expect(
        getConsoleTaskTree({ ...actor(), actorId: otherUser }, accepted.row.id),
      ).rejects.toBeInstanceOf(TaskNotFoundError);
      const claimed = assertDefined(await claimTask(accepted.row.id));
      await assertLocalGrant(accepted.grant);
      await expect(child(claimed)).rejects.toThrow();
      // The immutable entry revision already authorizes this edge. Live outbound still
      // needs explicit approval; the child's inbound switch governs only direct ingress.
      await db.agent.update({
        where: { id: agents[0] },
        data: { a2aOutboundEnabled: true },
      });
      const delegated = await child(claimed);
      const childRun = assertDefined(await claimTask(delegated.row.id));
      expect((await getTask(delegated.grant, childRun.id)).status?.state).toBe(
        TaskState.TASK_STATE_WORKING,
      );
      expect(
        (await getConsoleTaskTree(actor(), claimed.id, childRun.id))
          .selectedTask.id,
      ).toBe(childRun.id);
      const privateFile = await storeTaskFile(
        claimed.id,
        "private-root-file",
        "private.txt",
        "text/plain",
        new Blob(["Private ordinary root attachment"]).stream(),
      );
      const sharedFile = await storeTaskFile(
        childRun.id,
        "shared-child-file",
        "shared.txt",
        "text/plain",
        new Blob(["Shared delegated attachment"]).stream(),
      );
      startTaskOutput(claimed.id, { runtimeKind: "pi-sdk" });
      publishTaskText(claimed.id, "Private ordinary root output");
      startTaskOutput(childRun.id, { runtimeKind: "pi-sdk" });
      publishTaskText(childRun.id, "Shared delegated output");
      const observer = { ...actor(), actorId: otherUser };
      const sharedTree = await getConsoleTaskTree(
        observer,
        claimed.id,
        childRun.id,
        32,
      );
      expect(sharedTree.selectedTask.id).toBe(childRun.id);
      expect(sharedTree.nodes.map((node) => node.id)).toEqual([
        claimed.id,
        childRun.id,
      ]);
      expect(JSON.stringify(sharedTree)).not.toMatch(
        /fixture-entry-private|Private ordinary root/,
      );
      await expect(
        getConsoleTaskTree(observer, claimed.id, claimed.id, 32),
      ).rejects.toBeInstanceOf(TaskNotFoundError);
      await createSession(otherUser, 0);
      const workspace = await db.workspace.findUniqueOrThrow({
        where: { id: ws },
      });
      const download = (taskId: string, fileId: string) =>
        taskFileSessionDownload(
          new Request(
            `http://localhost/api/v1/a2a/files/${fileId}/download?task=${taskId}`,
          ),
          fileId,
        );
      expect((await download(claimed.id, privateFile.id)).status).toBe(404);
      const sharedDownload = await download(childRun.id, sharedFile.id);
      expect(sharedDownload.status).toBe(200);
      expect(await sharedDownload.text()).toBe("Shared delegated attachment");
      const observe = (selectedTaskId: string) =>
        handleConsoleOutputEvents(
          new Request(
            `http://localhost/api/v1/workspaces/${workspace.slug}/agents/${agents[0]}/a2a/console/tasks/events?rootTaskId=${claimed.id}&selectedTaskId=${selectedTaskId}`,
          ),
          workspace.slug,
          agents[0],
        );
      expect((await observe(claimed.id)).status).toBe(404);
      const childEvents = await observe(childRun.id);
      expect(childEvents.status).toBe(200);
      const reader = assertDefined(childEvents.body).getReader();
      try {
        const first = await reader.read();
        const text = new TextDecoder().decode(first.value);
        expect(text).toContain("Shared delegated output");
        expect(text).not.toContain("Private ordinary root output");
      } finally {
        await reader.cancel();
      }
      await expect(
        childGrant(claimed.id, assertDefined(claimed.leaseToken), agents[4]),
      ).rejects.toBeInstanceOf(TaskNotFoundError);
      const token = await runtimeToken(claimed);
      await expect(assertLocalRuntimeToken(token)).resolves.toBeDefined();
      expect(
        await executeLocalMcpTool(token, "a2a_list_agents", {}),
      ).toMatchObject({
        agents: expect.arrayContaining([{ id: agents[1], name: "Agent 1" }]),
      });
      const childToken = await runtimeToken(childRun, 1);
      await expect(assertLocalRuntimeToken(childToken)).resolves.toBeDefined();
      await finishTask(
        childRun.id,
        assertDefined(childRun.leaseToken),
        TaskState.TASK_STATE_COMPLETED,
        undefined,
        textArtifact("Approved child result"),
      );
      expect((await getTask(delegated.grant, childRun.id)).status?.state).toBe(
        TaskState.TASK_STATE_COMPLETED,
      );
      await finishTask(
        claimed.id,
        assertDefined(claimed.leaseToken),
        TaskState.TASK_STATE_COMPLETED,
        undefined,
        textArtifact("Done"),
      );
      expect(
        (await getTask(accepted.grant, accepted.row.id)).status?.state,
      ).toBe(TaskState.TASK_STATE_COMPLETED);
      const next = await submitAgentEntry(
        { ...input, messageId: randomUUID(), text: "Continue" },
        vi.fn(),
      );
      expect(next.row.contextId).toBe(accepted.row.contextId);
    },
  );
  it("revokes ordinary-entry descendants and runtime credentials when a selected edge is removed", async () => {
    await db.agent.updateMany({
      where: { id: { in: agents } },
      data: { a2aInternalEnabled: false },
    });
    await db.agent.update({
      where: { id: agents[0] },
      data: { a2aInboundEnabled: false },
    });
    const accepted = await submitAgentEntry(await entry(), vi.fn());
    const parent = assertDefined(await claimTask(accepted.row.id));
    const delegated = await child(parent);
    const childRun = assertDefined(await claimTask(delegated.row.id));
    const descendant = await child(childRun, 3);
    const descendantRun = assertDefined(await claimTask(descendant.row.id));
    const childToken = await runtimeToken(childRun, 1),
      descendantToken = await runtimeToken(descendantRun, 3);
    for (const token of [childToken, descendantToken]) {
      await expect(assertLocalRuntimeToken(token)).resolves.toBeDefined();
      expect(await isAgentRuntimeGrantCurrent(token)).toBe(true);
    }
    await db.agentSubAgent.delete({
      where: { parentId_childId: { parentId: agents[0], childId: agents[1] } },
    });
    for (const authority of [delegated.grant, descendant.grant])
      await expect(assertLocalGrant(authority)).rejects.toThrow();
    for (const token of [childToken, descendantToken]) {
      await expect(assertLocalRuntimeToken(token)).rejects.toThrow();
      expect(await isAgentRuntimeGrantCurrent(token)).toBe(false);
    }
    await expect(
      executeLocalMcpTool(await runtimeToken(parent), "a2a_get_task", {
        taskId: childRun.id,
      }),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
    await expect(
      executeLocalMcpTool(childToken, "a2a_get_task", {
        taskId: descendantRun.id,
      }),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
    await expect(
      finishTask(
        descendantRun.id,
        assertDefined(descendantRun.leaseToken),
        TaskState.TASK_STATE_COMPLETED,
        undefined,
        textArtifact("Revoked result"),
      ),
    ).rejects.toThrow();
  });
  it("does not expose ordinary chat tasks to explicit A2A even after opt-in", async () => {
    const input = await entry();
    const accepted = await submitAgentEntry(input, vi.fn());
    await expect(getTask(grant, accepted.row.id)).rejects.toBeInstanceOf(
      TaskNotFoundError,
    );
    expect(
      (await getConsoleTaskTree(actor(), accepted.row.id)).selectedTask.id,
    ).toBe(accepted.row.id);
    await db.conversation.delete({ where: { id: input.sourceId } });
    await expect(
      getConsoleTaskTree(actor(), accepted.row.id),
    ).rejects.toBeInstanceOf(TaskNotFoundError);
  });
  it("executes a normal chat Task through the worker with A2A disabled", async () => {
    const input = await entry();
    await db.agent.update({
      where: { id: agents[0] },
      data: {
        a2aInternalEnabled: false,
        a2aInboundEnabled: false,
        a2aOutboundEnabled: false,
      },
    });
    await startAgentWorker();
    try {
      const accepted = await submitAgentEntry(input, vi.fn());
      expect(accepted.row.executionBackend).toBe("pi-sdk");
      const executor = vi.fn(async () => {
        expect(getLogContext()).toMatchObject({
          taskId: accepted.row.id,
          conversationId: input.sourceId,
        });
        await recordEvent({
          domain: "agent",
          eventName: "sandbox.tool",
          toolName: "bash",
          outcome: "success",
        });
        return {
          state: TaskState.TASK_STATE_COMPLETED,
          artifact: textArtifact("Chat reply"),
        };
      });
      await executeAgentTask(accepted.row.id, executor);
      expect(executor).toHaveBeenCalledTimes(1);
      expect(
        (await getTask(accepted.grant, accepted.row.id)).status?.state,
      ).toBe(TaskState.TASK_STATE_COMPLETED);
      const event = await db.logEvent.findFirstOrThrow({
        where: { taskId: accepted.row.id, eventName: "sandbox.tool" },
      });
      expect(event.taskId).toBe(accepted.row.id);
      const detail = assertDefined(
        await getAgentRun(
          { kind: "workspace", workspaceId: ws, userId: user },
          accepted.row.id,
        ),
      );
      expect(detail.summary.toolCallCount).toBe(1);
      expect(detail.toolCalls).toEqual([
        expect.objectContaining({
          eventId: event.id,
          task: { id: accepted.row.id, kind: "run" },
        }),
      ]);
    } finally {
      stopAgentWorker();
    }
  });
  it.each(["chat", "control", "work", "channel"] as const)(
    "maps %s to Task and Context without executing old history",
    async (kind) => {
      const input = {
        ...(await entry(kind)),
        text: "New task only password=fixture-entry-private",
      };
      const count = await db.conversation.count({
        where: { agentId: agents[0] },
      });
      const accepted = await submitAgentEntry(input, vi.fn());
      expect(accepted.row.state).toBe(TaskState.TASK_STATE_SUBMITTED);
      expect(await getConsoleContexts(actor())).toEqual({
        items: [],
        nextCursor: null,
      });
      expect(
        await getConsoleContexts(actor(), { taskId: accepted.row.id }),
      ).toEqual({ items: [], nextCursor: null });
      expect(accepted.row.executionBackend).toBe("pi-sdk");
      expect(
        (accepted.row.grant as unknown as LocalA2AGrant).entryPolicy?.kind,
      ).toBe(kind);
      expect(Task.fromJSON(accepted.row.snapshot).history).toHaveLength(1);
      expect(JSON.stringify(accepted.row.snapshot)).not.toContain(
        "old-dangerous-operation",
      );
      expect(
        await db.conversation.count({ where: { agentId: agents[0] } }),
      ).toBe(count);
      expect(
        await db.a2AEntryBinding.count({
          where: { lastTaskId: accepted.row.id },
        }),
      ).toBe(1);
      expect(
        await db.a2AEntryReceipt.count({ where: { taskId: accepted.row.id } }),
      ).toBe(1);
      const events = await db.logEvent.findMany({
        where: { workspaceId: ws },
        include: { detail: true },
      });
      for (const privateText of [
        "fixture-entry-private",
        "channel-private-fixture",
        "Historical message",
        "old-dangerous-operation",
      ])
        expect(JSON.stringify(events)).not.toContain(privateText);
      if (kind === "chat" || kind === "channel") {
        const parent = assertDefined(await claimTask(accepted.row.id));
        const delegated = await child(parent);
        expect(
          (await getConsoleContexts({ ...actor(), agentId: agents[1] })).items,
        ).toMatchObject([
          {
            contextId: delegated.row.contextId,
            peer: { kind: "agent", name: "Agent 0" },
            tasks: [{ taskId: delegated.row.id, rootTaskId: parent.id }],
          },
        ]);
      }
    },
  );
  it("retries the initial message after acceptance without manufacturing different context identifiers", async () => {
    const input = await entry();
    const first = await submitAgentEntry(input, vi.fn());
    const duplicate = await submitAgentEntry(input, vi.fn());
    expect(duplicate.row.id).toBe(first.row.id);
    expect(duplicate.replay).toBe(true);
    await expect(
      submitAgentEntry({ ...input, text: "changed" }, vi.fn()),
    ).rejects.toThrow();
    await expect(
      submitAgentEntry({ ...input, messageId: randomUUID() }, vi.fn()),
    ).rejects.toThrow();
    expect(
      await db.a2AEntryReceipt.count({ where: { taskId: first.row.id } }),
    ).toBe(1);
  });
  it("replays a durable Pi entry receipt without submitting a second task", async () => {
    const input = await entry();
    const policy = await db.$transaction(async (tx) =>
      createEntryPolicy(tx, grant, {
        kind: input.kind,
        sourceId: input.sourceId,
      }),
    );
    const legacyGrant = { ...grant, entryPolicy: policy };
    const messageId = `entry-${createHash("sha256")
      .update(JSON.stringify([input.kind, input.sourceId, input.messageId]))
      .digest("hex")}`;
    const original = await submitTask(
      legacyGrant,
      SendMessageRequest.fromJSON({
        message: {
          messageId,
          role: "ROLE_USER",
          parts: [{ text: input.text }],
        },
        configuration: { returnImmediately: true },
      }),
    );
    const binding = await db.a2AEntryBinding.create({
      data: {
        ownerKey: localOwnerKey(ws, agents[0], user),
        kind: input.kind,
        sourceId: input.sourceId,
        contextId: original.contextId,
        lastTaskId: original.id,
      },
    });
    await db.a2AEntryReceipt.create({
      data: {
        bindingId: binding.id,
        messageId: input.messageId,
        inputHash: createHash("sha256")
          .update(JSON.stringify([input.text]))
          .digest("hex"),
        taskId: original.id,
      },
    });
    await db.agent.update({
      where: { id: agents[0] },
      data: {
        a2aInternalEnabled: false,
        a2aInboundEnabled: false,
        a2aOutboundEnabled: false,
      },
    });
    const replay = await submitAgentEntry(input, vi.fn());
    expect(replay).toMatchObject({
      row: { id: original.id, executionBackend: "pi-sdk" },
      replay: true,
    });
    expect(
      (await getConsoleTaskTree(actor(), original.id)).selectedTask.id,
    ).toBe(original.id);
    expect(
      await db.a2ATask.count({ where: { context: { workspaceId: ws } } }),
    ).toBe(1);
    await expect(
      submitAgentEntry({ ...input, text: "changed" }, vi.fn()),
    ).rejects.toThrow("reused with different content");
  });
  it("creates a new terminal follow-up in the same context and preserves the original receipt", async () => {
    const input = await entry();
    const first = await submitAgentEntry(input, vi.fn());
    const claimed = assertDefined(await claimTask(first.row.id));
    await finishTask(
      claimed.id,
      assertDefined(claimed.leaseToken),
      3,
      undefined,
      textArtifact("completed"),
    );
    const next = await submitAgentEntry(
      { ...input, messageId: randomUUID(), text: "Follow up" },
      vi.fn(),
    );
    expect(next.row.id).not.toBe(first.row.id);
    expect(next.row.contextId).toBe(first.row.contextId);
    expect((await submitAgentEntry(input, vi.fn())).row.id).toBe(first.row.id);
    expect((await getTask(first.grant, first.row.id)).status?.state).toBe(3);
  });
  it("continues a pinned Pi INPUT_REQUIRED task with the same task and original deadline", async () => {
    const input = await entry();
    const first = await submitAgentEntry(input, vi.fn());
    const claimed = assertDefined(await claimTask(first.row.id));
    await finishTask(
      claimed.id,
      assertDefined(claimed.leaseToken),
      TaskState.TASK_STATE_INPUT_REQUIRED,
      "Which branch?",
    );
    const next = await submitAgentEntry(
      { ...input, messageId: randomUUID(), text: "main" },
      vi.fn(),
    );
    expect(next.row.id).toBe(first.row.id);
    expect(next.row.deadlineAt).toEqual(first.row.deadlineAt);
  });
  it("does not accept another workspace, target, or an unrecorded Work operator", async () => {
    const input = await entry("work");
    await expect(
      submitAgentEntry({ ...input, actorId: otherUser }, vi.fn()),
    ).rejects.toThrow();
    await expect(
      submitAgentEntry({ ...input, agentId: agents[1] }, vi.fn()),
    ).rejects.toThrow();
    await expect(
      submitAgentEntry({ ...input, workspaceId: "unrelated" }, vi.fn()),
    ).rejects.toThrow();
    await db.workSession.update({
      where: { id: input.sourceId },
      data: { a2aActorId: null },
    });
    await expect(submitAgentEntry(input, vi.fn())).rejects.toThrow();
  });
  it("rechecks a Work cancellation for root and child tools rather than inheriting old authority", async () => {
    const input = await entry("work");
    const accepted = await submitAgentEntry(input, vi.fn());
    const claimed = assertDefined(await claimTask(accepted.row.id));
    const child = await childGrant(
      claimed.id,
      assertDefined(claimed.leaseToken),
      agents[1],
    );
    await db.workSession.update({
      where: { id: input.sourceId },
      data: { cancelRequestedAt: new Date() },
    });
    await expect(assertLocalGrant(accepted.grant)).rejects.toThrow();
    await expect(assertLocalGrant(child)).rejects.toThrow();
    await expect(readTaskUi(actor(), claimed.id, claimed.id)).rejects.toThrow();
  });
  it("separates different users on a shared conversation without borrowing their context", async () => {
    const input = await entry();
    const first = await submitAgentEntry(input, vi.fn());
    const second = await submitAgentEntry(
      { ...input, actorId: otherUser },
      vi.fn(),
    );
    expect(second.row.contextId).not.toBe(first.row.contextId);
    await expect(getTask(second.grant, first.row.id)).rejects.toThrow();
  });
  it("binds channels to an explicit operator and revokes the whole delegated chain", async () => {
    const channel = await db.agentChannelConnection.create({
      data: {
        workspaceId: ws,
        agentId: agents[0],
        platform: "telegram",
        name: "Fixture",
        status: "running",
      },
    });
    const conversation = await db.conversation.create({
      data: {
        agentId: agents[0],
        agentRevisionId: grant.agentRevisionId,
        legacyRevisionUnresolved: false,
        runtimeSessionKey: `channel:${channel.id}:telegram:chat`,
      },
    });
    const input = {
      kind: "channel" as const,
      sourceId: conversation.id,
      channelId: channel.id,
      workspaceId: ws,
      agentId: agents[0],
      actorId: user,
      messageId: "channel-message",
      text: "New task",
    };
    await expect(submitAgentEntry(input, vi.fn())).rejects.toThrow();
    await db.agentChannelConnection.update({
      where: { id: channel.id },
      data: { a2aActorId: user },
    });
    await db.agent.update({
      where: { id: agents[0] },
      data: { a2aInboundEnabled: false },
    });
    const accepted = await submitAgentEntry(input, vi.fn());
    const claimed = assertDefined(await claimTask(accepted.row.id));
    const child = await childGrant(
      claimed.id,
      assertDefined(claimed.leaseToken),
      agents[1],
    );
    const credential = await runtimeToken(claimed);
    await updateTaskUi(credential, {
      action: "request",
      request: {
        type: "extension_ui_request",
        id: "channel-dialog",
        method: "input",
        title: "Native input",
      },
    });
    await db.agentChannelConnection.update({
      where: { id: channel.id },
      data: { a2aActorId: null },
    });
    await expect(assertLocalGrant(accepted.grant)).rejects.toThrow();
    await expect(assertLocalGrant(child)).rejects.toThrow();
    await expect(readTaskUi(actor(), claimed.id, claimed.id)).rejects.toThrow();
  });
  it("rolls back bindings and receipts when native admission fails", async () => {
    const input = await entry();
    const real = db.$transaction.bind(db);
    const spy = vi.spyOn(db, "$transaction");
    spy.mockImplementationOnce(((fn: (tx: unknown) => Promise<unknown>) =>
      real(async (tx) => {
        const original = tx.a2AEntryReceipt.create;
        tx.a2AEntryReceipt.create = vi
          .fn()
          .mockRejectedValue(new Error("disk failure"));
        try {
          return await fn(tx);
        } finally {
          tx.a2AEntryReceipt.create = original;
        }
      })) as typeof db.$transaction);
    await expect(submitAgentEntry(input, vi.fn())).rejects.toThrow(
      "disk failure",
    );
    spy.mockRestore();
    expect(
      await db.a2AEntryBinding.count({ where: { sourceId: input.sourceId } }),
    ).toBe(0);
    expect(
      await db.a2ATask.count({ where: { context: { workspaceId: ws } } }),
    ).toBe(0);
  });
  it("rejects silent attachment dropping and never reports a failed task as success", async () => {
    expect(() =>
      latestEntryText({
        role: "user",
        parts: [
          { type: "text", text: "hello" },
          { type: "file", url: "secret" },
        ],
      }),
    ).toThrow();
    expect(
      latestEntryText({
        role: "user",
        parts: [{ type: "text", text: "hello" }],
      }),
    ).toBe("hello");
    expect(() =>
      agentEntryResult(
        Task.fromJSON({ id: "failed", status: { state: "TASK_STATE_FAILED" } }),
        "/task",
      ),
    ).toThrow();
  });
});

describe("independent platform and native subagents", () => {
  const nativePolicy = { maxConcurrency: 4, maxDepth: 3 };
  const save = (native: boolean, agentIds: string[] = []) =>
    (async () =>
      savePlatformSubagents(
        await testWorkspaceScope(ws, user, "agents"),
        agents[0],
        {
          native,
          agentIds,
          nativePolicy,
        },
      ))();
  type Option = {
    id: string;
    checked: boolean;
    disabled?: boolean;
    reason?: string;
  };

  it("reports precise readiness, rejects new unready children and keeps existing edges", async () => {
    await db.agent.update({
      where: { id: agents[1] },
      data: { a2aInboundEnabled: false },
    });
    const draft = await db.agent.create({
      data: {
        workspaceId: ws,
        slug: `draft-${randomUUID()}`,
        name: "Unpublished child",
        runtimeKind: "pi-sdk",
      },
    });
    await db.sandbox.update({
      where: { id: sandboxes[2] },
      data: { network: "none" },
    });
    try {
      const options = (
        await (async () =>
          listPlatformSubagents(
            await testWorkspaceScope(ws, user, "read"),
            agents[0],
          ))()
      ).agents as Option[];
      expect(options).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: agents[2],
            checked: true,
            disabled: false,
            reason: "SUBAGENT_SANDBOX_REQUIRED",
          }),
          expect.objectContaining({
            id: draft.id,
            checked: false,
            disabled: true,
            reason: "SUBAGENT_REVISION_UNAVAILABLE",
          }),
        ]),
      );
      // A disabled inbound switch is not a delegation readiness problem.
      expect(options.find((option) => option.id === agents[1])).toEqual(
        expect.not.objectContaining({ reason: expect.anything() }),
      );
      await expect(save(false, [agents[1], draft.id])).rejects.toMatchObject({
        code: "SUBAGENT_REVISION_UNAVAILABLE",
      });
      await save(false, [agents[1], agents[2]]);
      expect(
        await db.agentSubAgent.count({ where: { parentId: agents[0] } }),
      ).toBe(2);
      expect(
        (await db.agent.findUniqueOrThrow({ where: { id: agents[1] } }))
          .a2aInboundEnabled,
      ).toBe(false);
    } finally {
      await db.sandbox.update({
        where: { id: sandboxes[2] },
        data: { network: "isolated" },
      });
    }
  });

  it("rejects invalid, self, cyclic, cross-workspace and unauthorized selections", async () => {
    expect(
      SubagentSettingsSchema.safeParse({
        native: "yes",
        agentIds: [],
        nativePolicy,
      }).success,
    ).toBe(false);
    for (const policy of [
      { maxConcurrency: 0, maxDepth: 3 },
      { maxConcurrency: 9, maxDepth: 3 },
      { maxConcurrency: 4, maxDepth: 0 },
      { maxConcurrency: 4, maxDepth: 5 },
    ])
      expect(
        SubagentSettingsSchema.safeParse({
          native: true,
          agentIds: [],
          nativePolicy: policy,
        }).success,
      ).toBe(false);
    await expect(save(true)).rejects.toMatchObject({
      code: "SUBAGENT_NATIVE_OMP_REQUIRED",
    });
    await expect(save(false, [agents[0]])).rejects.toMatchObject({
      code: "SUBAGENT_SELF",
    });
    await expect(
      (async () =>
        savePlatformSubagents(
          await testWorkspaceScope(ws, user, "agents"),
          agents[4],
          {
            native: false,
            agentIds: [agents[0]],
            nativePolicy,
          },
        ))(),
    ).rejects.toMatchObject({ code: "SUBAGENT_CYCLE" });
    await expect(
      (async () =>
        savePlatformSubagents(
          await testWorkspaceScope(ws, otherUser, "agents"),
          agents[0],
          {
            native: false,
            agentIds: [],
            nativePolicy,
          },
        ))(),
    ).rejects.toMatchObject({ code: "not_authorized" });
    const foreign = await db.workspace.create({
      data: {
        slug: `foreign-mode-${randomUUID()}`,
        name: "Foreign",
        ownerId: otherUser,
      },
    });
    try {
      const target = await db.agent.create({
        data: {
          workspaceId: foreign.id,
          slug: "foreign",
          name: "Foreign",
          runtimeKind: "omp",
        },
      });
      await expect(save(false, [target.id])).rejects.toMatchObject({
        code: "SUBAGENT_FORBIDDEN",
      });
      await expect(
        (async () =>
          listPlatformSubagents(
            await testWorkspaceScope(ws, user, "read"),
            target.id,
          ))(),
      ).rejects.toMatchObject({ code: "not_found" });
      await expect(
        (async () =>
          listPlatformSubagents(
            await testWorkspaceScope(foreign.id, user, "read"),
            target.id,
          ))(),
      ).rejects.toMatchObject({ code: "not_authorized" });
    } finally {
      await db.workspace.delete({ where: { id: foreign.id } });
    }
  });

  it("keeps remote-only outbound as configured when saving the selection", async () => {
    const remoteOnly = {
      kind: "remote" as const,
      targetId: "remote-only",
      capabilityIds: [],
      maxCalls: 1,
      maxDepth: 1,
      maxConcurrent: 1,
      timeoutSeconds: 60,
      maxInputBytes: 1024,
      dataAllowance: "text_only" as const,
    };
    await db.agent.update({
      where: { id: agents[0] },
      data: {
        a2aOutboundEnabled: false,
        a2aPolicy: { schemaVersion: 1, targets: [remoteOnly] },
      },
    });
    await save(false);
    expect(
      await db.agent.findUniqueOrThrow({ where: { id: agents[0] } }),
    ).toMatchObject({
      a2aOutboundEnabled: false,
      a2aPolicy: { schemaVersion: 1, targets: [remoteOnly] },
    });
    await save(false, [agents[1]]);
    expect(
      (await db.agent.findUniqueOrThrow({ where: { id: agents[0] } }))
        .a2aOutboundEnabled,
    ).toBe(true);
  });
});
