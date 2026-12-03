// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  upsert: vi.fn(),
  deleteMany: vi.fn(),
  currentUser: vi.fn(),
  auditCreate: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  const tx = {
    systemSetting: {
      findUnique: mocks.findUnique,
      upsert: mocks.upsert,
      deleteMany: mocks.deleteMany,
    },
    auditEvent: { create: mocks.auditCreate },
  };
  return {
    db: {
      ...tx,
      $transaction: (run: (client: typeof tx) => unknown) => run(tx),
    },
  };
});

vi.mock("@/lib/auth/current-user", () => ({
  getCurrentUser: mocks.currentUser,
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string): never => {
    throw new Error(`redirect:${path}`);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key,
}));
vi.mock("@/lib/agents/agent-execution-gate", () => ({
  refreshAgentExecutionLimits: vi.fn(),
}));

import {
  AGENT_SANDBOX_AUTO_STOP_SETTING_KEY,
  PRIVATE_HOSTS_SETTING_KEY,
  VM_SANDBOX_AUTO_STOP_SETTING_KEY,
  getAgentSandboxAutoStopSettings,
  updateAgentSandboxAutoStopSettings,
  getVmSandboxAutoStopSettings,
  updateVmSandboxAutoStopSettings,
  getAgentConcurrencySettings,
  updateAgentConcurrencySettings,
  resolvePrivateHostsSettings,
} from "@/lib/admin/settings";
import {
  updateAgentSandboxAutoStopSettingsAction,
  updateVmSandboxAutoStopSettingsAction,
  updatePrivateHostsSettingsAction,
} from "@/lib/admin/settings-actions";
import { resolveSshAddress } from "@/lib/sandboxes/ssh-servers";

describe("system settings storage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findUnique.mockResolvedValue(null);
    mocks.currentUser.mockResolvedValue({ id: "admin", role: "admin" });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to auto-stop and persists audited disable, re-enable and reset actions", async () => {
    let stored: { value: string } | null = null;
    mocks.findUnique.mockImplementation(async () => stored);
    mocks.upsert.mockImplementation(async ({ update }) => {
      stored = { value: update.value };
      return stored;
    });
    mocks.deleteMany.mockImplementation(async () => {
      stored = null;
      return { count: 1 };
    });
    await expect(getAgentSandboxAutoStopSettings()).resolves.toEqual({
      enabled: true,
      source: "default",
    });
    for (const enabled of [false, true]) {
      const form = new FormData();
      form.set("agentSandboxAutoStopEnabled", String(enabled));
      await expect(
        updateAgentSandboxAutoStopSettingsAction({}, form),
      ).resolves.toEqual({ ok: true });
      await expect(getAgentSandboxAutoStopSettings()).resolves.toEqual({
        enabled,
        source: "database",
      });
    }
    const form = new FormData();
    form.set("intent", "reset");
    await expect(
      updateAgentSandboxAutoStopSettingsAction({}, form),
    ).resolves.toEqual({ ok: true });
    await expect(getAgentSandboxAutoStopSettings()).resolves.toEqual({
      enabled: true,
      source: "default",
    });
    expect(
      mocks.auditCreate.mock.calls.map(([{ data }]) => ({
        actorId: data.actorId,
        action: data.action,
        targetId: data.targetId,
        changes: data.changes,
      })),
    ).toEqual([
      {
        actorId: "admin",
        action: "setting.changed",
        targetId: AGENT_SANDBOX_AUTO_STOP_SETTING_KEY,
        changes: { before: null, after: '{"enabled":false}' },
      },
      {
        actorId: "admin",
        action: "setting.changed",
        targetId: AGENT_SANDBOX_AUTO_STOP_SETTING_KEY,
        changes: { before: '{"enabled":false}', after: '{"enabled":true}' },
      },
      {
        actorId: "admin",
        action: "setting.reset",
        targetId: AGENT_SANDBOX_AUTO_STOP_SETTING_KEY,
        changes: { before: '{"enabled":true}', after: null },
      },
    ]);
  });

  it.each([null, "", "TRUE", "1", " false ", "on"])(
    "rejects malformed auto-stop form value %s without writes or audit",
    async (value) => {
      const form = new FormData();
      if (value !== null) form.set("agentSandboxAutoStopEnabled", value);
      await expect(
        updateAgentSandboxAutoStopSettingsAction({}, form),
      ).resolves.toEqual({ error: "errorActionFailed" });
      expect(mocks.upsert).not.toHaveBeenCalled();
      expect(mocks.deleteMany).not.toHaveBeenCalled();
      expect(mocks.auditCreate).not.toHaveBeenCalled();
    },
  );

  it.each([null, { id: "member", role: "user" }])(
    "denies unauthenticated and non-admin auto-stop changes and resets (%s)",
    async (user) => {
      mocks.currentUser.mockResolvedValue(user);
      for (const intent of ["save", "reset"]) {
        const form = new FormData();
        form.set("intent", intent);
        form.set("agentSandboxAutoStopEnabled", "false");
        await expect(
          updateAgentSandboxAutoStopSettingsAction({}, form),
        ).rejects.toThrow(
          user ? "redirect:/" : "redirect:/app/login?next=%2Fadmin",
        );
      }
      expect(mocks.upsert).not.toHaveBeenCalled();
      expect(mocks.deleteMany).not.toHaveBeenCalled();
      expect(mocks.auditCreate).not.toHaveBeenCalled();
    },
  );

  it.each(["false", 0, null, undefined])(
    "rejects non-boolean policy values %s rather than coercing them",
    async (enabled) => {
      await expect(
        updateAgentSandboxAutoStopSettings(
          enabled as unknown as boolean,
          "admin",
        ),
      ).rejects.toThrow("Invalid Agent sandbox auto-stop settings");
      mocks.findUnique.mockResolvedValue({
        value: JSON.stringify({ enabled }),
      });
      await expect(getAgentSandboxAutoStopSettings()).rejects.toThrow(
        "Invalid Agent sandbox auto-stop settings",
      );
      expect(mocks.upsert).not.toHaveBeenCalled();
      expect(mocks.auditCreate).not.toHaveBeenCalled();
    },
  );

  it("reads saved concurrency limits and refuses invalid policy instead of widening it", async () => {
    mocks.findUnique.mockResolvedValue({
      value: JSON.stringify({ maxPerAgent: 4, maxTotal: 12 }),
    });
    await expect(getAgentConcurrencySettings()).resolves.toEqual({
      maxPerAgent: 4,
      maxTotal: 12,
      source: "database",
    });
    mocks.findUnique.mockResolvedValue({
      value: JSON.stringify({ maxPerAgent: 4, maxTotal: 2 }),
    });
    await expect(getAgentConcurrencySettings()).rejects.toThrow(
      "Invalid Agent concurrency settings",
    );
    mocks.findUnique.mockRejectedValue(new Error("database unavailable"));
    await expect(getAgentConcurrencySettings()).rejects.toThrow(
      "database unavailable",
    );
  });

  it.each([
    [0, 16],
    [33, 64],
    [4, 3],
    [1, 257],
    [1.5, 16],
  ])(
    "rejects unsafe concurrency bounds %s / %s without persisting",
    async (perAgent, total) => {
      await expect(
        updateAgentConcurrencySettings(perAgent, total, "admin"),
      ).rejects.toThrow("Invalid Agent concurrency settings");
      expect(mocks.upsert).not.toHaveBeenCalled();
    },
  );

  it("uses a normalized shared administrator allowlist ahead of the environment fallback", async () => {
    vi.stubEnv("TOOLPLANE_PRIVATE_HOSTS", "*.rhzy.ai,10.0.10.42");
    mocks.findUnique.mockResolvedValue(null);

    await expect(resolvePrivateHostsSettings()).resolves.toEqual({
      value: "*.rhzy.ai,10.0.10.42",
      source: "environment",
    });

    mocks.findUnique.mockResolvedValue({
      value: "MCP.RHZY.AI.\n*.RHZY.AI,10.0.10.42",
    });
    await expect(resolvePrivateHostsSettings()).resolves.toEqual({
      value: "mcp.rhzy.ai,*.rhzy.ai,10.0.10.42",
      source: "database",
    });
  });

  it("fails closed for an invalid stored shared allowlist", async () => {
    vi.stubEnv("TOOLPLANE_PRIVATE_HOSTS", "*.rhzy.ai");
    mocks.findUnique.mockResolvedValue({ value: "127.0.0.1" });

    await expect(resolvePrivateHostsSettings()).resolves.toEqual({
      value: "",
      source: "database",
    });
    await expect(resolveSshAddress("10.0.10.42")).rejects.toMatchObject({
      code: "SSH_HOST_PRIVATE_NOT_ALLOWED",
    });
  });

  it("fails closed when the shared allowlist cannot be read", async () => {
    vi.stubEnv("TOOLPLANE_PRIVATE_HOSTS", "*.rhzy.ai");
    mocks.findUnique.mockRejectedValue(new Error("database unavailable"));

    await expect(resolvePrivateHostsSettings()).resolves.toEqual({
      value: "",
      source: "default",
    });
    await expect(resolveSshAddress("10.0.10.42")).rejects.toMatchObject({
      code: "SSH_HOST_PRIVATE_NOT_ALLOWED",
    });
  });

  it("saves one audited shared override, preserves an explicit empty denial, and resets to the environment", async () => {
    vi.stubEnv("TOOLPLANE_PRIVATE_HOSTS", "10.20.0.5");
    let stored: { value: string } | null = null;
    mocks.findUnique.mockImplementation(async () => stored);
    mocks.upsert.mockImplementation(async ({ update }) => {
      stored = { value: update.value };
      return stored;
    });
    mocks.deleteMany.mockImplementation(async () => {
      stored = null;
      return { count: 1 };
    });
    for (const [input, value] of [
      ["MCP.RHZY.AI.\n10.20.0.6,10.20.0.6", "mcp.rhzy.ai,10.20.0.6"],
      ["", ""],
    ]) {
      const form = new FormData();
      form.set("privateHosts", input);
      await expect(updatePrivateHostsSettingsAction({}, form)).resolves.toEqual(
        {
          ok: true,
        },
      );
      await expect(resolvePrivateHostsSettings()).resolves.toEqual({
        value,
        source: "database",
      });
      if (value) {
        await expect(resolveSshAddress("10.20.0.6")).resolves.toBe("10.20.0.6");
      } else {
        await expect(resolveSshAddress("10.20.0.6")).rejects.toMatchObject({
          code: "SSH_HOST_PRIVATE_NOT_ALLOWED",
        });
        await expect(resolveSshAddress("10.20.0.5")).rejects.toMatchObject({
          code: "SSH_HOST_PRIVATE_NOT_ALLOWED",
        });
      }
    }
    const reset = new FormData();
    reset.set("intent", "reset");
    await expect(updatePrivateHostsSettingsAction({}, reset)).resolves.toEqual({
      ok: true,
    });
    await expect(resolvePrivateHostsSettings()).resolves.toEqual({
      value: "10.20.0.5",
      source: "environment",
    });
    await expect(resolveSshAddress("10.20.0.5")).resolves.toBe("10.20.0.5");
    await expect(resolveSshAddress("10.20.0.6")).rejects.toMatchObject({
      code: "SSH_HOST_PRIVATE_NOT_ALLOWED",
    });
    expect(
      mocks.auditCreate.mock.calls.map(([{ data }]) => ({
        actorId: data.actorId,
        action: data.action,
        targetId: data.targetId,
        changes: data.changes,
      })),
    ).toEqual([
      {
        actorId: "admin",
        action: "setting.changed",
        targetId: PRIVATE_HOSTS_SETTING_KEY,
        changes: { before: null, after: "mcp.rhzy.ai,10.20.0.6" },
      },
      {
        actorId: "admin",
        action: "setting.changed",
        targetId: PRIVATE_HOSTS_SETTING_KEY,
        changes: { before: "mcp.rhzy.ai,10.20.0.6", after: "" },
      },
      {
        actorId: "admin",
        action: "setting.reset",
        targetId: PRIVATE_HOSTS_SETTING_KEY,
        changes: { before: "", after: null },
      },
    ]);
  });

  it.each([null, "127.0.0.1", "10.0.0.0/8", "https://mcp.rhzy.ai/mcp"])(
    "rejects malformed shared policy %s without writes or audit",
    async (value) => {
      const form = new FormData();
      if (value !== null) form.set("privateHosts", value);
      await expect(updatePrivateHostsSettingsAction({}, form)).resolves.toEqual(
        {
          error: "errorPrivateHosts",
        },
      );
      expect(mocks.upsert).not.toHaveBeenCalled();
      expect(mocks.deleteMany).not.toHaveBeenCalled();
      expect(mocks.auditCreate).not.toHaveBeenCalled();
    },
  );

  it.each([null, { id: "member", role: "user" }])(
    "denies unauthenticated and non-admin shared policy changes and resets (%s)",
    async (user) => {
      mocks.currentUser.mockResolvedValue(user);
      for (const intent of ["save", "reset"]) {
        const form = new FormData();
        form.set("intent", intent);
        form.set("privateHosts", "10.20.0.5");
        await expect(
          updatePrivateHostsSettingsAction({}, form),
        ).rejects.toThrow(
          user ? "redirect:/" : "redirect:/app/login?next=%2Fadmin",
        );
      }
      expect(mocks.upsert).not.toHaveBeenCalled();
      expect(mocks.deleteMany).not.toHaveBeenCalled();
      expect(mocks.auditCreate).not.toHaveBeenCalled();
    },
  );

  it.each(["127.0.0.1", ""])(
    "defaults to no private grants for an absent setting and environment %s",
    async (value) => {
      vi.stubEnv("TOOLPLANE_PRIVATE_HOSTS", value);
      await expect(resolvePrivateHostsSettings()).resolves.toEqual({
        value: "",
        source: "default",
      });
    },
  );

  it("manages independent VM auto-stop settings with audited save, reset, and bounds", async () => {
    let stored: { value: string } | null = null;
    mocks.findUnique.mockImplementation(async () => stored);
    mocks.upsert.mockImplementation(async ({ update }) => {
      stored = { value: update.value };
      return stored;
    });
    mocks.deleteMany.mockImplementation(async () => {
      stored = null;
      return { count: 1 };
    });

    await expect(getVmSandboxAutoStopSettings()).resolves.toEqual({
      enabled: true,
      idleMinutes: 15,
      source: "default",
    });

    const form = new FormData();
    form.set("vmSandboxAutoStopEnabled", "false");
    form.set("vmSandboxIdleMinutes", "120");
    await expect(
      updateVmSandboxAutoStopSettingsAction({}, form),
    ).resolves.toEqual({ ok: true });
    await expect(getVmSandboxAutoStopSettings()).resolves.toEqual({
      enabled: false,
      idleMinutes: 120,
      source: "database",
    });

    const bad = new FormData();
    bad.set("vmSandboxAutoStopEnabled", "true");
    bad.set("vmSandboxIdleMinutes", "2");
    await expect(
      updateVmSandboxAutoStopSettingsAction({}, bad),
    ).resolves.toEqual({ error: "errorVmSandboxAutoStop" });
    await expect(
      updateVmSandboxAutoStopSettings(true, 99999, "admin"),
    ).rejects.toThrow("Invalid VM sandbox auto-stop settings");

    const reset = new FormData();
    reset.set("intent", "reset");
    await expect(
      updateVmSandboxAutoStopSettingsAction({}, reset),
    ).resolves.toEqual({ ok: true });
    await expect(getVmSandboxAutoStopSettings()).resolves.toEqual({
      enabled: true,
      idleMinutes: 15,
      source: "default",
    });
    expect(mocks.auditCreate.mock.calls.at(-1)?.[0].data.targetId).toBe(
      VM_SANDBOX_AUTO_STOP_SETTING_KEY,
    );

    mocks.currentUser.mockResolvedValue(null);
    await expect(
      updateVmSandboxAutoStopSettingsAction({}, form),
    ).rejects.toThrow("redirect:/app/login?next=%2Fadmin");
    mocks.currentUser.mockResolvedValue({ id: "member", role: "user" });
    await expect(
      updateVmSandboxAutoStopSettingsAction({}, form),
    ).rejects.toThrow("redirect:/");
  });
});
