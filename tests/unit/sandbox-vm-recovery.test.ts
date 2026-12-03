// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  effectiveStatus: vi.fn(),
  listMcpTools: vi.fn(),
  mcpRpc: vi.fn(),
  beginWorkspaceOperation: vi.fn(),
  runVmLifecycle: vi.fn(),
  enqueueSandboxOperation: vi.fn(),
  withSandboxExecutionLease: vi.fn(),
  computerSetupProgress: vi.fn(),
  beginAccess: vi.fn(),
  vmScreenUserControlled: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: { sandbox: { findFirst: mocks.findFirst } },
}));
vi.mock("@/lib/process/supervisor", () => ({
  effectiveStatus: mocks.effectiveStatus,
}));
vi.mock("@/lib/process/mcp-client", () => ({
  listMcpTools: mocks.listMcpTools,
  mcpRpc: mocks.mcpRpc,
}));
vi.mock("@/lib/workspace/operation-gate", () => ({
  beginWorkspaceOperation: mocks.beginWorkspaceOperation,
}));
vi.mock("@/lib/agents/sandbox-execution-gate", () => ({
  withSandboxExecutionLease: mocks.withSandboxExecutionLease,
}));
vi.mock("@/lib/sandboxes/lifecycle", () => ({
  enqueueSandboxOperation: mocks.enqueueSandboxOperation,
}));
vi.mock("@/lib/sandboxes/activity", () => ({
  beginAgentConversationSandboxAccess: mocks.beginAccess,
}));
vi.mock("@/lib/sandboxes/vm/setup", () => ({
  computerSetupProgress: mocks.computerSetupProgress,
}));
vi.mock("@/lib/sandboxes/connector-broker", () => ({
  vmScreenUserControlled: mocks.vmScreenUserControlled,
}));
vi.mock("@/lib/sandboxes/vm/lifecycle", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/sandboxes/vm/lifecycle")>();
  return {
    ...actual,
    runVmLifecycle: mocks.runVmLifecycle,
  };
});

import {
  callSandboxTool,
  listSandboxTools,
  type DispatchableSandbox,
} from "@/lib/sandboxes/tool-dispatch";
import { clearVmAutoRecoveryCooldown } from "@/lib/sandboxes/vm/lifecycle";

const baseVmConfig = (failureCode?: string) => ({
  vm: {
    cpus: 4,
    memoryMiB: 8192,
    diskGiB: 50,
    image: "ubuntu-24.04-20261017",
    ip: "10.213.0.2",
    ...(failureCode ? { failureCode } : {}),
  },
});

function makeVmSandbox(
  id: string,
  failureCode = "VM_PROVISION_FAILED",
): DispatchableSandbox {
  return {
    id,
    kind: "vm",
    config: baseVmConfig(failureCode),
    workspaceId: "ws-1",
    deploymentId: "dep-1",
    deployment: {
      status: "error",
      mcpToolExposure: "all",
      mcpAllowedTools: [],
    },
  };
}

describe("VM error auto-recovery in tool dispatch", () => {
  const allowed = ["sandbox_info", "shell_exec", "write_file"];

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.effectiveStatus.mockImplementation(
      (_id: string, status: string) => status,
    );
    mocks.beginWorkspaceOperation.mockReturnValue(() => {});
    mocks.withSandboxExecutionLease.mockImplementation(
      async (_id: string, fn: () => Promise<unknown>) => fn(),
    );
    mocks.enqueueSandboxOperation.mockImplementation(
      async (_ws: string, _sb: string, fn: () => Promise<unknown>) => fn(),
    );
    mocks.computerSetupProgress.mockReturnValue(null);
    mocks.beginAccess.mockReturnValue(() => {});
    mocks.vmScreenUserControlled.mockReturnValue(false);
    mocks.mcpRpc.mockResolvedValue({
      content: [{ type: "text", text: "ok" }],
    });
  });

  it("exposes static tools and auto-recovers a recoverable error VM once", async () => {
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    clearVmAutoRecoveryCooldown(id);
    const sandbox = makeVmSandbox(id, "VM_PROVISION_FAILED");

    const tools = await listSandboxTools(sandbox, allowed);
    expect(tools.map((t) => t.name)).toEqual(allowed);

    mocks.findFirst.mockResolvedValue({
      ...sandbox,
      sshServer: { sandboxId: id },
    });
    mocks.runVmLifecycle.mockResolvedValue(undefined);

    const result = await callSandboxTool(
      sandbox,
      allowed,
      "shell_exec",
      { command: "echo ok" },
      async () => true,
    );
    expect(result.isError).not.toBe(true);
    expect(mocks.runVmLifecycle).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id }),
      "start",
    );
    expect(mocks.mcpRpc).toHaveBeenCalledTimes(1);
  });

  it("cools down after a failed recovery so repeated calls fail fast", async () => {
    const id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    clearVmAutoRecoveryCooldown(id);
    const sandbox = makeVmSandbox(id, "VM_BOOT_TIMEOUT");

    mocks.findFirst.mockResolvedValue({
      ...sandbox,
      sshServer: { sandboxId: id },
    });
    mocks.runVmLifecycle.mockRejectedValueOnce(new Error("still down"));

    const first = await callSandboxTool(
      sandbox,
      allowed,
      "shell_exec",
      { command: "echo hi" },
      async () => true,
    );
    expect(first.isError).toBe(true);
    expect(mocks.mcpRpc).not.toHaveBeenCalled();

    // Cooling down: list returns [] and call fails immediately without runVmLifecycle.
    await expect(listSandboxTools(sandbox, allowed)).resolves.toEqual([]);
    const second = await callSandboxTool(
      sandbox,
      allowed,
      "shell_exec",
      { command: "echo hi" },
      async () => true,
    );
    expect(second.isError).toBe(true);
    expect(JSON.stringify(second)).toContain("error state");
    expect(mocks.runVmLifecycle).toHaveBeenCalledTimes(1);
    clearVmAutoRecoveryCooldown(id);
  });

  it("never auto-recovers unrecoverable VM error codes", async () => {
    const id = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    clearVmAutoRecoveryCooldown(id);
    const sandbox = makeVmSandbox(id, "VM_HOST_UNAVAILABLE");

    await expect(listSandboxTools(sandbox, allowed)).resolves.toEqual([]);
    const result = await callSandboxTool(
      sandbox,
      allowed,
      "shell_exec",
      { command: "echo hi" },
      async () => true,
    );
    expect(result.isError).toBe(true);
    expect(mocks.runVmLifecycle).not.toHaveBeenCalled();
  });
});
