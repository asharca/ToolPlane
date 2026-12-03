// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import { getVmSandboxAutoStopSettings } from "@/lib/admin/settings";
import { logSystemEvent } from "@/lib/observability/system";
import {
  beginAgentConversationSandboxAccess,
  frozenSandboxes,
  sandboxAccesses,
  sandboxTerminalIdle,
} from "@/lib/sandboxes/activity";
import { listRunningVmDomains } from "@/lib/sandboxes/vm/libvirt";
import {
  canAutoRecoverVm,
  recordVmAutoRecoveryFailure,
  runVmLifecycle,
} from "@/lib/sandboxes/vm/lifecycle";
import {
  reconcileRunningErrorVms,
  stopIdleVms,
} from "@/lib/sandboxes/vm/maintenance";

const candidate = { id: "idle-vm", workspaceId: "ws", deploymentId: "vm-dep" };
const sandbox = { ...candidate, kind: "vm", deployment: { status: "running" } };
const queries = vi.hoisted(() => ({
  findMany: vi.fn(),
  findFirst: vi.fn(),
  updateMany: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ db: { sandbox: queries } }));
vi.mock("@/lib/admin/settings", () => ({
  getVmSandboxAutoStopSettings: vi.fn(),
}));
vi.mock("@/lib/observability/system", () => ({ logSystemEvent: vi.fn() }));
vi.mock("@/lib/sandboxes/vm/libvirt", () => ({
  deleteVmResources: vi.fn(),
  listRunningVmDomains: vi.fn(),
  listVmDomains: vi.fn(),
  listVmDataVolumes: vi.fn(),
}));
vi.mock("@/lib/sandboxes/vm/lifecycle", () => ({
  canAutoRecoverVm: vi.fn(),
  deleteVm: vi.fn(),
  recordVmAutoRecoveryFailure: vi.fn(),
  runVmLifecycle: vi.fn(),
  setVmOutcome: vi.fn(),
}));
vi.mock("@/lib/sandboxes/activity", async (original) => ({
  ...(await original<typeof import("@/lib/sandboxes/activity")>()),
  sandboxTerminalIdle: vi.fn(),
}));

const disabled = {
  enabled: false,
  idleMinutes: 15,
  source: "database" as const,
};
const enabled = {
  enabled: true,
  idleMinutes: 15,
  source: "default" as const,
};
const reasons = () =>
  vi
    .mocked(logSystemEvent)
    .mock.calls.map(([, { attributes } = {}]) =>
      attributes && typeof attributes === "object" && "reason" in attributes
        ? attributes.reason
        : undefined,
    );
beforeEach(async () => {
  vi.resetAllMocks();
  sandboxAccesses.delete(candidate.id);
  queries.findMany.mockResolvedValue([]);
  vi.mocked(getVmSandboxAutoStopSettings).mockResolvedValue(enabled);
  vi.mocked(listRunningVmDomains).mockResolvedValue(new Set());
  vi.mocked(canAutoRecoverVm).mockReturnValue(true);
  await stopIdleVms();
  queries.findMany.mockResolvedValue([candidate]);
  queries.findFirst.mockResolvedValue(sandbox);
  vi.mocked(sandboxTerminalIdle).mockResolvedValue(true);
});

it("reports a disabled policy once and managed-saves an idle VM when enabled", async () => {
  vi.mocked(getVmSandboxAutoStopSettings).mockResolvedValue(disabled);
  await stopIdleVms();
  await stopIdleVms();
  expect(reasons()).toEqual(["AUTO_STOP_DISABLED"]);
  expect(runVmLifecycle).not.toHaveBeenCalled();
  vi.mocked(getVmSandboxAutoStopSettings).mockResolvedValue(enabled);
  vi.mocked(runVmLifecycle).mockImplementation(async () => {
    expect(frozenSandboxes.has(candidate.id)).toBe(true);
  });
  await stopIdleVms();
  expect(runVmLifecycle).toHaveBeenCalledExactlyOnceWith(sandbox, "stop");
});

it("uses the configured VM idleMinutes cutoff", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-12-03T12:00:00.000Z"));
    vi.mocked(getVmSandboxAutoStopSettings).mockResolvedValue({
      enabled: true,
      idleMinutes: 60,
      source: "database",
    });
    await stopIdleVms();
    expect(queries.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          lastActiveAt: {
            lt: new Date("2026-12-03T11:00:00.000Z"),
          },
        }),
      }),
    );
  } finally {
    vi.useRealTimers();
  }
});

it("skips active accesses and terminals and emits only changes in reason", async () => {
  const release = beginAgentConversationSandboxAccess(candidate.id);
  try {
    await stopIdleVms();
    await stopIdleVms();
    expect(reasons()).toEqual(["ACTIVE_ACCESS"]);
  } finally {
    release();
  }
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date(Date.now() + 16 * 60_000));
    vi.mocked(sandboxTerminalIdle).mockResolvedValue(false);
    await stopIdleVms();
    await stopIdleVms();
    expect(reasons()).toEqual(["ACTIVE_ACCESS", "TERMINAL_NOT_CONFIRMED_IDLE"]);
    expect(runVmLifecycle).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("rechecks policy under the lifecycle lock before a stop", async () => {
  vi.mocked(getVmSandboxAutoStopSettings)
    .mockResolvedValueOnce(enabled)
    .mockResolvedValue(disabled);
  await stopIdleVms();
  expect(reasons()).toEqual(["AUTO_STOP_DISABLED"]);
  expect(runVmLifecycle).not.toHaveBeenCalled();
});

it("heals running VMs stuck in error while skipping shut-off or unrecoverable VMs", async () => {
  const runningId = "11111111-1111-4111-8111-111111111111";
  const shutOffId = "22222222-2222-4222-8222-222222222222";
  const unrecoverableId = "33333333-3333-4333-8333-333333333333";
  queries.findMany.mockResolvedValue([
    { id: runningId, workspaceId: "ws", config: {} },
    { id: shutOffId, workspaceId: "ws", config: {} },
    { id: unrecoverableId, workspaceId: "ws", config: {} },
  ]);
  vi.mocked(canAutoRecoverVm).mockImplementation(
    (row) => row.id !== unrecoverableId,
  );
  vi.mocked(listRunningVmDomains).mockResolvedValue(
    new Set([`toolplane-vm-${runningId}`, `toolplane-vm-${unrecoverableId}`]),
  );
  const errorSandbox = {
    id: runningId,
    workspaceId: "ws",
    kind: "vm",
    config: {},
    deployment: { status: "error" },
    sshServer: { sandboxId: runningId },
  };
  queries.findFirst.mockResolvedValue(errorSandbox);

  await reconcileRunningErrorVms();
  expect(runVmLifecycle).toHaveBeenCalledExactlyOnceWith(errorSandbox, "start");

  vi.mocked(runVmLifecycle).mockRejectedValueOnce(new Error("bridge failed"));
  await reconcileRunningErrorVms();
  expect(recordVmAutoRecoveryFailure).toHaveBeenCalledWith(runningId);
});
