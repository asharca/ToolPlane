import { assertDefined } from "../assert-defined";
// @vitest-environment node
import type { ChildProcess } from "node:child_process";
import type * as ChildProcessModule from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type * as SupervisorModule from "@/lib/process/supervisor";
import type { DeploymentRuntimeLogChunk } from "@/lib/process/supervisor";
import type * as SandboxRuntimeModule from "@/lib/sandboxes/runtime";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  updateDeployment: vi.fn(),
  findWorkspace: vi.fn(),
  findSandbox: vi.fn(),
  dockerRuntimeRegistered: vi.fn(),
  ensureConnectorBroker: vi.fn(),
  materializeDeploymentConfigVolume: vi.fn(),
  removeDeploymentContainer: vi.fn(),
  removeStaleSessionMcpCaptures: vi.fn(),
  resolveMcpStartupTimeoutSettings: vi.fn(),
  resolvePrivateHostsSettings: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcessModule>();
  return { ...actual, spawn: mocks.spawn };
});

vi.mock("@/lib/db", () => ({
  db: {
    deployment: { update: mocks.updateDeployment },
    workspace: { findFirst: mocks.findWorkspace },
    sandbox: { findFirst: mocks.findSandbox },
  },
}));
vi.mock("@/lib/observability/events", () => ({
  recordEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/runtime/instance", () => ({
  runtimeInstanceId: async () => "fixture-instance",
}));
vi.mock("@/lib/sandboxes/connector-broker", () => ({
  ensureConnectorBroker: mocks.ensureConnectorBroker,
}));
vi.mock("@/lib/sandboxes/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof SandboxRuntimeModule>()),
  dockerRuntimeRegistered: mocks.dockerRuntimeRegistered,
}));
vi.mock("@/lib/admin/settings", () => ({
  resolveMcpStartupTimeoutSettings: mocks.resolveMcpStartupTimeoutSettings,
  resolvePrivateHostsSettings: mocks.resolvePrivateHostsSettings,
  getSandboxResourceSettings: async () => ({ cpus: 8, memoryGiB: 16 }),
  sandboxResourceLimits: () => ({
    cpus: 8,
    memoryBytes: 16 * 1024 ** 3,
    pidsLimit: 4096,
  }),
}));

// Bridge launch tests exercise supervisor lifecycle behavior, not Docker volume
// projection. Keep the materializer behind its own unit tests so these fake
// child processes are never mistaken for Docker helper processes.
vi.mock("@/lib/process/deployment-config-volume", () => ({
  DEPLOYMENT_CONFIG_MOUNT_PATH: "/toolplane/config",
  configVolumeName: (deploymentId: string) =>
    `toolplane_mcp_config_${deploymentId}`,
  materializeDeploymentConfigVolume: mocks.materializeDeploymentConfigVolume,
}));
vi.mock("@/lib/process/deployment-runtime-container", () => ({
  deploymentContainerName: (deploymentId: string) =>
    `toolplane-mcp-${deploymentId}`,
  removeDeploymentContainer: mocks.removeDeploymentContainer,
}));
vi.mock("@/lib/process/mcp-runtime-image", () => ({
  removeStaleSessionMcpCaptures: mocks.removeStaleSessionMcpCaptures,
}));
vi.mock("@/lib/agents/pi-runtime", () => ({
  preparePiRuntimeVolume: async () => `toolplane-pi-sdk-${"0".repeat(32)}`,
}));

type Supervisor = typeof SupervisorModule;
type FakeChild = ChildProcess & {
  stdout: EventEmitter;
  stderr: EventEmitter;
};

const registryDir = path.join(
  os.tmpdir(),
  `toolplane-supervisor-readiness-${process.pid}-${Date.now()}`,
);
const originalRegistryDir = process.env.TOOLPLANE_SUPERVISOR_DIR;
let supervisor: Supervisor;
let nextPid = 99_000_000;

function createChild(
  exitOnSignals: Array<NodeJS.Signals | number> = ["SIGTERM", "SIGKILL"],
): FakeChild {
  let exited = false;
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: null,
    stdio: [],
    pid: nextPid++,
    connected: false,
    exitCode: null,
    signalCode: null,
    spawnargs: [],
    spawnfile: process.execPath,
    killed: false,
    send: vi.fn(() => false),
    disconnect: vi.fn(),
    unref: vi.fn(),
    ref: vi.fn(),
  }) as unknown as FakeChild;
  child.kill = vi.fn((signal: NodeJS.Signals | number = "SIGTERM") => {
    if (exitOnSignals.includes(signal)) {
      queueMicrotask(() => {
        if (exited) return;
        exited = true;
        Object.assign(child, {
          exitCode: typeof signal === "number" ? signal : null,
          signalCode: typeof signal === "string" ? signal : null,
          killed: true,
        });
        child.emit("exit", child.exitCode, child.signalCode);
      });
    }
    return true;
  });
  return child;
}

function readAllRuntimeLogs(deploymentId: string, limit = 64 * 1024) {
  let cursor = 0;
  let text = "";
  const chunks: DeploymentRuntimeLogChunk[] = [];
  while (true) {
    const chunk = supervisor.getDeploymentRuntimeLogChunk(deploymentId, {
      cursor,
      limit,
    });
    chunks.push(chunk);
    expect(chunk.text).not.toContain("\uFFFD");
    if (!chunk.text) break;
    expect(chunk.nextCursor).toBeGreaterThan(cursor);
    expect(chunk.nextCursor - chunk.cursor).toBe(Buffer.byteLength(chunk.text));
    text += chunk.text;
    cursor = chunk.nextCursor;
  }
  return { text, chunks, cursor };
}

function resetSupervisorGlobals() {
  const globals = globalThis as typeof globalThis & {
    __mcpSupervisor?: unknown;
    __mcpSupervisorPersistQueues?: unknown;
    __mcpSupervisorLifecycleQueues?: unknown;
    __mcpSupervisorTombstones?: unknown;
    __mcpSupervisorWorkspaceTombstones?: unknown;
    __mcpSupervisorRuntime?: unknown;
  };
  delete globals.__mcpSupervisor;
  delete globals.__mcpSupervisorPersistQueues;
  delete globals.__mcpSupervisorLifecycleQueues;
  delete globals.__mcpSupervisorTombstones;
  delete globals.__mcpSupervisorWorkspaceTombstones;
  delete globals.__mcpSupervisorRuntime;
}

beforeAll(async () => {
  process.env.TOOLPLANE_SUPERVISOR_DIR = registryDir;
  // Import after selecting the isolated registry: the module captures its path at load time.
  supervisor = await import("@/lib/process/supervisor");
});

beforeEach(() => {
  vi.useFakeTimers();
  mocks.spawn.mockReset();
  mocks.updateDeployment.mockReset().mockResolvedValue({});
  mocks.findWorkspace.mockReset().mockResolvedValue({ id: "workspace-active" });
  mocks.findSandbox.mockReset();
  mocks.dockerRuntimeRegistered.mockReset();
  mocks.ensureConnectorBroker.mockReset().mockResolvedValue({
    port: 9322,
    internalUrl: "http://127.0.0.1:9322",
    internalToken: "internal-test-token",
  });
  mocks.materializeDeploymentConfigVolume.mockReset().mockResolvedValue({
    hasFiles: false,
    redactionValues: [],
  });
  mocks.removeDeploymentContainer.mockReset().mockResolvedValue(undefined);
  mocks.removeStaleSessionMcpCaptures.mockReset().mockResolvedValue(undefined);
  mocks.resolveMcpStartupTimeoutSettings.mockReset().mockResolvedValue({
    idleTimeoutMs: 300_000,
    maxTimeoutMs: 900_000,
    source: "database",
  });
  mocks.resolvePrivateHostsSettings.mockReset().mockResolvedValue({
    value: "*.rhzy.ai,10.0.10.42",
    source: "database",
  });
  nextPid = 99_000_000;
  vi.spyOn(process, "kill").mockReturnValue(true);
  resetSupervisorGlobals();
  rmSync(registryDir, { recursive: true, force: true });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(() => {
  resetSupervisorGlobals();
  rmSync(registryDir, { recursive: true, force: true });
  if (originalRegistryDir === undefined) {
    delete process.env.TOOLPLANE_SUPERVISOR_DIR;
  } else {
    process.env.TOOLPLANE_SUPERVISOR_DIR = originalRegistryDir;
  }
});

describe("supervisor readiness races", () => {
  it("compares every launch credential with a process-private canonical identity", () => {
    const spec = {
      kind: "bridge" as const,
      name: "Scoped",
      command: "docker",
      args: ["run", "image"],
      env: { OPTIONAL_TOKEN: "old", TOKEN: "secret" },
    };
    const identity = supervisor.mcpRuntimeCredentialIdentity(spec);
    expect(
      supervisor.mcpRuntimeCredentialIdentity({
        ...spec,
        env: { TOKEN: "secret", OPTIONAL_TOKEN: "old" },
      }),
    ).toBe(identity);
    expect(
      supervisor.mcpRuntimeCredentialIdentity({
        ...spec,
        env: { OPTIONAL_TOKEN: "new", TOKEN: "secret" },
      }),
    ).not.toBe(identity);
    expect(
      supervisor.mcpRuntimeCredentialIdentity({
        ...spec,
        env: { TOKEN: "secret" },
      }),
    ).not.toBe(identity);
    expect(
      supervisor.mcpRuntimeCredentialIdentity({
        ...spec,
        containerEnv: { TOKEN: "rotated" },
      }),
    ).not.toBe(identity);
    expect(identity).not.toContain("secret");
  });

  it("retains the credential identity actually launched across idempotent starts", async () => {
    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    const spec = {
      kind: "bridge" as const,
      name: "Scoped",
      command: "docker",
      args: ["run", "image"],
      env: { OPTIONAL_TOKEN: "old" },
      image: "image",
    };
    await supervisor.startProcess("credential-launch", spec, {
      awaitReady: false,
    });
    child.stdout.emit("data", Buffer.from("LISTENING 4321\n"));
    const original = supervisor.liveMcpRuntimeSnapshot("credential-launch");
    expect(original?.credentialIdentity).toBe(
      supervisor.mcpRuntimeCredentialIdentity(spec),
    );
    const rotated = { ...spec, env: { OPTIONAL_TOKEN: "new" } };
    await supervisor.startProcess("credential-launch", rotated, {
      awaitReady: false,
    });
    expect(
      supervisor.liveMcpRuntimeSnapshot("credential-launch")
        ?.credentialIdentity,
    ).toBe(original?.credentialIdentity);
    expect(original?.credentialIdentity).not.toBe(
      supervisor.mcpRuntimeCredentialIdentity(rotated),
    );
  });

  it("does not require Docker cleanup for a builtin launch", async () => {
    const child = createChild();
    mocks.spawn.mockReturnValue(child);

    await supervisor.startProcess(
      "builtin-no-docker",
      { kind: "builtin", name: "Builtin no Docker" },
      { awaitReady: false },
    );

    expect(mocks.removeDeploymentContainer).not.toHaveBeenCalled();
    expect(mocks.resolveMcpStartupTimeoutSettings).not.toHaveBeenCalled();
  });

  it("runs the ready callback only after the deployment is listening", async () => {
    const child = createChild();
    const onReady = vi.fn();
    mocks.spawn.mockReturnValue(child);

    await supervisor.startProcess(
      "ready-callback",
      { kind: "builtin", name: "Ready callback" },
      { awaitReady: false, onReady },
    );
    expect(onReady).not.toHaveBeenCalled();

    child.stdout.emit("data", Buffer.from("LISTENING 4566\n"));
    await Promise.resolve();
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it("ignores a buffered LISTENING line after stop begins", async () => {
    const child = createChild();
    mocks.spawn.mockReturnValue(child);

    await supervisor.startProcess(
      "late-ready",
      { kind: "builtin", name: "Late ready" },
      { awaitReady: false },
    );
    await supervisor.stopProcess("late-ready");

    child.stdout.emit("data", Buffer.from("LISTENING 4567\n"));
    await Promise.resolve();

    const statuses = mocks.updateDeployment.mock.calls.map(
      ([input]) => input.data.status as string,
    );
    expect(statuses).toEqual(["provisioning", "stopped"]);
    expect(supervisor.liveStatus("late-ready")).toBeNull();
  });

  it("persists stopped after an earlier running write finishes late", async () => {
    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    let storedStatus = "";
    let releaseRunning: (() => void) | undefined;
    let markRunningStarted: (() => void) | undefined;
    const runningStarted = new Promise<void>((resolve) => {
      markRunningStarted = resolve;
    });

    mocks.updateDeployment.mockImplementation(async (input) => {
      const status = input.data.status as string;
      if (status === "running") {
        markRunningStarted?.();
        await new Promise<void>((resolve) => {
          releaseRunning = resolve;
        });
      }
      storedStatus = status;
      return {};
    });

    await supervisor.startProcess(
      "slow-running-write",
      { kind: "builtin", name: "Slow running write" },
      { awaitReady: false },
    );
    child.stdout.emit("data", Buffer.from("LISTENING 4568\n"));
    await runningStarted;

    const stopping = supervisor.stopProcess("slow-running-write");
    await Promise.resolve();
    expect(releaseRunning).toBeTypeOf("function");
    releaseRunning?.();
    await stopping;

    expect(storedStatus).toBe("stopped");
    expect(
      mocks.updateDeployment.mock.calls.map(
        ([input]) => input.data.status as string,
      ),
    ).toEqual(["provisioning", "running", "stopped"]);
  });

  it("signals the child before a slow provisioning write finishes", async () => {
    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    let releaseProvisioning: (() => void) | undefined;
    let markProvisioningStarted: (() => void) | undefined;
    const provisioningStarted = new Promise<void>((resolve) => {
      markProvisioningStarted = resolve;
    });
    mocks.updateDeployment.mockImplementation(async (input) => {
      if (input.data.status === "provisioning") {
        markProvisioningStarted?.();
        await new Promise<void>((resolve) => {
          releaseProvisioning = resolve;
        });
      }
      return {};
    });

    await supervisor.startProcess(
      "slow-provisioning-write",
      { kind: "builtin", name: "Slow provisioning write" },
      { awaitReady: false },
    );
    await provisioningStarted;
    const stopping = supervisor.stopProcess("slow-provisioning-write");
    await Promise.resolve();
    await Promise.resolve();

    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(releaseProvisioning).toBeTypeOf("function");
    releaseProvisioning?.();
    await stopping;
    expect(mocks.updateDeployment.mock.calls.at(-1)?.[0].data.status).toBe(
      "stopped",
    );
  });

  it("kills an adopted registry process before its running write finishes", async () => {
    const deploymentId = "adopted-running";
    const pid = 99_123_456;
    let alive = true;
    vi.mocked(process.kill).mockImplementation(((
      target: number,
      signal?: number | NodeJS.Signals,
    ) => {
      if (target !== pid) return true;
      if (signal === 0) {
        if (alive) return true;
        const error = new Error("missing") as NodeJS.ErrnoException;
        error.code = "ESRCH";
        throw error;
      }
      if (signal === "SIGKILL") alive = false;
      return true;
    }) as typeof process.kill);
    mkdirSync(registryDir, { recursive: true });
    writeFileSync(
      path.join(registryDir, `${deploymentId}.json`),
      JSON.stringify({
        deploymentId,
        name: "Adopted",
        pid,
        port: 4571,
        status: "running",
        updatedAt: new Date().toISOString(),
      }),
    );

    let releaseRunning: (() => void) | undefined;
    let markRunningStarted: (() => void) | undefined;
    const runningStarted = new Promise<void>((resolve) => {
      markRunningStarted = resolve;
    });
    mocks.updateDeployment.mockImplementation(async (input) => {
      if (input.data.status === "running") {
        markRunningStarted?.();
        await new Promise<void>((resolve) => {
          releaseRunning = resolve;
        });
      }
      return {};
    });

    await supervisor.startProcess(
      deploymentId,
      { kind: "builtin", name: "Ignored replacement" },
      { awaitReady: false },
    );
    await runningStarted;
    const killing = supervisor.killProcess(deploymentId);
    await Promise.resolve();
    await Promise.resolve();

    expect(process.kill).toHaveBeenCalledWith(pid, "SIGKILL");
    expect(releaseRunning).toBeTypeOf("function");
    releaseRunning?.();
    await killing;
    expect(mocks.updateDeployment.mock.calls.at(-1)?.[0].data.status).toBe(
      "stopped",
    );
  });

  it("does not duplicate a provisioning process owned by another worker", async () => {
    const deploymentId = "adopted-provisioning";
    mkdirSync(registryDir, { recursive: true });
    writeFileSync(
      path.join(registryDir, `${deploymentId}.json`),
      JSON.stringify({
        deploymentId,
        name: "Already provisioning",
        pid: process.pid,
        port: null,
        status: "provisioning",
        generation: "other-worker-generation",
        phase: "pulling-image",
        updatedAt: new Date().toISOString(),
      }),
    );

    await supervisor.startProcess(
      deploymentId,
      { kind: "builtin", name: "Should not spawn" },
      { awaitReady: false },
    );
    await Promise.resolve();

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.updateDeployment).toHaveBeenCalledWith({
      where: { id: deploymentId },
      data: { status: "provisioning" },
    });
  });

  it("does not delete an unreadable cross-worker registry while it may be atomically replaced", () => {
    const deploymentId = "temporarily-unreadable-registry";
    const file = path.join(registryDir, `${deploymentId}.json`);
    mkdirSync(registryDir, { recursive: true });
    writeFileSync(file, '{"deploymentId":');

    expect(supervisor.effectiveStatus(deploymentId, "running")).toBe("stopped");
    expect(existsSync(file)).toBe(true);
  });

  it("does not duplicate a launch while another worker holds the pre-registry launch lock", async () => {
    const deploymentId = "launch-lock-held";
    mkdirSync(registryDir, { recursive: true });
    writeFileSync(
      path.join(registryDir, `${deploymentId}.launch.lock`),
      JSON.stringify({
        pid: process.pid,
        createdAt: new Date().toISOString(),
        nonce: "other-worker-lock",
      }),
    );

    await supervisor.startProcess(
      deploymentId,
      { kind: "builtin", name: "Locked launch" },
      { awaitReady: false },
    );
    await Promise.resolve();

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.updateDeployment).toHaveBeenCalledWith({
      where: { id: deploymentId },
      data: { status: "provisioning" },
    });
  });

  it("recovers an expired launch lock before spawning a replacement", async () => {
    const deploymentId = "launch-lock-expired";
    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    mkdirSync(registryDir, { recursive: true });
    writeFileSync(
      path.join(registryDir, `${deploymentId}.launch.lock`),
      JSON.stringify({
        pid: process.pid,
        createdAt: "2000-01-01T00:00:00.000Z",
        nonce: "expired-worker-lock",
      }),
    );

    await supervisor.startProcess(
      deploymentId,
      { kind: "builtin", name: "Recovered launch" },
      { awaitReady: false },
    );

    expect(mocks.spawn).toHaveBeenCalledTimes(1);
    expect(
      existsSync(path.join(registryDir, `${deploymentId}.launch.lock`)),
    ).toBe(false);
  });

  it("serializes concurrent restarts without orphaning an intermediate child", async () => {
    const initial = createChild();
    const intermediate = createChild();
    const current = createChild();
    mocks.spawn
      .mockReturnValueOnce(initial)
      .mockReturnValueOnce(intermediate)
      .mockReturnValueOnce(current);

    await supervisor.startProcess(
      "concurrent-restart",
      { kind: "builtin", name: "Initial" },
      { awaitReady: false },
    );
    const firstRestart = supervisor.restartProcess(
      "concurrent-restart",
      { kind: "builtin", name: "Intermediate" },
      { awaitReady: false },
    );
    const secondRestart = supervisor.restartProcess(
      "concurrent-restart",
      { kind: "builtin", name: "Current" },
      { awaitReady: false },
    );

    await Promise.all([firstRestart, secondRestart]);

    expect(mocks.spawn).toHaveBeenCalledTimes(3);
    expect(initial.kill).toHaveBeenCalledWith("SIGTERM");
    expect(intermediate.kill).toHaveBeenCalledWith("SIGTERM");
    expect(current.kill).not.toHaveBeenCalled();

    current.stdout.emit("data", Buffer.from("LISTENING 4569\n"));
    await Promise.resolve();
    expect(supervisor.livePort("concurrent-restart")).toBe(4569);
  });

  it("ignores an old child exit after its replacement is running", async () => {
    const oldChild = createChild();
    const replacement = createChild();
    mocks.spawn.mockReturnValueOnce(oldChild).mockReturnValueOnce(replacement);

    await supervisor.startProcess(
      "old-exit",
      { kind: "builtin", name: "Old" },
      { awaitReady: false },
    );
    const restarting = supervisor.restartProcess(
      "old-exit",
      { kind: "builtin", name: "Replacement" },
      { awaitReady: false },
    );
    await restarting;

    replacement.stdout.emit("data", Buffer.from("LISTENING 4570\n"));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(mocks.updateDeployment.mock.calls.at(-1)?.[0].data.status).toBe(
      "running",
    );
    const writesBeforeOldExit = mocks.updateDeployment.mock.calls.length;

    oldChild.emit("exit", 0);
    await Promise.resolve();

    expect(mocks.updateDeployment).toHaveBeenCalledTimes(writesBeforeOldExit);
    expect(mocks.updateDeployment.mock.calls.at(-1)?.[0].data.status).toBe(
      "running",
    );
    expect(supervisor.livePort("old-exit")).toBe(4570);
  });

  it("cancels a pending launch during destructive cleanup", async () => {
    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    let releaseBroker: (() => void) | undefined;
    let markBrokerStarted: (() => void) | undefined;
    const brokerStarted = new Promise<void>((resolve) => {
      markBrokerStarted = resolve;
    });
    mocks.ensureConnectorBroker.mockImplementation(
      () =>
        new Promise((resolve) => {
          markBrokerStarted?.();
          releaseBroker = () =>
            resolve({
              port: 9322,
              internalUrl: "http://127.0.0.1:9322",
              internalToken: "internal-test-token",
            });
        }),
    );

    const starting = supervisor.startProcess(
      "pending-launch",
      {
        kind: "sandbox",
        name: "Pending connector",
        sandboxId: "sandbox-pending",
        sandboxKind: "connector",
        network: "isolated",
        env: {},
      },
      { awaitReady: false },
    );
    await brokerStarted;
    const killing = supervisor.killProcess("pending-launch", {
      preventRestart: true,
    });

    expect(releaseBroker).toBeTypeOf("function");
    releaseBroker?.();
    await Promise.all([starting, killing]);

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    expect(supervisor.liveStatus("pending-launch")).toBeNull();
    expect(mocks.updateDeployment.mock.calls.at(-1)?.[0].data.status).toBe(
      "stopped",
    );
  });

  it("persists the destructive lifecycle status requested by the caller", async () => {
    await supervisor.killProcess("deleting-deployment", {
      preventRestart: true,
      finalStatus: "deleting",
    });

    expect(mocks.updateDeployment.mock.calls.at(-1)?.[0].data.status).toBe(
      "deleting",
    );
  });

  it("blocks a durably closed workspace even without an in-memory tombstone", async () => {
    mocks.findWorkspace.mockResolvedValue(null);
    await supervisor.startProcess(
      "closed-after-restart",
      { kind: "builtin", name: "Closed" },
      { awaitReady: false, workspaceId: "workspace-closed" },
    );
    expect(mocks.findWorkspace).toHaveBeenCalledWith({
      where: { id: "workspace-closed", status: "active" },
      select: { id: true },
    });
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("blocks new deployment ids after workspace teardown begins", async () => {
    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    supervisor.preventWorkspaceStarts("workspace-deleting");

    await supervisor.startProcess(
      "created-after-snapshot",
      { kind: "builtin", name: "Too late" },
      { awaitReady: false, workspaceId: "workspace-deleting" },
    );

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.updateDeployment).not.toHaveBeenCalled();
  });

  it("escalates a slow SIGTERM to SIGKILL before replacement", async () => {
    const slowChild = createChild(["SIGKILL"]);
    const replacement = createChild();
    mocks.spawn.mockReturnValueOnce(slowChild).mockReturnValueOnce(replacement);

    await supervisor.startProcess(
      "slow-termination",
      { kind: "builtin", name: "Slow termination" },
      { awaitReady: false },
    );
    const restarting = supervisor.restartProcess(
      "slow-termination",
      { kind: "builtin", name: "Replacement" },
      { awaitReady: false },
    );

    await vi.advanceTimersByTimeAsync(5000);
    await restarting;

    expect(slowChild.kill).toHaveBeenNthCalledWith(1, "SIGTERM");
    expect(slowChild.kill).toHaveBeenNthCalledWith(2, "SIGKILL");
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(replacement.kill).not.toHaveBeenCalled();
  });

  it("observes an immediate child exit while provisioning persistence is slow", async () => {
    const child = createChild([]);
    mocks.spawn.mockReturnValue(child);
    let releaseProvisioning: (() => void) | undefined;
    let markErrorPersisted: (() => void) | undefined;
    const errorPersisted = new Promise<void>((resolve) => {
      markErrorPersisted = resolve;
    });
    mocks.updateDeployment.mockImplementation(async (input) => {
      if (input.data.status === "provisioning") {
        await new Promise<void>((resolve) => {
          releaseProvisioning = resolve;
        });
      }
      if (input.data.status === "error") markErrorPersisted?.();
      return {};
    });

    const starting = supervisor.startProcess(
      "immediate-exit",
      { kind: "builtin", name: "Immediate exit" },
      { awaitReady: true },
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(mocks.spawn).toHaveBeenCalledTimes(1);

    Object.assign(child, { exitCode: 1 });
    child.emit("exit", 1, null);
    await starting;

    expect(releaseProvisioning).toBeTypeOf("function");
    releaseProvisioning?.();
    await errorPersisted;
    expect(mocks.updateDeployment.mock.calls.at(-1)?.[0].data.status).toBe(
      "error",
    );
  });

  it.each([
    { managed: true, runtime: "runsc" },
    { managed: false, runtime: undefined },
  ])(
    "selects the Docker bridge runtime for managed=$managed",
    async ({ managed, runtime }) => {
      mocks.findSandbox.mockResolvedValue({
        config: managed
          ? { managedBy: "agent-conversation", scope: "session" }
          : {},
      });
      mocks.dockerRuntimeRegistered.mockResolvedValue(true);
      mocks.spawn.mockReturnValue(createChild());
      await supervisor.startProcess(
        "runtime-policy",
        {
          kind: "sandbox",
          name: "Sandbox",
          sandboxId: "sandbox",
          sandboxKind: "docker",
          network: "isolated",
          env: {},
        },
        { awaitReady: false },
      );
      expect(mocks.spawn.mock.calls[0]?.[2].env.SANDBOX_OCI_RUNTIME).toBe(
        runtime,
      );
      if (managed)
        expect(mocks.dockerRuntimeRegistered).toHaveBeenCalledWith("runsc");
      else expect(mocks.dockerRuntimeRegistered).not.toHaveBeenCalled();
    },
  );

  it("refuses to launch an Agent sandbox when runsc is unregistered", async () => {
    mocks.findSandbox.mockResolvedValue({
      config: { managedBy: "agent-conversation", scope: "session" },
    });
    mocks.dockerRuntimeRegistered.mockResolvedValue(false);
    await expect(
      supervisor.startProcess(
        "missing-runsc",
        {
          kind: "sandbox",
          name: "Sandbox",
          sandboxId: "sandbox",
          sandboxKind: "docker",
          network: "none",
          env: {},
        },
        { awaitReady: false },
      ),
    ).rejects.toThrow("runsc");
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("injects a stable container name into managed Docker bridge launches", async () => {
    const child = createChild();
    mocks.spawn.mockReturnValue(child);

    await supervisor.startProcess(
      "named-bridge",
      {
        kind: "bridge",
        name: "Named bridge",
        command: "docker",
        args: ["run", "--rm", "example/mcp"],
        env: { MCP_TOKEN: "bridge-secret" },
      },
      { awaitReady: false },
    );

    const options = mocks.spawn.mock.calls[0]?.[2] as {
      env?: Record<string, string>;
    };
    const args = JSON.parse(options.env?.MCP_ARGS ?? "[]") as string[];
    expect(args.slice(0, 4)).toEqual([
      "run",
      "--name",
      "toolplane-mcp-named-bridge",
      "--rm",
    ]);
    expect(args).not.toContain("MCP_TOKEN");
    expect(args).not.toContain("-e");
    expect(args).not.toContain("--env");
    expect(JSON.stringify(args)).not.toContain("bridge-secret");
    expect(JSON.parse(options.env?.MCP_CHILD_ENV ?? "{}")).toMatchObject({
      MCP_TOKEN: "bridge-secret",
    });
    expect(options.env).not.toHaveProperty("TOOLPLANE_SUPERVISOR_DIR");
  });

  it("removes a stale managed container before materializing and launching its replacement", async () => {
    const child = createChild();
    mocks.spawn.mockReturnValue(child);

    await supervisor.startProcess(
      "stale-bridge",
      {
        kind: "bridge",
        name: "Stale bridge",
        command: "docker",
        args: ["run", "--rm", "example/mcp"],
        env: {},
      },
      { awaitReady: false },
    );

    expect(mocks.removeDeploymentContainer).toHaveBeenCalledWith(
      "stale-bridge",
    );
    expect(mocks.materializeDeploymentConfigVolume).toHaveBeenCalledWith(
      "stale-bridge",
      undefined,
      undefined,
    );
    expect(
      mocks.removeDeploymentContainer.mock.invocationCallOrder[0],
    ).toBeLessThan(
      mocks.materializeDeploymentConfigVolume.mock.invocationCallOrder[0],
    );
    expect(
      mocks.materializeDeploymentConfigVolume.mock.invocationCallOrder[0],
    ).toBeLessThan(mocks.spawn.mock.invocationCallOrder[0]);
  });

  it("does not materialize or spawn a replacement when stale container cleanup fails", async () => {
    mocks.removeDeploymentContainer.mockRejectedValueOnce(
      new Error("Docker socket denied cleanup"),
    );

    await expect(
      supervisor.startProcess(
        "cleanup-failure",
        {
          kind: "bridge",
          name: "Cleanup failure",
          command: "docker",
          args: ["run", "--rm", "example/mcp"],
          env: {},
        },
        { awaitReady: false },
      ),
    ).rejects.toThrow("Docker socket denied cleanup");

    expect(mocks.materializeDeploymentConfigVolume).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it("mounts materialized runtime files read-only, uses their config working directory, and redacts them from stderr", async () => {
    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    mocks.materializeDeploymentConfigVolume.mockResolvedValue({
      hasFiles: true,
      redactionValues: ["{abc=P100s0}"],
    });
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    await supervisor.startProcess(
      "ssh-config-bridge",
      {
        kind: "bridge",
        name: "SSH config bridge",
        command: "docker",
        args: [
          "run",
          "--rm",
          "node:26-bookworm-slim",
          "npx",
          "-y",
          "@fangjunjie/ssh-mcp-server",
          "--config-file",
          "ssh-config.json",
        ],
        env: {},
        image: "node:26-bookworm-slim",
        configWorkingDirectory: true,
      },
      { awaitReady: false },
    );

    expect(supervisor.liveRedactionValues("ssh-config-bridge")).toContain(
      "{abc=P100s0}",
    );

    expect(mocks.materializeDeploymentConfigVolume).toHaveBeenCalledWith(
      "ssh-config-bridge",
      undefined,
      undefined,
    );
    const options = mocks.spawn.mock.calls[0]?.[2] as {
      env?: Record<string, string>;
    };
    const args = JSON.parse(options.env?.MCP_ARGS ?? "[]") as string[];
    expect(args).toEqual(
      expect.arrayContaining([
        "--mount",
        "type=volume,src=toolplane_mcp_config_ssh-config-bridge,dst=/toolplane/config,readonly",
        "--workdir",
        "/toolplane/config",
        "--config-file",
        "ssh-config.json",
      ]),
    );

    child.stderr.emit(
      "data",
      Buffer.from("ssh config password={abc=P100s0}\n"),
    );
    const log = supervisor.getDeploymentRuntimeLogChunk("ssh-config-bridge", {
      limit: 64 * 1024,
    });
    expect(log.text).toContain("[REDACTED]");
    expect(log.text).not.toContain("{abc=P100s0}");
    expect(consoleError.mock.calls.flat().join(" ")).not.toContain(
      "{abc=P100s0}",
    );
  });

  it("mounts Docker runtime files without replacing the image working directory", async () => {
    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    mocks.materializeDeploymentConfigVolume.mockResolvedValue({
      hasFiles: true,
      redactionValues: [],
    });

    await supervisor.startProcess(
      "docker-config-bridge",
      {
        kind: "bridge",
        name: "Docker config bridge",
        command: "docker",
        args: [
          "run",
          "--rm",
          "ghcr.io/example/mcp:latest",
          "mcp-server",
          "--config",
          "/toolplane/config/server.toml",
        ],
        env: {},
        image: "ghcr.io/example/mcp:latest",
      },
      { awaitReady: false },
    );

    const options = mocks.spawn.mock.calls[0]?.[2] as {
      env?: Record<string, string>;
    };
    const args = JSON.parse(options.env?.MCP_ARGS ?? "[]") as string[];
    expect(args).toEqual(
      expect.arrayContaining([
        "--mount",
        "type=volume,src=toolplane_mcp_config_docker-config-bridge,dst=/toolplane/config,readonly",
        "ghcr.io/example/mcp:latest",
        "mcp-server",
        "--config",
        "/toolplane/config/server.toml",
      ]),
    );
    expect(args).not.toContain("--workdir");
    expect(args.indexOf("ghcr.io/example/mcp:latest")).toBeGreaterThan(
      args.indexOf("--mount"),
    );
  });

  it("publishes bridge phases and a redacted stderr-only runtime log generation", async () => {
    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    await supervisor.startProcess(
      "runtime-progress",
      {
        kind: "bridge",
        name: "Runtime progress",
        command: "docker",
        args: [
          "run",
          "--rm",
          "node:26-bookworm-slim",
          "-e",
          "GITHUB_TOOLSETS",
          "--password",
          "argv-password",
          "ssh://git:url-password@example.test/repo",
        ],
        env: { MCP_TOKEN: "super-secret-value", GITHUB_TOOLSETS: "all" },
        containerEnv: {
          MCP_TOKEN: "super-secret-value",
          GITHUB_TOOLSETS: "all",
          CONTAINER_ONLY_TOKEN: "container-only-secret",
        },
        image: "node:26-bookworm-slim",
      },
      { awaitReady: false },
    );

    expect(supervisor.liveRedactionValues("runtime-progress")).toEqual(
      expect.arrayContaining([
        "super-secret-value",
        "argv-password",
        "url-password",
        "container-only-secret",
      ]),
    );
    expect(supervisor.liveRedactionValues("runtime-progress")).toContain("all");

    const options = mocks.spawn.mock.calls[0]?.[2] as {
      env?: Record<string, string>;
    };
    expect(options.env).toMatchObject({
      MCP_CONTAINER_NAME: "toolplane-mcp-runtime-progress",
      MCP_IMAGE: "node:26-bookworm-slim",
      MCP_STARTUP_IDLE_TIMEOUT_MS: "300000",
      MCP_STARTUP_MAX_TIMEOUT_MS: "900000",
      MCP_RUNTIME_EVENT_TOKEN: expect.any(String),
    });
    const eventToken = options.env?.MCP_RUNTIME_EVENT_TOKEN;
    expect(eventToken).toEqual(expect.any(String));
    const starting =
      supervisor.getDeploymentRuntimeSnapshot("runtime-progress");
    expect(starting).toMatchObject({
      status: "provisioning",
      phase: "preparing-image",
      containerName: "toolplane-mcp-runtime-progress",
    });
    expect(starting?.generation).toEqual(expect.any(String));

    // An MCP can write arbitrary stderr, so a phase-looking line without the
    // bridge's launch-private token must never alter runtime metadata.
    child.stderr.emit(
      "data",
      Buffer.from(
        '[toolplane-runtime] {"type":"phase","phase":"forged-running","imageState":"forged"}\n',
      ),
    );
    expect(
      supervisor.getDeploymentRuntimeSnapshot("runtime-progress"),
    ).toMatchObject({
      status: "provisioning",
      phase: "preparing-image",
    });

    child.stderr.emit(
      "data",
      Buffer.from(
        '[toolplane-runtime] {"type":"phase","token":"' +
          eventToken +
          '","phase":"pulling-image","imageState":"pulling","containerState":"created"}\n' +
          "MCP_TOKEN=super-sec",
      ),
    );

    expect(
      supervisor.getDeploymentRuntimeSnapshot("runtime-progress"),
    ).toMatchObject({
      status: "provisioning",
      phase: "pulling-image",
      imageState: "pulling",
      containerState: "created",
    });
    // The configured secret is split across stderr chunks and has no newline
    // yet, so neither its prefix nor the event nonce may have reached logs.
    const incomplete = supervisor.getDeploymentRuntimeLogChunk(
      "runtime-progress",
      { limit: 64 * 1024 },
    );
    expect(incomplete.text).not.toContain("super-sec");
    expect(incomplete.text).not.toContain(assertDefined(eventToken));

    child.stderr.emit(
      "data",
      Buffer.from(
        "ret-value Authorization: Bearer another-secret argv-password url-password container-only-secret\n",
      ),
    );
    const log = supervisor.getDeploymentRuntimeLogChunk("runtime-progress", {
      limit: 64 * 1024,
    });
    expect(log.generation).toBe(starting?.generation);
    expect(log.text).toContain("[REDACTED]");
    expect(log.text).not.toContain("super-secret-value");
    expect(log.text).not.toContain("container-only-secret");
    expect(log.text).not.toContain("super-sec");
    expect(log.text).not.toContain("ret-value");
    expect(log.text).not.toContain("another-secret");
    expect(log.text).not.toContain("argv-password");
    expect(log.text).not.toContain("url-password");
    expect(log.text).not.toContain(assertDefined(eventToken));
    expect(consoleError.mock.calls.flat().join(" ")).not.toContain(
      assertDefined(eventToken),
    );

    child.stdout.emit("data", Buffer.from("LISTENING 4580\n"));
    expect(
      supervisor.getDeploymentRuntimeSnapshot("runtime-progress"),
    ).toMatchObject({
      status: "running",
      phase: "ready",
    });
    expect(supervisor.liveMcpRuntimeSnapshot("runtime-progress")).toEqual({
      port: 4580,
      generation: starting?.generation,
      credentialIdentity: expect.stringMatching(/^[a-f0-9]{64}$/),
      remoteConnectionIdentity: undefined,
      redactionValues: expect.arrayContaining([
        "super-secret-value",
        "argv-password",
        "url-password",
      ]),
    });
  });

  it("flushes a terminal unterminated stderr line only after redacting its configured secret", async () => {
    const child = createChild();
    mocks.spawn.mockReturnValue(child);

    await supervisor.startProcess(
      "runtime-terminal-tail",
      {
        kind: "bridge",
        name: "Terminal tail",
        command: "docker",
        args: ["run", "--rm", "node:26-bookworm-slim"],
        env: { MCP_TOKEN: "terminal-known-secret" },
        image: "node:26-bookworm-slim",
      },
      { awaitReady: false },
    );

    child.stderr.emit("data", Buffer.from("MCP_TOKEN=terminal-known-"));
    child.stderr.emit("data", Buffer.from("secret"));
    const beforeEnd = supervisor.getDeploymentRuntimeLogChunk(
      "runtime-terminal-tail",
      { limit: 64 * 1024 },
    );
    expect(beforeEnd.text).toBe("");

    // ChildProcess emits the stderr stream end/close after its exit; the
    // supervisor must flush that final line through the same redactor.
    child.stderr.emit("end");
    const afterEnd = supervisor.getDeploymentRuntimeLogChunk(
      "runtime-terminal-tail",
      { limit: 64 * 1024 },
    );
    expect(afterEnd.text).toContain("[REDACTED]");
    expect(afterEnd.text).not.toContain("terminal-known-secret");
    expect(afterEnd.text).not.toContain("terminal-known-");
  });

  it.each(["single chunk", "split chunks", "terminal tail"])(
    "retains an overlong stderr line and redacts complete credentials from %s",
    async (delivery) => {
      const child = createChild();
      mocks.spawn.mockReturnValue(child);
      await supervisor.startProcess(
        "runtime-long-line",
        {
          kind: "bridge",
          name: "Long line",
          command: "command",
          args: [],
          env: { MCP_TOKEN: "configured-split-secret" },
        },
        { awaitReady: false },
      );
      const prefix = `visible-prefix-${"x".repeat(300 * 1024)}`;
      const suffix = `${"y".repeat(300 * 1024)}-visible-suffix`;
      const pieces = [
        `${prefix} configured-split-`,
        "secret Authorization: Bearer generic-split-",
        `token-${"z".repeat(300 * 1024)} ${suffix}`,
      ];
      if (delivery === "single chunk") {
        child.stderr.emit("data", Buffer.from(`${pieces.join("")}\n`));
      } else {
        for (const piece of pieces) {
          child.stderr.emit("data", Buffer.from(piece));
          expect(
            supervisor.getDeploymentRuntimeLogChunk("runtime-long-line").text,
          ).toBe("");
        }
        if (delivery === "terminal tail") child.stderr.emit("end");
        else child.stderr.emit("data", Buffer.from("\n"));
      }
      const { text, chunks } = readAllRuntimeLogs("runtime-long-line");
      expect(text).toBe(
        `[${new Date().toISOString()}] [stderr] ${prefix} [REDACTED] Authorization: Bearer [REDACTED] ${suffix}${delivery === "terminal tail" ? "" : "\n"}`,
      );
      expect(text).not.toContain("omitted");
      expect(text).not.toContain("configured-split-");
      expect(text).not.toContain("generic-split-");
      expect(chunks.every((chunk) => !chunk.truncated && !chunk.reset)).toBe(
        true,
      );
    },
  );

  it("resets runtime log cursors for a new launch generation and retains terminal error logs", async () => {
    const first = createChild();
    const second = createChild();
    mocks.spawn.mockReturnValueOnce(first).mockReturnValueOnce(second);

    await supervisor.startProcess(
      "runtime-generation",
      { kind: "builtin", name: "First run" },
      { awaitReady: false },
    );
    first.stderr.emit(
      "data",
      Buffer.from("first run failed TOKEN=visible-secret\n"),
    );
    const firstSnapshot =
      supervisor.getDeploymentRuntimeSnapshot("runtime-generation");
    const firstLog = supervisor.getDeploymentRuntimeLogChunk(
      "runtime-generation",
      { limit: 64 * 1024 },
    );
    expect(firstLog.text).toContain("first run failed");
    expect(firstLog.text).not.toContain("visible-secret");

    Object.assign(first, { exitCode: 1 });
    first.emit("exit", 1, null);
    expect(
      supervisor.getDeploymentRuntimeSnapshot("runtime-generation"),
    ).toMatchObject({
      status: "error",
      phase: "error",
      generation: firstSnapshot?.generation,
    });

    await supervisor.startProcess(
      "runtime-generation",
      { kind: "builtin", name: "Second run" },
      { awaitReady: false },
    );
    const secondSnapshot =
      supervisor.getDeploymentRuntimeSnapshot("runtime-generation");
    expect(secondSnapshot?.generation).not.toBe(firstSnapshot?.generation);
    const reset = supervisor.getDeploymentRuntimeLogChunk(
      "runtime-generation",
      {
        generation: firstSnapshot?.generation,
        cursor: firstLog.nextCursor,
      },
    );
    expect(reset).toMatchObject({
      generation: secondSnapshot?.generation,
      cursor: 0,
      nextCursor: 0,
      reset: true,
      text: "",
    });
  });

  it("does not report a stale active runtime snapshot after its process is gone", async () => {
    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    await supervisor.startProcess(
      "stale-runtime",
      { kind: "builtin", name: "Stale runtime" },
      { awaitReady: false },
    );

    const globals = globalThis as typeof globalThis & {
      __mcpSupervisor?: unknown;
      __mcpSupervisorRuntime?: unknown;
    };
    delete globals.__mcpSupervisor;
    delete globals.__mcpSupervisorRuntime;
    vi.mocked(process.kill).mockImplementation(((
      pid: number,
      signal?: number | NodeJS.Signals,
    ) => {
      if (pid === child.pid && signal === 0) {
        const error = new Error("missing") as NodeJS.ErrnoException;
        error.code = "ESRCH";
        throw error;
      }
      return true;
    }) as typeof process.kill);

    expect(
      supervisor.getDeploymentRuntimeSnapshot("stale-runtime"),
    ).toMatchObject({
      status: "stopped",
      phase: "stopped",
    });
  });

  it("prefers a newer cross-worker registry generation over a cached runtime record", () => {
    const deploymentId = "cross-worker-runtime";
    const logText = "new worker is starting\n";
    const now = new Date().toISOString();
    mkdirSync(registryDir, { recursive: true });
    writeFileSync(
      path.join(registryDir, `${deploymentId}.runtime.json`),
      JSON.stringify({
        deploymentId,
        pid: process.pid,
        status: "error",
        phase: "error",
        generation: "old-generation",
        startedAt: now,
        updatedAt: now,
        logStartCursor: 0,
        logEndCursor: 0,
      }),
    );
    writeFileSync(path.join(registryDir, `${deploymentId}.log`), logText);
    writeFileSync(
      path.join(registryDir, `${deploymentId}.json`),
      JSON.stringify({
        deploymentId,
        name: "New worker",
        pid: process.pid,
        port: null,
        status: "provisioning",
        generation: "new-generation",
        phase: "pulling-image",
        imageState: "pulling",
        logStartCursor: 0,
        logEndCursor: Buffer.byteLength(logText),
        updatedAt: now,
      }),
    );
    // Simulate a worker that previously cached the terminal record, then has
    // no local child after another worker launched the replacement.
    resetSupervisorGlobals();

    expect(supervisor.getDeploymentRuntimeSnapshot(deploymentId)).toMatchObject(
      {
        status: "provisioning",
        phase: "pulling-image",
        generation: "new-generation",
        imageState: "pulling",
      },
    );
    expect(
      supervisor.getDeploymentRuntimeLogChunk(deploymentId, {
        limit: 64 * 1024,
      }),
    ).toMatchObject({
      generation: "new-generation",
      text: logText,
    });
    expect(
      supervisor
        .effectiveStatuses([{ id: deploymentId, status: "error" }])
        .get(deploymentId),
    ).toBe("provisioning");
  });

  it("does not pair a newer cross-worker port with stale local redaction values", async () => {
    const deploymentId = "cross-worker-mcp-snapshot";
    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    await supervisor.startProcess(
      deploymentId,
      {
        kind: "bridge",
        name: "Old worker",
        command: "docker",
        args: ["run", "--rm", "example/mcp", "--password", "old-worker-secret"],
        env: {},
      },
      { awaitReady: false },
    );
    child.stdout.emit("data", Buffer.from("LISTENING 4590\n"));
    const oldGeneration =
      supervisor.getDeploymentRuntimeSnapshot(deploymentId)?.generation;
    expect(supervisor.liveMcpRuntimeSnapshot(deploymentId)).toMatchObject({
      port: 4590,
      generation: oldGeneration,
      redactionValues: expect.arrayContaining(["old-worker-secret"]),
    });

    writeFileSync(
      path.join(registryDir, `${deploymentId}.json`),
      JSON.stringify({
        deploymentId,
        name: "New worker",
        pid: assertDefined(child.pid) + 1,
        port: 4591,
        status: "running",
        generation: "new-worker-generation",
        phase: "ready",
        updatedAt: new Date().toISOString(),
      }),
    );

    expect(supervisor.livePort(deploymentId)).toBe(4591);
    expect(supervisor.liveMcpRuntimeSnapshot(deploymentId)).toBeNull();
    expect(supervisor.liveRedactionValues(deploymentId)).toBeNull();
  });

  it("reads live Docker output for the deployment container", async () => {
    const dockerLogs = createChild();
    mocks.spawn.mockReturnValue(dockerLogs);

    const reading = supervisor.getDeploymentContainerLogs("live-logs", {
      containerName: "toolplane-mcp-live-logs",
      limit: 25,
    });
    dockerLogs.stdout.emit(
      "data",
      Buffer.from("2026-08-05T09:00:00Z MCP started\n"),
    );
    dockerLogs.emit("close", 0);

    await expect(reading).resolves.toMatchObject({
      containerName: "toolplane-mcp-live-logs",
      source: "docker",
      text: "2026-08-05T09:00:00Z MCP started\n",
    });
    expect(mocks.spawn).toHaveBeenCalledWith(
      "docker",
      ["logs", "--timestamps", "--tail", "25", "toolplane-mcp-live-logs"],
      expect.objectContaining({ stdio: ["ignore", "pipe", "pipe"] }),
    );
  });
  it.each([
    null,
    [],
    { deploymentId: "wrong" },
    { deploymentId: "invalid-runtime", status: "error", phase: "error" },
  ])("ignores invalid persisted runtime records", (record) => {
    mkdirSync(registryDir, { recursive: true });
    writeFileSync(
      path.join(registryDir, "invalid-runtime.runtime.json"),
      JSON.stringify(record),
    );
    expect(
      supervisor.getDeploymentRuntimeSnapshot("invalid-runtime"),
    ).toBeNull();
    expect(
      supervisor.getDeploymentRuntimeLogChunk("invalid-runtime", {
        cursor: Number.NaN,
        limit: Number.POSITIVE_INFINITY,
      }),
    ).toEqual({
      generation: null,
      cursor: 0,
      nextCursor: 0,
      reset: false,
      text: "",
    });
  });

  it("normalizes persisted cursors and resets clients outside the retained log window", () => {
    mkdirSync(registryDir, { recursive: true });
    writeFileSync(
      path.join(registryDir, "retained.runtime.json"),
      JSON.stringify({
        deploymentId: "retained",
        status: "error",
        phase: "error",
        generation: "generation",
        pid: -1,
        logStartCursor: 100.9,
        logEndCursor: 106.8,
        containerName: "container",
        containerState: "exited",
        imageState: "pulled",
        startedAt: "start",
        lastActivityAt: "last",
        updatedAt: "updated",
      }),
    );
    writeFileSync(path.join(registryDir, "retained.log"), "abcdef");
    expect(supervisor.getDeploymentRuntimeSnapshot("retained")).toMatchObject({
      status: "error",
      containerName: "container",
      containerState: "exited",
      imageState: "pulled",
    });
    expect(
      supervisor.getDeploymentRuntimeLogChunk("retained", {
        cursor: 999,
        limit: -1,
      }),
    ).toMatchObject({
      cursor: 100,
      nextCursor: 101,
      text: "a",
      reset: true,
      truncated: true,
    });
    expect(
      supervisor.getDeploymentRuntimeLogChunk("retained", {
        cursor: 102,
        limit: 2.9,
      }),
    ).toEqual({
      generation: "generation",
      cursor: 102,
      nextCursor: 104,
      text: "cd",
      reset: false,
    });
    expect(
      supervisor.getDeploymentRuntimeLogChunk("retained", {
        generation: "old",
        cursor: 104,
        limit: Number.NaN,
      }),
    ).toMatchObject({
      cursor: 100,
      nextCursor: 106,
      text: "abcdef",
      reset: true,
      truncated: true,
    });
    expect(
      supervisor.getDeploymentRuntimeLogChunk("retained", {
        cursor: 106,
        limit: 999999,
      }),
    ).toMatchObject({ cursor: 106, nextCursor: 106, text: "", reset: false });
  });

  it.each(["error", "close", "timeout"])(
    "falls back to captured output when Docker logs ends with %s",
    async (failure) => {
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(
        path.join(registryDir, "fallback-log.log"),
        "retained diagnostics\n",
      );
      const child = createChild();
      mocks.spawn.mockReturnValue(child);
      const reading = supervisor.getDeploymentContainerLogs("fallback-log", {
        limit: 5000,
      });
      if (failure === "error")
        child.emit("error", new Error("Docker unavailable"));
      else if (failure === "close") {
        child.stderr.emit("data", Buffer.from("container missing"));
        child.emit("close", 1);
      } else await vi.advanceTimersByTimeAsync(5000);
      await expect(reading).resolves.toMatchObject({
        containerName: "toolplane-mcp-fallback-log",
        source: "captured",
        text: "retained diagnostics\n",
        error:
          failure === "error"
            ? "Docker unavailable"
            : failure === "close"
              ? "container missing"
              : "docker logs timed out",
      });
      expect(mocks.spawn.mock.calls[0][1]).toEqual([
        "logs",
        "--timestamps",
        "--tail",
        "1000",
        "toolplane-mcp-fallback-log",
      ]);
      if (failure === "timeout")
        expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    },
  );

  it("reports no log source when neither Docker nor captured output is available", async () => {
    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    const reading = supervisor.getDeploymentContainerLogs("no-log", {
      limit: -10,
    });
    child.emit("close", 1);
    await expect(reading).resolves.toEqual({
      containerName: "toolplane-mcp-no-log",
      text: "",
      source: "none",
      error: null,
    });
    expect(mocks.spawn.mock.calls[0][1]).toContain("1");
  });
  it.each([[0], [1, 0], [1, 1, 0], [1, 1, 1]])(
    "recovers sandbox network with Docker exit sequence %j",
    async (...codes) => {
      const sequence = codes.flat() as number[];
      mocks.spawn.mockImplementation(() => {
        const child = createChild();
        queueMicrotask(() => child.emit("exit", sequence.shift(), null));
        return child;
      });
      const result = supervisor.ensureSandboxNetwork();
      if (codes.flat().every((code) => code === 1))
        await expect(result).rejects.toThrow("Sandbox network is unavailable.");
      else await expect(result).resolves.toBeUndefined();
      expect(mocks.removeStaleSessionMcpCaptures).toHaveBeenCalledTimes(
        codes.flat().every((code) => code === 1) ? 0 : 1,
      );
      expect(mocks.spawn.mock.calls[0][1][0]).toBe("network");
    },
  );

  it("rejects network recovery when Docker cannot spawn", async () => {
    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    const result = supervisor.ensureSandboxNetwork();
    const rejected = expect(result).rejects.toThrow(
      "Docker is unavailable during runtime recovery.",
    );
    child.emit("error", new Error("socket private path"));
    await rejected;
  });

  it("times out network recovery and ignores late Docker completion", async () => {
    const child = createChild([]);
    mocks.spawn.mockReturnValue(child);
    const result = expect(supervisor.ensureSandboxNetwork()).rejects.toThrow(
      "Sandbox network setup timed out.",
    );
    await vi.advanceTimersByTimeAsync(30000);
    await result;
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    child.emit("exit", 0);
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });

  it.each(["running", "provisioning"])(
    "uses legacy registry metadata for a cross-worker %s process",
    (status) => {
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(
        path.join(registryDir, "legacy-runtime.json"),
        JSON.stringify({
          deploymentId: "legacy-runtime",
          pid: 123456,
          port: 4321,
          status,
          name: "Legacy",
          containerName: "legacy-container",
          containerState: "running",
          imageState: "present",
          startedAt: "start",
          lastActivityAt: "activity",
          updatedAt: "updated",
        }),
      );
      expect(
        supervisor.getDeploymentRuntimeSnapshot("legacy-runtime"),
      ).toMatchObject({
        generation: "legacy-123456",
        phase: status === "running" ? "ready" : "initializing",
        containerName: "legacy-container",
        containerState: "running",
        imageState: "present",
        startedAt: "start",
        lastActivityAt: "activity",
        updatedAt: "updated",
      });
      expect(supervisor.livePort("legacy-runtime")).toBe(4321);
      expect(supervisor.liveMcpRuntimeSnapshot("legacy-runtime")).toBeNull();
      expect(supervisor.liveRedactionValues("legacy-runtime")).toBeNull();
    },
  );

  it("redacts sensitive launch arguments and escaped values recursively from runtime diagnostics", async () => {
    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    const secrets = [
      "argument-secret",
      "inline-secret",
      "environment-secret",
      "url-password",
      "url-user",
      "query-secret",
      "escaped\nvalue",
    ];
    await supervisor.startProcess(
      "argv-redaction",
      {
        kind: "bridge",
        name: "Args",
        command: "custom-command",
        args: [
          "--token",
          secrets[0],
          `--api-key=${secrets[1]}`,
          "-e",
          `SOME_VALUE=${secrets[2]}`,
          `https://user:${secrets[3]}@host.test`,
          `https://${secrets[4]}@host.test`,
          `https://host.test/?token=${secrets[5]}`,
          "--env",
          "NAME_ONLY",
          "--password",
        ],
        env: { SECRET: secrets[6], SHORT: "abc" },
      },
      { awaitReady: false },
    );
    child.stderr.emit(
      "data",
      Buffer.from(
        secrets.slice(0, 6).join(" ") +
          " " +
          JSON.stringify(secrets[6]) +
          " visible\r\n",
      ),
    );
    const output = supervisor.getDeploymentRuntimeLogChunk("argv-redaction", {
      limit: 65536,
    }).text;
    for (const secret of secrets) expect(output).not.toContain(secret);
    expect(output).toContain("visible");
    expect(output).toContain("[REDACTED]");
    expect(supervisor.liveRedactionValues("argv-redaction")).toEqual(
      expect.arrayContaining(secrets),
    );
  });

  it("pages all stderr beyond 512 KiB without exposing stdout", async () => {
    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    await supervisor.startProcess(
      "complete-log",
      { kind: "builtin", name: "Complete" },
      { awaitReady: false },
    );
    const lines = Array.from(
      { length: 100 },
      (_, index) => `${index}:${"x".repeat(12000)}\n`,
    );
    for (const line of lines) child.stderr.emit("data", Buffer.from(line));
    child.stdout.emit(
      "data",
      Buffer.from('{"jsonrpc":"2.0","private":"protocol-only"}\n'),
    );
    const { text, chunks, cursor } = readAllRuntimeLogs("complete-log");
    const expected = lines
      .map((line) => `[${new Date().toISOString()}] [stderr] ${line}`)
      .join("");
    expect(text).toBe(expected);
    expect(cursor).toBe(Buffer.byteLength(expected));
    expect(cursor).toBeGreaterThan(512 * 1024);
    expect(chunks[0]).toMatchObject({ cursor: 0, reset: false });
    expect(chunks.every((chunk) => !chunk.truncated)).toBe(true);
    expect(text).not.toContain("protocol-only");
  });

  it.each([1, 2, 3, 4, 7, 64 * 1024])(
    "pages UTF-8 without replacement characters or stalled cursors at limit %s",
    (limit) => {
      mkdirSync(registryDir, { recursive: true });
      const expected = "a中🙂éz\n".repeat(limit > 10 ? 12000 : 4);
      writeFileSync(path.join(registryDir, "utf8-log.log"), expected);
      const { text, chunks, cursor } = readAllRuntimeLogs("utf8-log", limit);
      expect(text).toBe(expected);
      expect(cursor).toBe(Buffer.byteLength(expected));
      expect(
        chunks.every(
          (chunk) => Buffer.byteLength(chunk.text) <= Math.max(4, limit),
        ),
      ).toBe(true);
    },
  );

  it("normalizes a cursor inside a UTF-8 code point to its complete character", () => {
    mkdirSync(registryDir, { recursive: true });
    writeFileSync(path.join(registryDir, "mid-code-point.log"), "🙂中end");
    expect(
      supervisor.getDeploymentRuntimeLogChunk("mid-code-point", {
        cursor: 2,
        limit: 1,
      }),
    ).toMatchObject({ cursor: 0, nextCursor: 4, text: "🙂", reset: false });
  });

  it("keeps legacy absolute cursors and truncation hints when an old tail starts inside UTF-8", () => {
    mkdirSync(registryDir, { recursive: true });
    const legacyTail = Buffer.from("🙂你好\n").subarray(1);
    writeFileSync(path.join(registryDir, "legacy-utf8.log"), legacyTail);
    writeFileSync(
      path.join(registryDir, "legacy-utf8.runtime.json"),
      JSON.stringify({
        deploymentId: "legacy-utf8",
        status: "error",
        phase: "error",
        generation: "legacy-generation",
        logStartCursor: 100,
        logEndCursor: 100 + legacyTail.byteLength,
      }),
    );
    const first = supervisor.getDeploymentRuntimeLogChunk("legacy-utf8", {
      cursor: 0,
      limit: 4,
    });
    expect(first).toMatchObject({
      generation: "legacy-generation",
      cursor: 103,
      nextCursor: 106,
      text: "你",
      reset: true,
      truncated: true,
    });
    expect(
      supervisor.getDeploymentRuntimeLogChunk("legacy-utf8", {
        cursor: first.nextCursor,
        generation: first.generation ?? undefined,
      }),
    ).toMatchObject({
      cursor: 106,
      nextCursor: 100 + legacyTail.byteLength,
      text: "好\n",
      reset: false,
    });
  });

  it("logs complete lifecycle fields beyond 512 characters with secrets redacted", async () => {
    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    await supervisor.startProcess(
      "long-lifecycle",
      {
        kind: "bridge",
        name: "Long lifecycle",
        command: "command",
        args: [],
        env: { SECRET: "lifecycle-tail-secret" },
      },
      { awaitReady: false },
    );
    const token = mocks.spawn.mock.calls[0][2].env.MCP_RUNTIME_EVENT_TOKEN;
    const phase = "phase".repeat(300);
    const imageState = `${"image".repeat(300)} lifecycle-tail-secret`;
    const containerState = "container".repeat(300);
    child.stderr.emit(
      "data",
      Buffer.from(
        `[toolplane-runtime] ${JSON.stringify({
          type: "phase",
          token,
          phase,
          imageState,
          containerState,
        })}\n`,
      ),
    );
    const { text } = readAllRuntimeLogs("long-lifecycle");
    expect(text).toContain(
      `phase=${phase} image=${"image".repeat(300)} [REDACTED] container=${containerState}\n`,
    );
    expect(text).not.toContain(token);
    expect(text).not.toContain("lifecycle-tail-secret");
  });

  it("normalizes malformed, blank and partial runtime events without exposing their launch token", async () => {
    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    await supervisor.startProcess(
      "event-boundaries",
      { kind: "bridge", name: "Events", command: "command", args: [], env: {} },
      { awaitReady: false },
    );
    const token = mocks.spawn.mock.calls[0][2].env.MCP_RUNTIME_EVENT_TOKEN;
    for (const event of [
      { type: "other", token, phase: "ignored" },
      { type: "phase", token, phase: " ", containerState: 42 },
      { type: "phase", token, imageState: "available" },
      { type: "phase", token, containerState: "created" },
    ])
      child.stderr.emit(
        "data",
        Buffer.from(`[toolplane-runtime] ${JSON.stringify(event)}\n`),
      );
    child.stderr.emit("data", Buffer.from("[toolplane-runtime] {bad-json\r\n"));
    const snapshot =
      supervisor.getDeploymentRuntimeSnapshot("event-boundaries");
    expect(snapshot).toMatchObject({
      imageState: "available",
      containerState: "created",
    });
    expect(snapshot?.phase).not.toBe("ignored");
    const output =
      supervisor.getDeploymentRuntimeLogChunk("event-boundaries").text;
    expect(output).not.toContain(token);
    expect(output).toContain("phase=unknown");
    expect(output).toContain("{bad-json");
  });
  it.each([false, true])(
    "terminates cross-worker processes with force=%s and waits for disappearance",
    async (force) => {
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(
        path.join(registryDir, "registered-stop.json"),
        JSON.stringify({
          deploymentId: "registered-stop",
          pid: 123456,
          status: "running",
          port: 4321,
        }),
      );
      let alive = true;
      vi.mocked(process.kill).mockImplementation((pid, signal) => {
        if (pid === 123456 && signal === 0 && !alive)
          throw Object.assign(new Error("gone"), { code: "ESRCH" });
        if (pid === 123456 && signal !== 0) alive = false;
        return true;
      });
      await (force
        ? supervisor.killProcess("registered-stop")
        : supervisor.stopProcess("registered-stop"));
      expect(process.kill).toHaveBeenCalledWith(
        123456,
        force ? "SIGKILL" : "SIGTERM",
      );
      expect(supervisor.liveStatus("registered-stop")).toBeNull();
      expect(mocks.updateDeployment).toHaveBeenCalledWith({
        where: { id: "registered-stop" },
        data: { status: "stopped" },
      });
    },
  );

  it("escalates unresponsive registered processes and records a failed stop instead of removing their registry", async () => {
    mkdirSync(registryDir, { recursive: true });
    writeFileSync(
      path.join(registryDir, "registered-stubborn.json"),
      JSON.stringify({
        deploymentId: "registered-stubborn",
        pid: 123456,
        status: "running",
        port: 4321,
      }),
    );
    const stopped = expect(
      supervisor.stopProcess("registered-stubborn"),
    ).rejects.toThrow("Registered process 123456 did not terminate.");
    await vi.advanceTimersByTimeAsync(15000);
    await stopped;
    expect(process.kill).toHaveBeenCalledWith(123456, "SIGTERM");
    expect(process.kill).toHaveBeenCalledWith(123456, "SIGKILL");
    expect(existsSync(path.join(registryDir, "registered-stubborn.json"))).toBe(
      true,
    );
    expect(mocks.updateDeployment).toHaveBeenCalledWith({
      where: { id: "registered-stubborn" },
      data: { status: "error" },
    });
  });

  it("treats EPERM as alive and propagates denied signals rather than claiming a successful stop", async () => {
    mkdirSync(registryDir, { recursive: true });
    writeFileSync(
      path.join(registryDir, "registered-denied.json"),
      JSON.stringify({
        deploymentId: "registered-denied",
        pid: 123456,
        status: "running",
        port: 4321,
      }),
    );
    vi.mocked(process.kill).mockImplementation(() => {
      throw Object.assign(new Error("permission denied"), { code: "EPERM" });
    });
    await expect(supervisor.killProcess("registered-denied")).rejects.toThrow(
      "permission denied",
    );
    expect(existsSync(path.join(registryDir, "registered-denied.json"))).toBe(
      true,
    );
  });

  it.runIf(existsSync("/proc/self/stat"))(
    "stops a registered child its server no longer parents and keeps one it still does",
    async () => {
      mkdirSync(registryDir, { recursive: true });
      const register = (deploymentId: string, pid: number, ownerPid: number) =>
        writeFileSync(
          path.join(registryDir, `${deploymentId}.json`),
          JSON.stringify({
            deploymentId,
            name: deploymentId,
            pid,
            ownerPid,
            status: "running",
            port: 4321,
            updatedAt: new Date().toISOString(),
          }),
        );
      // Real procfs parentage: this worker is parented by process.ppid, which is
      // not parented by the recorded owner of the second entry.
      register("still-owned", process.pid, process.ppid);
      register("orphaned", process.ppid, 2_147_483_000);
      const stopped = new Set<number>();
      vi.mocked(process.kill).mockImplementation((pid, signal) => {
        if (stopped.has(pid))
          throw Object.assign(new Error("gone"), { code: "ESRCH" });
        if (signal === "SIGTERM") stopped.add(pid);
        return true;
      });

      const reaped = supervisor.reapOrphanedProcesses();
      await vi.advanceTimersByTimeAsync(100);
      await reaped;

      expect([...stopped]).toEqual([process.ppid]);
      expect(existsSync(path.join(registryDir, "orphaned.json"))).toBe(false);
      expect(existsSync(path.join(registryDir, "still-owned.json"))).toBe(true);
    },
  );

  it("recovers stale launch locks with invalid owners and refuses a live owner's lock", async () => {
    mkdirSync(registryDir, { recursive: true });
    const child = createChild();
    mocks.spawn.mockReturnValue(child);
    writeFileSync(
      path.join(registryDir, "stale-lock.launch.lock"),
      JSON.stringify({ pid: -1, createdAt: new Date().toISOString() }),
    );
    await supervisor.startProcess(
      "stale-lock",
      { kind: "builtin", name: "Recovered" },
      { awaitReady: false },
    );
    expect(mocks.spawn).toHaveBeenCalledOnce();
    writeFileSync(
      path.join(registryDir, "live-lock.launch.lock"),
      JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }),
    );
    await supervisor.startProcess(
      "live-lock",
      { kind: "builtin", name: "Busy" },
      { awaitReady: false },
    );
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "isolates generic connector launch credentials (sudo=%s) without legacy runtime tokens",
    async (allowSudo) => {
      vi.stubEnv("DATABASE_URL", "postgres://private-application-secret");
      vi.stubEnv("AUTH_SECRET", "application-signing-secret");
      vi.stubEnv("DOCKER_HOST", "unix:///private/docker.sock");
      vi.stubEnv("TOOLPLANE_MAX_ATTACHMENT_BYTES", "4096");
      const child = createChild();
      mocks.spawn.mockReturnValue(child);
      await supervisor.startProcess(
        "connector-launch",
        {
          kind: "sandbox",
          name: "Connector",
          sandboxId: "sandbox-connector",
          sandboxKind: "connector",
          network: "isolated",
          allowSudo,
          env: { SANDBOX_PROJECT: "project-visible" },
          connector: {
            provider: "websocket",
            protocolVersion: "2026-07-connector-ws-v2",
            serverUrl: "https://toolplane.example",
            remoteRoot: "/workspace/remote",
            tokenHash: "hash",
            tokenPrefix: "mcpcon_123",
            packageName: "/api/v1/connectors/package.tgz",
            createdAt: "2026-10-18T00:00:00.000Z",
          },
        },
        { awaitReady: false },
      );
      const env = mocks.spawn.mock.calls[0][2].env as Record<string, string>;
      expect(env).toMatchObject({
        MCP_NAME: "Connector",
        SANDBOX_ID: "sandbox-connector",
        SANDBOX_KIND: "connector",
        SANDBOX_NETWORK: "isolated",
        SANDBOX_ALLOW_SUDO: String(allowSudo),
        SANDBOX_CONNECTOR_BROKER_URL: "http://127.0.0.1:9322",
        SANDBOX_CONNECTOR_BROKER_TOKEN: "internal-test-token",
        SANDBOX_CONNECTOR_REMOTE_ROOT: "/workspace/remote",
        SANDBOX_SSH_CONFIG: "",
        DOCKER_HOST: "unix:///private/docker.sock",
        TOOLPLANE_MAX_ATTACHMENT_BYTES: "4096",
      });
      expect(JSON.parse(env.SANDBOX_ENV_JSON)).toEqual({
        SANDBOX_PROJECT: "project-visible",
      });
      expect(env).not.toHaveProperty("DATABASE_URL");
      expect(env).not.toHaveProperty("AUTH_SECRET");
      child.stdout.emit("data", Buffer.from("LISTENING 8123\n"));
      expect(supervisor.liveStatus("connector-launch")).toBe("running");
    },
  );
});
