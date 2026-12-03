// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  agentFindFirst: vi.fn(),
  sandboxFindFirst: vi.fn(),
  externalUpsert: vi.fn(),
  externalDeleteMany: vi.fn(),
  effectiveStatus: vi.fn(),
  runVmLifecycle: vi.fn(),
  enqueueSandboxOperation: vi.fn(),
  createVmSandbox: vi.fn(),
  resolveWorkspaceScope: vi.fn(),
  isManageableAgent: vi.fn(),
  runtimeCanOperate: vi.fn(),
  vmHostConfigured: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    agent: { findFirst: mocks.agentFindFirst },
    sandbox: { findFirst: mocks.sandboxFindFirst },
    agentExternalSandbox: {
      upsert: mocks.externalUpsert,
      deleteMany: mocks.externalDeleteMany,
    },
  },
}));

vi.mock("@/lib/process/supervisor", () => ({
  effectiveStatus: mocks.effectiveStatus,
}));

vi.mock("@/lib/sandboxes/vm/lifecycle", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/sandboxes/vm/lifecycle")>();
  return {
    ...actual,
    runVmLifecycle: mocks.runVmLifecycle,
  };
});

vi.mock("@/lib/sandboxes/lifecycle", () => ({
  enqueueSandboxOperation: mocks.enqueueSandboxOperation,
}));

vi.mock("@/lib/sandboxes/vm/libvirt", () => ({
  vmHostConfigured: mocks.vmHostConfigured,
}));

vi.mock("@/lib/sandboxes/vm/management", () => ({
  createVmSandbox: mocks.createVmSandbox,
  VmCreationError: class VmCreationError extends Error {},
}));

vi.mock("@/lib/admin/settings", () => ({
  getAgentComputerDefaults: vi.fn(),
}));

vi.mock("@/lib/runtime/ownership-state", () => ({
  runtimeCanOperate: mocks.runtimeCanOperate,
  RuntimeUnavailableError: class RuntimeUnavailableError extends Error {},
}));

vi.mock("@/lib/workspace/scope", () => ({
  resolveWorkspaceScope: mocks.resolveWorkspaceScope,
  workspaceScopeWhere: (scope: { id: string }) => ({ id: scope.id }),
}));

vi.mock("@/lib/agents/action-access", () => ({
  isManageableAgent: mocks.isManageableAgent,
}));

vi.mock("@/lib/agents/agent-execution-gate", () => ({
  withAgentDraftLease: async (_agentId: string, fn: () => Promise<unknown>) =>
    fn(),
}));

import {
  agentComputerView,
  getAgentComputerState,
  setAgentComputerEnabled,
  wakeAgentComputer,
} from "@/lib/agents/computer";
import { beginVmPowerTransition } from "@/lib/sandboxes/vm/lifecycle";
import type { WorkspaceScope } from "@/lib/workspace/scope";

const scope = {
  id: "ws-1",
  slug: "ws",
  actorUserId: "user-1",
  role: "owner",
} as unknown as WorkspaceScope;

function makeComputerAgent({
  enabled,
  deploymentStatus,
}: {
  enabled: boolean;
  deploymentStatus: string;
}) {
  return {
    name: "Agent One",
    computerSandboxId: "vm-1",
    computerSandbox: {
      id: "vm-1",
      name: "Agent Computer",
      workspaceId: "ws-1",
      config: {
        vm: {
          cpus: 2,
          memoryMiB: 4096,
          diskGiB: 20,
          image: "ubuntu-24.04-desktop-20261017",
        },
      },
      deploymentId: "dep-1",
      deployment: { status: deploymentStatus },
      _count: { setupEntries: 0 },
      setupRuns: [],
    },
    externalSandboxes: enabled ? [{ sandboxId: "vm-1" }] : [],
  };
}

describe("agent computer power and sleep state", () => {
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.effectiveStatus.mockImplementation(
      (_depId: string, dbStatus: string) => dbStatus,
    );
    mocks.resolveWorkspaceScope.mockResolvedValue({
      id: "ws-1",
      role: "owner",
    });
    mocks.isManageableAgent.mockResolvedValue(true);
    mocks.runtimeCanOperate.mockReturnValue(true);
    mocks.vmHostConfigured.mockReturnValue(true);
    mocks.externalUpsert.mockResolvedValue({});
    mocks.externalDeleteMany.mockResolvedValue({ count: 1 });
    mocks.enqueueSandboxOperation.mockResolvedValue(undefined);
    mocks.runVmLifecycle.mockResolvedValue(undefined);
  });

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
  });

  it("reports sleeping when enabled and stopped, and stopped when disabled", async () => {
    mocks.agentFindFirst.mockResolvedValue(
      makeComputerAgent({ enabled: true, deploymentStatus: "stopped" }),
    );
    const sleepingView = await agentComputerView("ws-1", "agent-1");
    expect(sleepingView?.enabled).toBe(true);
    expect(sleepingView?.status).toBe("sleeping");

    mocks.agentFindFirst.mockResolvedValue(
      makeComputerAgent({ enabled: false, deploymentStatus: "stopped" }),
    );
    const stoppedView = await agentComputerView("ws-1", "agent-1");
    expect(stoppedView?.enabled).toBe(false);
    expect(stoppedView?.status).toBe("stopped");
  });

  it("surfaces active starting and stopping transitions before deployment settles", async () => {
    mocks.agentFindFirst.mockResolvedValue(
      makeComputerAgent({ enabled: true, deploymentStatus: "stopped" }),
    );
    const releaseStart = beginVmPowerTransition("vm-1", "starting");
    cleanups.push(releaseStart);
    expect((await agentComputerView("ws-1", "agent-1"))?.status).toBe(
      "starting",
    );
    releaseStart();
    expect((await agentComputerView("ws-1", "agent-1"))?.status).toBe(
      "sleeping",
    );

    mocks.agentFindFirst.mockResolvedValue(
      makeComputerAgent({ enabled: false, deploymentStatus: "running" }),
    );
    const releaseStop = beginVmPowerTransition("vm-1", "stopping");
    cleanups.push(releaseStop);
    expect((await agentComputerView("ws-1", "agent-1"))?.status).toBe(
      "stopping",
    );
    releaseStop();
    expect((await agentComputerView("ws-1", "agent-1"))?.status).toBe(
      "running",
    );
  });

  it("returns starting immediately on enable and runs VM start lifecycle", async () => {
    const queuedOps: Array<() => Promise<unknown>> = [];
    mocks.enqueueSandboxOperation.mockImplementation(
      (_ws: string, _sb: string, op: () => Promise<unknown>) => {
        const done = Promise.resolve().then(op);
        queuedOps.push(() => done);
        return done;
      },
    );
    mocks.agentFindFirst
      .mockResolvedValueOnce({ name: "Agent One", computerSandboxId: "vm-1" })
      .mockResolvedValueOnce(
        makeComputerAgent({ enabled: true, deploymentStatus: "stopped" }),
      );
    mocks.sandboxFindFirst.mockResolvedValue({
      id: "vm-1",
      workspaceId: "ws-1",
      kind: "vm",
      deploymentId: "dep-1",
      deployment: { status: "stopped" },
    });

    const state = await setAgentComputerEnabled(scope, "agent-1", true);
    expect(state.computer?.enabled).toBe(true);
    expect(state.computer?.status).toBe("starting");

    await Promise.all(queuedOps.map((run) => run()));
    expect(mocks.runVmLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({ id: "vm-1" }),
      "start",
    );
  });

  it("returns stopping immediately on disable and stops running or starting VMs", async () => {
    const queuedOps: Array<() => Promise<unknown>> = [];
    mocks.enqueueSandboxOperation.mockImplementation(
      (_ws: string, _sb: string, op: () => Promise<unknown>) => {
        const done = Promise.resolve().then(op);
        queuedOps.push(() => done);
        return done;
      },
    );
    mocks.agentFindFirst
      .mockResolvedValueOnce({ name: "Agent One", computerSandboxId: "vm-1" })
      .mockResolvedValueOnce(
        makeComputerAgent({ enabled: false, deploymentStatus: "running" }),
      );
    mocks.sandboxFindFirst.mockResolvedValue({
      id: "vm-1",
      workspaceId: "ws-1",
      kind: "vm",
      deploymentId: "dep-1",
      deployment: { status: "starting" },
    });

    const state = await setAgentComputerEnabled(scope, "agent-1", false);
    expect(state.computer?.enabled).toBe(false);
    expect(state.computer?.status).toBe("stopping");

    await Promise.all(queuedOps.map((run) => run()));
    expect(mocks.runVmLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({ id: "vm-1" }),
      "stop",
    );
  });

  it("exposes canWake=true to ordinary members only for an already-enabled computer", async () => {
    const memberScope = {
      id: "ws-1",
      slug: "ws",
      actorUserId: "member-1",
      role: "member",
    } as unknown as WorkspaceScope;
    mocks.resolveWorkspaceScope.mockResolvedValue(null);
    mocks.agentFindFirst.mockResolvedValue(
      makeComputerAgent({ enabled: true, deploymentStatus: "stopped" }),
    );

    const enabledState = await getAgentComputerState(memberScope, "agent-1");
    expect(enabledState.canManage).toBe(false);
    expect(enabledState.canCreate).toBe(false);
    expect(enabledState.canViewScreen).toBe(false);
    expect(enabledState.canWake).toBe(true);
    expect(enabledState.computer?.status).toBe("sleeping");

    mocks.agentFindFirst.mockResolvedValue(
      makeComputerAgent({ enabled: false, deploymentStatus: "stopped" }),
    );
    const disabledState = await getAgentComputerState(memberScope, "agent-1");
    expect(disabledState.canWake).toBe(false);
  });

  it("allows ordinary members to wake an already-enabled sleeping computer without touching attachments", async () => {
    const memberScope = {
      id: "ws-1",
      slug: "ws",
      actorUserId: "member-1",
      role: "member",
    } as unknown as WorkspaceScope;
    const queuedOps: Array<() => Promise<unknown>> = [];
    mocks.resolveWorkspaceScope.mockResolvedValue(null);
    mocks.enqueueSandboxOperation.mockImplementation(
      (_ws: string, _sb: string, op: () => Promise<unknown>) => {
        const done = Promise.resolve().then(op);
        queuedOps.push(() => done);
        return done;
      },
    );
    mocks.agentFindFirst
      .mockResolvedValueOnce({
        computerSandboxId: "vm-1",
        externalSandboxes: [{ sandboxId: "vm-1" }],
      })
      .mockResolvedValueOnce(
        makeComputerAgent({ enabled: true, deploymentStatus: "stopped" }),
      );
    mocks.sandboxFindFirst.mockResolvedValue({
      id: "vm-1",
      workspaceId: "ws-1",
      kind: "vm",
      deploymentId: "dep-1",
      deployment: { status: "stopped" },
    });

    const state = await wakeAgentComputer(memberScope, "agent-1");
    expect(state.computer?.status).toBe("starting");
    expect(mocks.externalUpsert).not.toHaveBeenCalled();
    expect(mocks.createVmSandbox).not.toHaveBeenCalled();

    await Promise.all(queuedOps.map((run) => run()));
    expect(mocks.runVmLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({ id: "vm-1" }),
      "start",
    );
  });

  it("rejects member wake when the computer is disabled or missing and rejects member toggle", async () => {
    const memberScope = {
      id: "ws-1",
      slug: "ws",
      actorUserId: "member-1",
      role: "member",
    } as unknown as WorkspaceScope;
    mocks.resolveWorkspaceScope.mockResolvedValue(null);

    mocks.agentFindFirst.mockResolvedValueOnce({
      computerSandboxId: "vm-1",
      externalSandboxes: [],
    });
    await expect(
      wakeAgentComputer(memberScope, "agent-1"),
    ).rejects.toMatchObject({
      code: "AGENT_COMPUTER_FORBIDDEN",
    });

    mocks.agentFindFirst.mockResolvedValueOnce({
      computerSandboxId: null,
      externalSandboxes: [],
    });
    await expect(
      wakeAgentComputer(memberScope, "agent-1"),
    ).rejects.toMatchObject({
      code: "AGENT_COMPUTER_FORBIDDEN",
    });

    await expect(
      setAgentComputerEnabled(memberScope, "agent-1", true),
    ).rejects.toMatchObject({
      code: "AGENT_COMPUTER_FORBIDDEN",
    });
    expect(mocks.runVmLifecycle).not.toHaveBeenCalled();
  });
});
