// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import { getAgentSandboxAutoStopSettings } from "@/lib/admin/settings";
import { logSystemEvent } from "@/lib/observability/system";
import {
  beginAgentConversationSandboxAccess,
  frozenSandboxes,
  sandboxAccesses,
  sandboxTerminalIdle,
} from "@/lib/sandboxes/activity";
import { runVmLifecycle } from "@/lib/sandboxes/vm/lifecycle";
import { stopIdleVms } from "@/lib/sandboxes/vm/maintenance";

const candidate = { id: "idle-vm", workspaceId: "ws", deploymentId: "vm-dep" };
const sandbox = { ...candidate, kind: "vm", deployment: { status: "running" } };
const queries = vi.hoisted(() => ({
  findMany: vi.fn(),
  findFirst: vi.fn(),
  updateMany: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ db: { sandbox: queries } }));
vi.mock("@/lib/admin/settings", () => ({
  getAgentSandboxAutoStopSettings: vi.fn(),
}));
vi.mock("@/lib/observability/system", () => ({ logSystemEvent: vi.fn() }));
vi.mock("@/lib/sandboxes/vm/lifecycle", () => ({ runVmLifecycle: vi.fn() }));
vi.mock("@/lib/sandboxes/activity", async (original) => ({
  ...(await original<typeof import("@/lib/sandboxes/activity")>()),
  sandboxTerminalIdle: vi.fn(),
}));

const disabled = { enabled: false, source: "database" as const };
const enabled = { enabled: true, source: "default" as const };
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
  await stopIdleVms();
  queries.findMany.mockResolvedValue([candidate]);
  queries.findFirst.mockResolvedValue(sandbox);
  vi.mocked(getAgentSandboxAutoStopSettings).mockResolvedValue(enabled);
  vi.mocked(sandboxTerminalIdle).mockResolvedValue(true);
});

it("reports a disabled policy once and managed-saves an idle VM when enabled", async () => {
  vi.mocked(getAgentSandboxAutoStopSettings).mockResolvedValue(disabled);
  await stopIdleVms();
  await stopIdleVms();
  expect(reasons()).toEqual(["AUTO_STOP_DISABLED"]);
  expect(runVmLifecycle).not.toHaveBeenCalled();
  vi.mocked(getAgentSandboxAutoStopSettings).mockResolvedValue(enabled);
  vi.mocked(runVmLifecycle).mockImplementation(async () => {
    expect(frozenSandboxes.has(candidate.id)).toBe(true);
  });
  await stopIdleVms();
  expect(runVmLifecycle).toHaveBeenCalledExactlyOnceWith(sandbox, "stop");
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
  vi.mocked(getAgentSandboxAutoStopSettings)
    .mockResolvedValueOnce(enabled)
    .mockResolvedValue(disabled);
  await stopIdleVms();
  expect(reasons()).toEqual(["AUTO_STOP_DISABLED"]);
  expect(runVmLifecycle).not.toHaveBeenCalled();
});
