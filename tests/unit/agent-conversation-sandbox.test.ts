import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentSessionWorkspaceRoot } from "@/lib/agents/session-paths";
import { withSandboxExecutionLease } from "@/lib/agents/sandbox-execution-gate";
const mocks = vi.hoisted(() => ({
  agent: vi.fn(),
  conversation: vi.fn(),
  context: vi.fn(),
  agentOwner: vi.fn(),
  revision: vi.fn(),
  snapshot: vi.fn(),
  credentials: vi.fn(),
  conversationFindMany: vi.fn(),
  contextFindMany: vi.fn(),
  stopMcp: vi.fn(),
  createVolume: vi.fn(),
  digest: vi.fn(),
  sandbox: vi.fn(),
  transaction: vi.fn(),
  query: vi.fn(),
  volume: vi.fn(),
  copy: vi.fn(),
  start: vi.fn(),
  owner: vi.fn(),
  deployment: vi.fn(),
  createDeployment: vi.fn(),
  createSandbox: vi.fn(),
  updateDeployment: vi.fn(),
  updateConversation: vi.fn(),
  pause: vi.fn(),
  sandboxFindMany: vi.fn(),
  kill: vi.fn(),
  stopProcess: vi.fn(),
  stopContainer: vi.fn(),
  listAttachedMcpContainers: vi.fn(),
  removeAttachedMcpContainers: vi.fn(),
  removeRuntime: vi.fn(),
  liveStatus: vi.fn(),
  loadSandbox: vi.fn(),
  updateSandbox: vi.fn(),
  updateContexts: vi.fn(),
  updateContext: vi.fn(),
  work: vi.fn(),
  updateWork: vi.fn(),
  hydrate: vi.fn(),
  checkpoint: vi.fn(),
  saveCheckpoint: vi.fn(),
  capture: vi.fn(),
  restore: vi.fn(),
  detach: vi.fn(),
  setting: vi.fn(),
  agentBusy: vi.fn(),
  deleteConversations: vi.fn(),
  deleteContexts: vi.fn(),
  deleteDeployment: vi.fn(),
}));
vi.mock("@/lib/db", () => {
  const db = {
    agent: { findFirst: mocks.agent, findUnique: mocks.agentOwner },
    systemSetting: { findUnique: mocks.setting },
    agentRevision: { findFirst: mocks.revision },
    sandboxSnapshot: { findFirst: mocks.snapshot },
    agentEnvironmentCredential: { findMany: mocks.credentials },
    conversation: {
      findFirst: mocks.conversation,
      findMany: mocks.conversationFindMany,
      update: mocks.updateConversation,
      updateMany: mocks.detach,
      deleteMany: mocks.deleteConversations,
    },
    a2AContext: {
      findFirst: mocks.context,
      findMany: mocks.contextFindMany,
      update: mocks.updateContext,
      updateMany: mocks.updateContexts,
      deleteMany: mocks.deleteContexts,
    },
    workSession: { findFirst: mocks.work, updateMany: mocks.updateWork },
    piSessionPackageSet: { updateMany: vi.fn() },
    piSessionCheckpoint: {
      findUnique: mocks.checkpoint,
      upsert: mocks.saveCheckpoint,
      delete: vi.fn(),
    },
    sandbox: {
      findFirst: mocks.sandbox,
      findMany: mocks.sandboxFindMany,
      create: mocks.createSandbox,
      findFirstOrThrow: mocks.loadSandbox,
      update: mocks.updateSandbox,
      updateMany: vi.fn(),
    },
    deployment: {
      findUniqueOrThrow: mocks.deployment,
      create: mocks.createDeployment,
      update: mocks.updateDeployment,
      delete: mocks.deleteDeployment,
    },
    $queryRaw: mocks.query,
    $transaction: mocks.transaction,
  };
  mocks.transaction.mockImplementation((fn) => fn(db));
  return { db };
});
vi.mock("@/lib/runtime/ownership-state", () => ({
  assertRuntimeOwner: mocks.owner,
  beginRuntimeOperation: () => () => undefined,
  trackRuntimeOperation: (fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/lib/process/supervisor", () => ({
  allowProcessRestart: vi.fn(),
  killProcess: mocks.kill,
  livePort: () => 4321,
  liveStatus: mocks.liveStatus,
  startProcess: mocks.start,
  stopProcess: mocks.stopProcess,
}));
vi.mock("@/lib/process/spawn-spec", () => ({
  resolveSpawnSpec: () => ({ kind: "sandbox" }),
}));
vi.mock("@/lib/process/session-mcp", () => ({ stopSessionMcp: mocks.stopMcp }));
vi.mock("@/lib/attachments/work", () => ({
  materializeConversationAttachments: mocks.hydrate,
}));
vi.mock("@/lib/sandboxes/runtime", () => ({
  assertDockerVolumeExists: mocks.volume,
  initializeDockerSessionWorkspace: mocks.copy,
  createDockerVolume: mocks.createVolume,
  digestDockerVolume: mocks.digest,
  listDockerSandboxSessionMcpContainers: mocks.listAttachedMcpContainers,
  stopDockerSandboxContainer: mocks.stopContainer,
  removeDockerSandboxRuntimeStrict: mocks.removeRuntime,
  removeDockerSandboxSessionMcpContainers: mocks.removeAttachedMcpContainers,
  capturePiSessionState: mocks.capture,
  restorePiSessionState: mocks.restore,
  removeDockerVolumeStrict: vi.fn(),
  sandboxVolumeName: (id: string) => `volume-${id}`,
}));
vi.mock("@/lib/agents/agent-execution-gate", () => {
  class AgentExecutionBusyError extends Error {}
  return {
    AgentExecutionBusyError,
    withAgentExecutionLease: async (
      _scope: unknown,
      fn: () => Promise<unknown>,
    ) => {
      if (mocks.agentBusy()) throw new AgentExecutionBusyError();
      return fn();
    },
    withAgentMaintenanceLease: (_id: string, fn: () => Promise<unknown>) =>
      fn(),
    withAgentSessionMaintenanceLease: (
      _agentId: string,
      _sessionId: string,
      fn: () => Promise<unknown>,
    ) => fn(),
  };
});
import {
  deleteAgentConversationSandboxes,
  ensureAgentConversationSandbox,
  findAgentConversationSandbox,
  stopIdleAgentConversationSandboxes,
} from "@/lib/agents/conversation-sandbox";
import {
  beginAgentConversationSandboxAccess,
  frozenSandboxes,
  sandboxAccesses,
} from "@/lib/sandboxes/activity";
import { enqueueSandboxOperation } from "@/lib/sandboxes/lifecycle";
const input = {
  workspaceId: "workspace",
  agentId: "agent",
  conversationId: "conversation",
};
const revision = {
  id: "revision-1",
  version: 1,
  config: {
    schemaVersion: 1,
    runtimeKind: "pi-sdk",
    systemPrompt: null,
    providerId: null,
    model: null,
    modelProviderIds: [],
    maxSteps: 20,
    disabledBuiltinTools: [],
    sandboxTemplateId: "source",
    environment: {
      kind: "docker",
      image: `native@sha256:${"a".repeat(64)}`,
      network: "isolated",
      piVersion: "1.5.2",
      initialSnapshot: null as null | {
        snapshotId: string;
        volumeName: string;
        checksum: string;
      },
      resourceLimits: { memoryBytes: 536870912, cpus: 1, pidsLimit: 128 },
      credentialReferences: [] as { name: string; credentialId: string }[],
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
  },
};
const sandbox = {
  id: "isolated",
  workspaceId: "workspace",
  kind: "docker",
  deploymentId: "deployment",
  lastActiveAt: new Date(Date.now() - 60 * 60_000),
  config: {
    managedBy: "agent-conversation",
    scope: "session",
    ownerKind: "conversation",
    ownerId: "conversation",
    agentId: "agent",
    sourceSandboxId: "source",
    agentRevisionId: "revision-1",
  },
  deployment: { id: "deployment", status: "stopped" },
};
const idleSandbox = () => ({
  ...sandbox,
  conversations: [{ id: "conversation" }],
  workSessions: [] as { id: string; status: string }[],
  a2aContexts: [] as { tasks: { id: string }[] }[],
  snapshots: [],
  deployment: {
    ...sandbox.deployment,
    status: "running",
    updatedAt: new Date(0),
  },
});
const workspaceRoot = agentSessionWorkspaceRoot(
  { conversationId: input.conversationId },
  false,
);
const expectedMapping = {
  sandboxId: "isolated",
  deploymentId: "deployment",
  workspaceRoot,
  workingDirectory: workspaceRoot,
  conversationId: input.conversationId,
};
describe("durable conversation sandbox bindings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.setting.mockResolvedValue(null);
    mocks.agentBusy.mockReturnValue(false);
    mocks.updateDeployment.mockResolvedValue(undefined);
    sandboxAccesses.clear();
    frozenSandboxes.clear();
    mocks.liveStatus.mockReturnValue(null);
    mocks.checkpoint.mockResolvedValue(null);
    mocks.context.mockResolvedValue(null);
    mocks.work.mockResolvedValue(null);
    mocks.copy.mockResolvedValue(undefined);
    mocks.hydrate.mockResolvedValue(undefined);
    mocks.listAttachedMcpContainers.mockResolvedValue([]);
    mocks.removeAttachedMcpContainers.mockResolvedValue(undefined);
    mocks.stopProcess.mockResolvedValue(undefined);
    mocks.loadSandbox.mockImplementation(
      () => mocks.createSandbox.mock.results.at(-1)?.value ?? mocks.sandbox(),
    );
    revision.config.environment.initialSnapshot = null;
    revision.config.environment.credentialReferences = [];
    mocks.credentials.mockResolvedValue([]);
    mocks.agentOwner.mockImplementation(async ({ where }) =>
      where.id === "agent"
        ? {
            runtimeKind: "pi-sdk",
            retiredAt: null,
            workspace: { status: "active" },
          }
        : null,
    );
    mocks.revision.mockImplementation(async ({ where }) =>
      where.id === revision.id && where.agentId === "agent" ? revision : null,
    );
    mocks.conversationFindMany.mockImplementation(async ({ where }) =>
      where.sandboxId === "isolated" && where.agent.workspaceId === "workspace"
        ? [
            {
              id: "conversation",
              agentId: "agent",
              agentRevisionId: revision.id,
            },
          ]
        : [],
    );
    mocks.contextFindMany.mockImplementation(async ({ where }) =>
      where.sandboxId === "isolated" &&
      where.workspaceId === "workspace" &&
      where.targetKind === "local"
        ? [
            {
              id: "context",
              workspaceId: "workspace",
              agentId: "agent",
              agentRevisionId: revision.id,
            },
          ]
        : [],
    );
    mocks.digest.mockResolvedValue("b".repeat(64));
    mocks.snapshot.mockImplementation(async ({ where }) =>
      where.id === "frozen-snapshot" &&
      where.volumeName === "frozen-native-data" &&
      where.sandboxId === "source" &&
      where.status === "ready" &&
      where.sandbox.workspaceId === "workspace"
        ? { id: "frozen-snapshot" }
        : null,
    );
    mocks.agent.mockResolvedValue({
      sandboxes: [
        {
          sandbox: {
            id: "source",
            workspaceId: "workspace",
            kind: "docker",
            deployment: {},
          },
        },
      ],
    });
    mocks.conversation.mockResolvedValue({
      id: "conversation",
      sandboxId: "isolated",
      agentRevisionId: revision.id,
      legacyRevisionUnresolved: false,
    });
    mocks.sandbox.mockResolvedValue(sandbox);
    mocks.deployment.mockResolvedValue(sandbox.deployment);
    mocks.volume.mockResolvedValue(undefined);
    mocks.copy.mockResolvedValue(undefined);
    mocks.createDeployment.mockResolvedValue({ id: "deployment" });
    mocks.createSandbox.mockImplementation(({ data }) => ({
      ...data,
      deployment: { id: "deployment", status: "copying" },
    }));
  });
  afterEach(() => vi.unstubAllGlobals());
  it("keeps disconnected but live PTY sessions running during idle maintenance", async () => {
    mocks.sandboxFindMany.mockResolvedValue([
      {
        ...sandbox,
        conversations: [{ id: "conversation" }],
        workSessions: [],
        a2aContexts: [],
        deployment: {
          ...sandbox.deployment,
          status: "running",
          updatedAt: new Date(0),
        },
      },
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ active: 1 })),
    );
    await stopIdleAgentConversationSandboxes();
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(mocks.stopContainer).not.toHaveBeenCalled();
  });
  it("persists stop intent before stopping an idle physical container", async () => {
    mocks.sandboxFindMany.mockResolvedValue([
      {
        ...sandbox,
        conversations: [{ id: "conversation" }],
        workSessions: [],
        a2aContexts: [],
        deployment: {
          ...sandbox.deployment,
          status: "running",
          updatedAt: new Date(0),
        },
      },
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ active: 0 })),
    );
    await stopIdleAgentConversationSandboxes();
    expect(mocks.updateDeployment).toHaveBeenCalledWith({
      where: { id: "deployment" },
      data: { status: "stopping" },
    });
    expect(mocks.stopContainer).toHaveBeenCalledWith("isolated");
    expect(mocks.updateDeployment).toHaveBeenCalledWith({
      where: { id: "deployment" },
      data: { status: "stopped" },
    });
    expect(mocks.conversationFindMany).toHaveBeenCalledWith({
      where: { sandboxId: "isolated", agent: { workspaceId: "workspace" } },
    });
    expect(mocks.contextFindMany).toHaveBeenCalledWith({
      where: {
        sandboxId: "isolated",
        workspaceId: "workspace",
        targetKind: "local",
      },
    });
    expect(mocks.stopMcp).toHaveBeenCalledWith({
      workspaceId: "workspace",
      agentId: "agent",
      agentRevisionId: revision.id,
      conversationId: "conversation",
    });
    expect(mocks.stopMcp).toHaveBeenCalledWith({
      workspaceId: "workspace",
      agentId: "agent",
      agentRevisionId: revision.id,
      a2aContextId: "context",
    });
    expect(mocks.listAttachedMcpContainers).toHaveBeenCalledWith("isolated");
  });
  it("stops and removes orphaned session-mcp containers from previous revisions attached to the sandbox volume", async () => {
    const staleProcessId = `session-mcp-${"e".repeat(64)}`;
    mocks.conversationFindMany.mockResolvedValue([
      { id: "conversation", agentId: "agent", agentRevisionId: "revision-2" },
    ]);
    mocks.contextFindMany.mockResolvedValue([
      {
        id: "context",
        workspaceId: "workspace",
        agentId: "agent",
        agentRevisionId: "revision-2",
      },
    ]);
    mocks.listAttachedMcpContainers.mockResolvedValue([
      {
        id: "container-stale",
        name: `toolplane-mcp-${staleProcessId}`,
        processId: staleProcessId,
      },
    ]);
    const { stopAgentSandboxSessionMcp } = await import(
      "@/lib/agents/conversation-sandbox"
    );
    await stopAgentSandboxSessionMcp("isolated", "workspace");
    expect(mocks.stopProcess).toHaveBeenCalledWith(staleProcessId);
    expect(mocks.removeAttachedMcpContainers).toHaveBeenCalledWith("isolated");
    expect(mocks.stopProcess.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.removeAttachedMcpContainers.mock.invocationCallOrder[0],
    );
  });
  it("reads persisted auto-stop policy again on the next cycle without restarting", async () => {
    const candidate = idleSandbox();
    mocks.sandboxFindMany.mockResolvedValue([candidate]);
    mocks.updateDeployment.mockImplementation(async ({ data }) => {
      candidate.deployment.status = data.status;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(async () => Response.json({ active: 0 })),
    );
    mocks.setting.mockResolvedValue({ value: '{"enabled":false}' });
    await stopIdleAgentConversationSandboxes();
    expect(candidate.deployment.status).toBe("running");
    expect(mocks.kill).not.toHaveBeenCalled();
    expect(mocks.stopContainer).not.toHaveBeenCalled();

    mocks.setting.mockResolvedValue({ value: '{"enabled":true}' });
    await stopIdleAgentConversationSandboxes();
    expect(candidate.deployment.status).toBe("stopped");
    expect(mocks.stopContainer).toHaveBeenCalledWith(candidate.id);
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it("finishes a persisted stopping operation even when auto-stop is disabled", async () => {
    const candidate = idleSandbox();
    candidate.deployment.status = "stopping";
    mocks.sandboxFindMany.mockResolvedValue([candidate]);
    mocks.setting.mockResolvedValue({ value: '{"enabled":false}' });
    mocks.updateDeployment.mockImplementation(async ({ data }) => {
      candidate.deployment.status = data.status;
    });
    await stopIdleAgentConversationSandboxes();
    expect(candidate.deployment.status).toBe("stopped");
    expect(mocks.stopContainer).toHaveBeenCalledWith(candidate.id);
  });

  it("finishes a checkpointed reclaim without deleting conversation or context history", async () => {
    const candidate = idleSandbox();
    candidate.deployment.status = "reclaiming";
    mocks.sandboxFindMany.mockResolvedValue([candidate]);
    mocks.sandbox.mockResolvedValue(candidate);
    mocks.setting.mockResolvedValue({ value: '{"enabled":false}' });
    await stopIdleAgentConversationSandboxes();
    expect(mocks.removeRuntime).toHaveBeenCalledWith(
      candidate.id,
      "volume-isolated",
    );
    expect(mocks.deleteConversations).not.toHaveBeenCalled();
    expect(mocks.deleteContexts).not.toHaveBeenCalled();
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.deleteDeployment).toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "preserves native turns, queued/active Work and tasks, and file/terminal access (enabled=%s)",
    async (enabled) => {
      mocks.setting.mockResolvedValue({ value: JSON.stringify({ enabled }) });
      // Even persisted stop recovery must respect active execution/access guards.
      const candidate = idleSandbox();
      candidate.deployment.status = "stopping";
      mocks.sandboxFindMany.mockResolvedValue([candidate]);
      await withSandboxExecutionLease(candidate.id, () =>
        stopIdleAgentConversationSandboxes(),
      );
      mocks.agentBusy.mockReturnValue(true);
      await stopIdleAgentConversationSandboxes();
      mocks.agentBusy.mockReturnValue(false);
      for (const status of ["queued", "running"]) {
        candidate.workSessions = [{ id: "work", status }];
        await stopIdleAgentConversationSandboxes();
      }
      candidate.workSessions = [];
      candidate.a2aContexts = [{ tasks: [{ id: "task" }] }];
      await stopIdleAgentConversationSandboxes();
      candidate.a2aContexts = [];
      const release = beginAgentConversationSandboxAccess(candidate.id);
      try {
        await stopIdleAgentConversationSandboxes();
      } finally {
        release();
      }
      expect(mocks.updateDeployment).not.toHaveBeenCalled();
      expect(mocks.stopContainer).not.toHaveBeenCalled();
      expect(mocks.kill).not.toHaveBeenCalled();
    },
  );

  it("does not stop a recently accessed sandbox or start an unused sandbox", async () => {
    const candidate = idleSandbox();
    mocks.sandboxFindMany.mockResolvedValue([candidate]);
    const release = beginAgentConversationSandboxAccess(candidate.id);
    release();
    await stopIdleAgentConversationSandboxes();
    candidate.deployment.status = "stopped";
    sandboxAccesses.clear();
    await stopIdleAgentConversationSandboxes();
    expect(mocks.stopContainer).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
  });
  it("rejects archived read-only session sandboxes before starting execution", async () => {
    mocks.sandbox.mockResolvedValue({
      ...sandbox,
      config: { ...sandbox.config, readOnly: true },
    });
    await expect(ensureAgentConversationSandbox(input)).rejects.toThrow(
      "Historical Agent sessions are read-only.",
    );
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.copy).not.toHaveBeenCalled();
  });
  it("restarts the saved sandbox without copying native session files again", async () => {
    await expect(ensureAgentConversationSandbox(input)).resolves.toEqual(
      expectedMapping,
    );
    expect(mocks.copy).not.toHaveBeenCalled();
    expect(mocks.volume).toHaveBeenCalledWith("volume-isolated");
    expect(mocks.start).toHaveBeenCalledWith(
      "deployment",
      { kind: "sandbox", env: {} },
      { awaitReady: true, workspaceId: "workspace" },
    );
    expect(mocks.conversation).toHaveBeenCalledWith({
      where: {
        id: "conversation",
        agentId: "agent",
        agent: { workspaceId: "workspace" },
      },
    });
  });
  it("reuses a running sandbox without disrupting an open terminal", async () => {
    mocks.sandbox.mockResolvedValue({
      ...sandbox,
      deployment: { ...sandbox.deployment, status: "running" },
    });
    mocks.liveStatus.mockReturnValue("running");
    const release = beginAgentConversationSandboxAccess("isolated");
    try {
      await expect(ensureAgentConversationSandbox(input)).resolves.toEqual(
        expectedMapping,
      );
      expect(sandboxAccesses.get("isolated")?.active).toBe(1);
      expect(mocks.start).not.toHaveBeenCalled();
      expect(mocks.copy).not.toHaveBeenCalled();
      expect(mocks.volume).toHaveBeenCalledWith("volume-isolated");
      expect(mocks.conversation).toHaveBeenCalledWith({
        where: {
          id: "conversation",
          agentId: "agent",
          agentRevisionId: revision.id,
          legacyRevisionUnresolved: false,
          agent: { workspaceId: "workspace" },
        },
        select: { id: true },
      });
      expect(mocks.kill).not.toHaveBeenCalled();
      expect(mocks.stopContainer).not.toHaveBeenCalled();
    } finally {
      release();
    }
    expect(sandboxAccesses.get("isolated")?.active).toBe(0);
  });
  it.each(["revoked", "renamed"] as const)(
    "denies a running session with an open terminal when its credential is %s",
    async (failure) => {
      revision.config.environment.credentialReferences = [
        { name: "API_TOKEN", credentialId: "credential" },
      ];
      mocks.credentials.mockResolvedValue(
        failure === "revoked"
          ? []
          : [{ id: "credential", name: "OTHER_TOKEN" }],
      );
      mocks.sandbox.mockResolvedValue({
        ...sandbox,
        deployment: { ...sandbox.deployment, status: "running" },
      });
      mocks.liveStatus.mockReturnValue("running");
      const release = beginAgentConversationSandboxAccess("isolated");
      try {
        await expect(ensureAgentConversationSandbox(input)).rejects.toThrow(
          "AGENT_CREDENTIAL_REVOKED",
        );
        expect(mocks.credentials).toHaveBeenCalledWith({
          where: {
            id: { in: ["credential"] },
            workspaceId: "workspace",
            agentId: "agent",
            revokedAt: null,
          },
          select: { id: true, name: true },
        });
        expect(sandboxAccesses.get("isolated")?.active).toBe(1);
        expect(mocks.start).not.toHaveBeenCalled();
        expect(mocks.kill).not.toHaveBeenCalled();
        expect(mocks.stopContainer).not.toHaveBeenCalled();
      } finally {
        release();
      }
    },
  );
  it("does not restart a bridge that stops during live reuse authorization with an open terminal", async () => {
    mocks.sandbox.mockResolvedValue({
      ...sandbox,
      deployment: { ...sandbox.deployment, status: "running" },
    });
    mocks.liveStatus.mockReturnValue("running");
    mocks.volume.mockImplementationOnce(async () => {
      expect(sandboxAccesses.get("isolated")?.active).toBe(2);
      mocks.liveStatus.mockReturnValue(null);
    });
    const release = beginAgentConversationSandboxAccess("isolated");
    try {
      await expect(ensureAgentConversationSandbox(input)).rejects.toThrow(
        "active file or terminal access",
      );
      expect(sandboxAccesses.get("isolated")?.active).toBe(1);
      expect(mocks.start).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });
  it("waits behind a disruptive lifecycle operation instead of reusing the live sandbox", async () => {
    mocks.sandbox.mockResolvedValue({
      ...sandbox,
      deployment: { ...sandbox.deployment, status: "running" },
    });
    mocks.liveStatus.mockReturnValue("running");
    const { promise: held, resolve: finish } = Promise.withResolvers<void>();
    const lifecycle = enqueueSandboxOperation(
      input.workspaceId,
      "isolated",
      () => held,
    );
    await vi.waitFor(() => expect(frozenSandboxes.has("isolated")).toBe(true));
    let settled = false;
    const ensured = ensureAgentConversationSandbox(input).finally(() => {
      settled = true;
    });
    // Let the mocked allocation settle; a reuse would touch the volume next.
    for (let turn = 0; turn < 20; turn++)
      await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(mocks.volume).not.toHaveBeenCalled();
    finish();
    await lifecycle;
    await expect(ensured).resolves.toMatchObject({ sandboxId: "isolated" });
    expect(mocks.start).not.toHaveBeenCalled();
  });
  it("revalidates the saved volume before reusing a running sandbox", async () => {
    mocks.sandbox.mockResolvedValue({
      ...sandbox,
      deployment: { ...sandbox.deployment, status: "running" },
    });
    mocks.liveStatus.mockReturnValue("running");
    mocks.volume.mockRejectedValueOnce(new Error("missing volume"));
    const release = beginAgentConversationSandboxAccess("isolated");
    try {
      await expect(ensureAgentConversationSandbox(input)).rejects.toThrow(
        "missing volume",
      );
      expect(sandboxAccesses.get("isolated")?.active).toBe(1);
      expect(mocks.start).not.toHaveBeenCalled();
      expect(mocks.copy).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });
  it("does not treat persisted running status as a live bridge", async () => {
    mocks.sandbox.mockResolvedValue({
      ...sandbox,
      deployment: { ...sandbox.deployment, status: "running" },
    });
    const release = beginAgentConversationSandboxAccess("isolated");
    try {
      await expect(ensureAgentConversationSandbox(input)).rejects.toThrow(
        "active file or terminal access",
      );
      expect(mocks.start).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });
  it("lazily creates a blank volume from the pinned environment without reading the mutable template", async () => {
    mocks.sandbox.mockImplementation(async ({ where } = {}) =>
      where?.AND ? null : sandbox,
    );
    mocks.conversation.mockResolvedValue({
      id: "conversation",
      sandboxId: null,
      agentRevisionId: revision.id,
      legacyRevisionUnresolved: false,
    });
    const result = await ensureAgentConversationSandbox(input);
    expect(mocks.createVolume).toHaveBeenCalledWith(
      `volume-${result.sandboxId}`,
    );
    expect(result.workspaceRoot).toBe("/workspace");
    expect(mocks.copy).toHaveBeenCalledWith(
      `volume-${result.sandboxId}`,
      "",
      undefined,
    );
    expect(mocks.hydrate).toHaveBeenCalledWith({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      volumeName: `volume-${result.sandboxId}`,
      workspaceRoot: "/workspace",
    });
    expect(mocks.snapshot).not.toHaveBeenCalled();
    expect(mocks.createDeployment).toHaveBeenCalledWith({
      data: expect.objectContaining({
        sourceRef: revision.config.environment.image,
        installCfg: expect.objectContaining({
          image: revision.config.environment.image,
          piVersion: "1.5.2",
        }),
      }),
    });
    expect(mocks.createSandbox).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          config: expect.objectContaining({
            agentRevisionId: revision.id,
            layout: "flat",
          }),
        }),
      }),
    );
  });
  it("refuses unresolved historical sessions without starting their saved runtime", async () => {
    mocks.conversation.mockResolvedValue({
      id: "conversation",
      sandboxId: "isolated",
      agentRevisionId: null,
      legacyRevisionUnresolved: true,
    });
    await expect(ensureAgentConversationSandbox(input)).rejects.toThrow(
      "read-only",
    );
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.createVolume).not.toHaveBeenCalled();
  });
  it("rejects a running sandbox pinned to another revision even with an open terminal", async () => {
    mocks.sandbox.mockResolvedValue({
      ...sandbox,
      deployment: { ...sandbox.deployment, status: "running" },
      config: { ...sandbox.config, agentRevisionId: "other-revision" },
    });
    mocks.liveStatus.mockReturnValue("running");
    const release = beginAgentConversationSandboxAccess("isolated");
    try {
      await expect(ensureAgentConversationSandbox(input)).rejects.toThrow(
        "revision does not match",
      );
      expect(mocks.start).not.toHaveBeenCalled();
      expect(mocks.copy).not.toHaveBeenCalled();
      expect(sandboxAccesses.get("isolated")?.active).toBe(1);
    } finally {
      release();
    }
  });
  it("retains an immutable pin without bypassing live owner retirement", async () => {
    mocks.agentOwner.mockResolvedValue({
      runtimeKind: "pi-sdk",
      retiredAt: new Date(),
      workspace: { status: "active" },
    });
    await expect(ensureAgentConversationSandbox(input)).rejects.toThrow(
      "AGENT_EXECUTION_RETIRED",
    );
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.updateConversation).not.toHaveBeenCalled();
  });
  it.each(["missing", "changed"] as const)(
    "refuses a %s frozen snapshot before starting partial data",
    async (failure) => {
      revision.config.environment.initialSnapshot = {
        snapshotId: "frozen-snapshot",
        volumeName: "frozen-native-data",
        checksum: "b".repeat(64),
      };
      mocks.conversation.mockResolvedValue({
        id: "conversation",
        sandboxId: null,
        agentRevisionId: revision.id,
        legacyRevisionUnresolved: false,
      });
      if (failure === "missing") mocks.snapshot.mockResolvedValue(null);
      else mocks.digest.mockResolvedValue("c".repeat(64));
      await expect(ensureAgentConversationSandbox(input)).rejects.toThrow(
        "snapshot is unavailable or its digest changed",
      );
      expect(mocks.copy).not.toHaveBeenCalled();
      expect(mocks.start).not.toHaveBeenCalled();
      expect(mocks.updateConversation).not.toHaveBeenCalled();
    },
  );
  it("publishes a session mapping only after a verified snapshot copy succeeds", async () => {
    revision.config.environment.initialSnapshot = {
      snapshotId: "frozen-snapshot",
      volumeName: "frozen-native-data",
      checksum: "b".repeat(64),
    };
    mocks.conversation.mockResolvedValue({
      id: "conversation",
      sandboxId: null,
      agentRevisionId: revision.id,
      legacyRevisionUnresolved: false,
    });
    mocks.copy.mockImplementation(async () => {
      expect(mocks.updateConversation).not.toHaveBeenCalled();
      throw new Error("copy interrupted");
    });
    await expect(ensureAgentConversationSandbox(input)).rejects.toThrow(
      "copy interrupted",
    );
    expect(mocks.query).toHaveBeenCalled();
    expect(mocks.copy).toHaveBeenCalledWith(
      "volume-isolated",
      workspaceRoot.slice("/workspace/".length),
      { volumeName: "frozen-native-data", checksum: "b".repeat(64) },
    );
    expect(mocks.updateConversation).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
  });
  it("fails closed rather than recreating a missing saved volume", async () => {
    mocks.volume.mockRejectedValueOnce(new Error("missing volume"));
    await expect(ensureAgentConversationSandbox(input)).rejects.toThrow(
      "missing volume",
    );
    expect(mocks.start).not.toHaveBeenCalled();
    expect(mocks.copy).not.toHaveBeenCalled();
  });
  it("retains failed snapshot mappings without starting partial data", async () => {
    mocks.sandbox.mockResolvedValue({
      ...sandbox,
      deployment: { ...sandbox.deployment, status: "copy_failed" },
    });
    await expect(ensureAgentConversationSandbox(input)).rejects.toThrow(
      "requires recovery",
    );
    expect(mocks.start).not.toHaveBeenCalled();
  });
  it("deletes only the dedicated runtime before deleting its conversation", async () => {
    mocks.sandbox.mockResolvedValue(idleSandbox());
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ active: 0 })),
    );
    const cleanup = vi.fn();
    await deleteAgentConversationSandboxes(input, cleanup);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(mocks.removeRuntime).toHaveBeenCalledWith(
      sandbox.id,
      "volume-isolated",
    );
    expect(mocks.deleteContexts).not.toHaveBeenCalled();
    expect(mocks.updateConversation).not.toHaveBeenCalled();
  });
  it("retains deletion intent and its conversation when scoped cleanup fails", async () => {
    const cleanup = vi.fn();
    const candidate = { ...idleSandbox(), deployment: sandbox.deployment };
    mocks.sandbox.mockResolvedValue(candidate);
    mocks.removeRuntime.mockRejectedValueOnce(new Error("volume busy"));
    await expect(
      deleteAgentConversationSandboxes(input, cleanup),
    ).rejects.toThrow("volume busy");
    expect(cleanup).not.toHaveBeenCalled();
    expect(mocks.updateDeployment).toHaveBeenCalledWith({
      where: { id: sandbox.deploymentId },
      data: { status: "deleting" },
    });
    expect(mocks.deleteDeployment).not.toHaveBeenCalled();
  });
  it("preserves a pinned session when the mutable source template is reassigned", async () => {
    mocks.agent.mockResolvedValue({
      sandboxes: [
        {
          sandbox: {
            id: "different-source",
            workspaceId: "workspace",
            kind: "docker",
            deployment: {},
          },
        },
      ],
    });
    await expect(ensureAgentConversationSandbox(input)).resolves.toEqual(
      expectedMapping,
    );
    expect(mocks.revision).toHaveBeenCalledWith({
      where: { id: revision.id, agentId: "agent" },
    });
    expect(mocks.updateConversation).not.toHaveBeenCalled();
    expect(mocks.copy).not.toHaveBeenCalled();
    await expect(
      findAgentConversationSandbox({ ...input, cleanup: true }),
    ).resolves.toEqual(expectedMapping);
    expect(mocks.owner).toHaveBeenCalled();
  });
  it("rejects mapped sandboxes owned by another Agent even for cleanup", async () => {
    mocks.sandbox.mockResolvedValue({
      ...sandbox,
      config: { ...sandbox.config, agentId: "other-agent" },
    });
    await expect(
      findAgentConversationSandbox({ ...input, cleanup: true }),
    ).rejects.toThrow("binding is invalid");
  });
  it("allocates distinct volumes for concurrent conversations of one Agent", async () => {
    mocks.sandbox.mockResolvedValue(null);
    mocks.loadSandbox.mockImplementation(async ({ where }) => {
      const created = mocks.createSandbox.mock.calls.find(
        ([{ data }]) => data.id === where.id,
      )?.[0].data;
      return {
        ...created,
        deployment: { id: "deployment", status: "copying" },
      };
    });
    mocks.conversation.mockImplementation(async ({ where }) => ({
      id: where.id,
      sandboxId: null,
      agentRevisionId: revision.id,
      legacyRevisionUnresolved: false,
    }));
    const [first, second] = await Promise.all([
      ensureAgentConversationSandbox(input),
      ensureAgentConversationSandbox({ ...input, conversationId: "second" }),
    ]);
    expect(first.sandboxId).not.toBe(second.sandboxId);
    expect(mocks.createVolume.mock.calls.map(([name]) => name)).toEqual(
      expect.arrayContaining([
        `volume-${first.sandboxId}`,
        `volume-${second.sandboxId}`,
      ]),
    );
    expect(mocks.createSandbox).toHaveBeenCalledTimes(2);
    expect(mocks.createDeployment).toHaveBeenCalledTimes(2);
    expect(mocks.copy).toHaveBeenCalledTimes(2);
    expect(mocks.hydrate).toHaveBeenCalledTimes(2);
  });
  it("canonicalizes context-only ingress to the conversation namespace and binds its missing identity", async () => {
    mocks.context.mockResolvedValue({
      id: "context",
      sandboxId: null,
      agentRevisionId: revision.id,
      legacyRevisionUnresolved: false,
      entryBindings: [{ kind: "chat", sourceId: input.conversationId }],
    });
    const result = await ensureAgentConversationSandbox({
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      contextId: "context",
    });
    expect(result).toMatchObject({ ...expectedMapping, contextId: "context" });
    expect(mocks.updateContext).toHaveBeenCalledWith({
      where: { id: "context" },
      data: { sandboxId: sandbox.id },
    });
    expect(mocks.copy).not.toHaveBeenCalled();
  });
  it("migrates only the requesting session from the retained read-only Agent archive", async () => {
    const legacy = {
      ...sandbox,
      id: "legacy",
      deploymentId: "legacy-deployment",
      deployment: { id: "legacy-deployment", status: "stopped" },
      config: {
        ...sandbox.config,
        scope: "agent",
        readOnly: true,
        migrationArchive: true,
      },
    };
    mocks.sandbox.mockImplementation(async ({ where } = {}) =>
      where?.id === "legacy" ? legacy : sandbox,
    );
    mocks.loadSandbox.mockResolvedValue(sandbox);
    mocks.conversation.mockResolvedValue({
      id: input.conversationId,
      sandboxId: "legacy",
      agentRevisionId: revision.id,
      legacyRevisionUnresolved: false,
    });
    mocks.copy.mockImplementation(async () => {
      expect(mocks.updateConversation).not.toHaveBeenCalled();
      expect(mocks.updateSandbox).not.toHaveBeenCalled();
    });
    await expect(ensureAgentConversationSandbox(input)).resolves.toEqual(
      expectedMapping,
    );
    expect(mocks.copy).toHaveBeenCalledWith(
      "volume-isolated",
      workspaceRoot.slice("/workspace/".length),
      {
        volumeName: "volume-legacy",
        directory: workspaceRoot.slice("/workspace/".length),
      },
    );
    expect(mocks.updateWork).toHaveBeenCalledWith({
      where: {
        conversationId: input.conversationId,
        workspaceId: input.workspaceId,
        agentId: input.agentId,
      },
      data: { sandboxId: "isolated" },
    });
    expect(mocks.updateSandbox).not.toHaveBeenCalled();
    expect(mocks.removeRuntime).not.toHaveBeenCalled();
    expect(mocks.hydrate).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: input.conversationId }),
    );
  });
  it("leaves legacy history and mappings untouched when migration fails", async () => {
    const legacy = {
      ...sandbox,
      id: "legacy",
      config: { ...sandbox.config, scope: "conversation" },
    };
    mocks.sandbox.mockImplementation(async ({ where } = {}) =>
      where?.id === "legacy" ? legacy : sandbox,
    );
    mocks.loadSandbox.mockResolvedValue(sandbox);
    mocks.conversation.mockResolvedValue({
      id: input.conversationId,
      sandboxId: "legacy",
      agentRevisionId: revision.id,
      legacyRevisionUnresolved: false,
    });
    mocks.copy.mockRejectedValue(new Error("migration interrupted"));
    await expect(ensureAgentConversationSandbox(input)).rejects.toThrow(
      "migration interrupted",
    );
    expect(mocks.updateConversation).not.toHaveBeenCalled();
    expect(mocks.updateSandbox).not.toHaveBeenCalled();
    expect(mocks.removeRuntime).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
  });
  it("checkpoints before reclaim and restores the checkpoint on next provisioning", async () => {
    const candidate = {
      ...idleSandbox(),
      deployment: sandbox.deployment,
      lastActiveAt: new Date(0),
    };
    mocks.sandboxFindMany.mockResolvedValue([candidate]);
    mocks.sandbox.mockResolvedValue(candidate);
    const archive = Buffer.from("native-session-state");
    mocks.capture.mockResolvedValue(archive);
    await stopIdleAgentConversationSandboxes();
    expect(mocks.saveCheckpoint.mock.calls[0][0].create).toEqual({
      conversationId: input.conversationId,
      archive,
      flatWorkspace: false,
    });
    expect(mocks.saveCheckpoint.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.removeRuntime.mock.invocationCallOrder[0],
    );
    expect(mocks.deleteConversations).not.toHaveBeenCalled();
    expect(mocks.deleteContexts).not.toHaveBeenCalled();
    mocks.checkpoint.mockResolvedValue({
      id: "checkpoint",
      archive,
      flatWorkspace: false,
    });
    mocks.conversation.mockResolvedValue({
      id: input.conversationId,
      sandboxId: null,
      agentRevisionId: revision.id,
    });
    mocks.sandbox.mockResolvedValue(null);
    const fresh = await ensureAgentConversationSandbox(input);
    expect(fresh.sandboxId).not.toBe(candidate.id);
    expect(mocks.restore).toHaveBeenCalledWith(
      `volume-${fresh.sandboxId}`,
      expect.stringContaining(workspaceRoot),
      archive,
    );
    expect(mocks.restore.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.start.mock.invocationCallOrder[0],
    );
  });
  it.each([true, false])(
    "retains read-only migration archives during idle maintenance (enabled=%s)",
    async (enabled) => {
      mocks.setting.mockResolvedValue({ value: JSON.stringify({ enabled }) });
      mocks.sandboxFindMany.mockResolvedValue([
        {
          ...sandbox,
          config: { ...sandbox.config, migrationArchive: true, readOnly: true },
          deployment: { ...sandbox.deployment, status: "deleting" },
          conversations: [],
          a2aContexts: [],
          workSessions: [],
        },
      ]);
      await stopIdleAgentConversationSandboxes();
      expect(mocks.removeRuntime).not.toHaveBeenCalled();
      expect(mocks.kill).not.toHaveBeenCalled();
    },
  );
  it("prevents new file/terminal access while lifecycle holds the sandbox", () => {
    frozenSandboxes.add("isolated");
    expect(() => beginAgentConversationSandboxAccess("isolated")).toThrow(
      "lifecycle operation",
    );
    frozenSandboxes.delete("isolated");
    const release = beginAgentConversationSandboxAccess("isolated");
    expect(sandboxAccesses.get("isolated")?.active).toBe(1);
    release();
    release();
    expect(sandboxAccesses.get("isolated")?.active).toBe(0);
  });
});
