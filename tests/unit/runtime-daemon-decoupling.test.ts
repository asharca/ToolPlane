// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildDaemonAuthHeaders,
  verifyDaemonAuthHeaders,
} from "@/lib/runtime/daemon-auth";
import { createDaemonControlServer } from "@/lib/runtime/daemon-entry";
import { runOrphanRecoveryPass } from "@/lib/runtime/orphan-reaper";
import {
  assertLocalRuntimeDaemon,
  assertRuntimeOwner,
  checkRuntimeReadiness,
  ownership,
  RuntimeUnavailableError,
  runtimeIsReady,
  runtimeRequest,
  runtimeRequestUnavailable,
  setWebRuntimeAvailabilityCache,
  setWebRuntimeProbeForTest,
} from "@/lib/runtime/ownership-state";
import {
  assertSupportedProcessRole,
  getProcessRole,
  isWebOnlyRole,
} from "@/lib/runtime/role";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  ownership.status = "idle";
  setWebRuntimeAvailabilityCache(null);
  setWebRuntimeProbeForTest(null);
});

describe("control/execution runtime daemon decoupling", () => {
  it("parses TOOLPLANE_PROCESS_ROLE with default 'all'", () => {
    vi.stubEnv("TOOLPLANE_PROCESS_ROLE", "");
    expect(getProcessRole()).toBe("all");
    expect(isWebOnlyRole()).toBe(false);

    vi.stubEnv("TOOLPLANE_PROCESS_ROLE", "web");
    expect(getProcessRole()).toBe("web");
    expect(isWebOnlyRole()).toBe(true);

    vi.stubEnv("TOOLPLANE_PROCESS_ROLE", "runtime");
    expect(getProcessRole()).toBe("runtime");
    expect(isWebOnlyRole()).toBe(false);
  });

  it("separates assertLocalRuntimeDaemon from DB-backed web admission without 503 breakage", async () => {
    vi.stubEnv("TOOLPLANE_TEST_RUNTIME_OWNER", "1");
    vi.stubEnv("TOOLPLANE_PROCESS_ROLE", "web");
    ownership.status = "idle";

    // Local-only runtime operations must always fail on a web node.
    expect(() => assertLocalRuntimeDaemon()).toThrow(RuntimeUnavailableError);

    // When no healthy RuntimeNode exists, web admission fails closed (503).
    setWebRuntimeProbeForTest(async () => ({
      ready: false,
      checkedAt: Date.now(),
      nodeId: null,
      endpointUrl: null,
    }));
    const cold = await checkRuntimeReadiness();
    expect(cold.ready).toBe(false);
    expect(cold.role).toBe("web");
    expect(cold.runtime).toBe("remote_unavailable");
    expect(runtimeRequestUnavailable("/api/v1/agents/a1/chat", "POST")).toBe(
      true,
    );
    expect(() => assertRuntimeOwner()).toThrow(RuntimeUnavailableError);

    // Once a healthy RuntimeNode is available, web mutations are admitted via cache!
    setWebRuntimeProbeForTest(async () => ({
      ready: true,
      checkedAt: Date.now(),
      nodeId: "rt-node-1",
      endpointUrl: "http://127.0.0.1:3001",
    }));
    await runtimeRequest("/api/v1/agents/a1/chat", "POST", async () => {
      expect(runtimeRequestUnavailable("/api/v1/agents/a1/chat", "POST")).toBe(
        false,
      );
      expect(runtimeIsReady()).toBe(true);
      expect(() => assertRuntimeOwner()).not.toThrow();
      // Local daemon check still fails on web node!
      expect(() => assertLocalRuntimeDaemon()).toThrow(RuntimeUnavailableError);
    });
  });

  it("rejects TOOLPLANE_PROCESS_ROLE=web at startup unless experimental opt-in is set", async () => {
    vi.stubEnv("TOOLPLANE_PROCESS_ROLE", "web");
    vi.stubEnv("TOOLPLANE_ALLOW_EXPERIMENTAL_WEB_ROLE", "");
    expect(() => assertSupportedProcessRole()).toThrow(/experimental/i);
    const { registerNode } = await import("@/instrumentation.node");
    await expect(registerNode()).rejects.toThrow(/experimental/i);

    vi.stubEnv("TOOLPLANE_ALLOW_EXPERIMENTAL_WEB_ROLE", "1");
    expect(assertSupportedProcessRole()).toBe("web");
    await expect(registerNode()).resolves.toBeUndefined();
  });

  it("skips startRuntimeOwner in instrumentation.node.ts when role is web", async () => {
    vi.resetModules();
    const startOwnerSpy = vi.fn().mockResolvedValue(undefined);
    vi.doMock("@/lib/runtime/owner", () => ({
      startRuntimeOwner: startOwnerSpy,
    }));

    vi.stubEnv("TOOLPLANE_PROCESS_ROLE", "web");
    vi.stubEnv("TOOLPLANE_ALLOW_EXPERIMENTAL_WEB_ROLE", "1");
    const { registerNode } = await import("@/instrumentation.node");
    await registerNode();
    expect(startOwnerSpy).not.toHaveBeenCalled();

    vi.stubEnv("TOOLPLANE_PROCESS_ROLE", "all");
    await registerNode();
    expect(startOwnerSpy).toHaveBeenCalledTimes(1);
    vi.doUnmock("@/lib/runtime/owner");
    vi.resetModules();
  });

  it("validates HMAC headers for daemon RPC and rejects tampering/replay", () => {
    const now = 1_700_000_000_000;
    const headers = buildDaemonAuthHeaders({
      method: "POST",
      path: "/rpc",
      body: '{"method":"daemon.health"}',
      timestampMs: now,
      secret: "super-secret",
    });

    expect(
      verifyDaemonAuthHeaders({
        method: "POST",
        path: "/rpc",
        body: '{"method":"daemon.health"}',
        authHeader: headers["x-toolplane-daemon-auth"],
        tsHeader: headers["x-toolplane-daemon-ts"],
        nowMs: now + 5_000,
        secret: "super-secret",
      }),
    ).toBe(true);

    // Tampered body rejected
    expect(
      verifyDaemonAuthHeaders({
        method: "POST",
        path: "/rpc",
        body: '{"method":"daemon.drain"}',
        authHeader: headers["x-toolplane-daemon-auth"],
        tsHeader: headers["x-toolplane-daemon-ts"],
        nowMs: now + 5_000,
        secret: "super-secret",
      }),
    ).toBe(false);

    // Expired timestamp (>60s) rejected
    expect(
      verifyDaemonAuthHeaders({
        method: "POST",
        path: "/rpc",
        body: '{"method":"daemon.health"}',
        authHeader: headers["x-toolplane-daemon-auth"],
        tsHeader: headers["x-toolplane-daemon-ts"],
        nowMs: now + 120_000,
        secret: "super-secret",
      }),
    ).toBe(false);
  });

  it("serves daemon /health, /ready, and HMAC-authenticated /rpc", async () => {
    const secret = "daemon-test-secret";
    ownership.status = "ready";
    const handle = await createDaemonControlServer({
      host: "127.0.0.1",
      port: 0,
      authSecret: secret,
    });
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    try {
      const readyRes = await fetch(`${baseUrl}/ready`);
      expect(readyRes.status).toBe(200);
      expect(await readyRes.json()).toMatchObject({ ready: true });

      const unauthRpc = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method: "daemon.health" }),
      });
      expect(unauthRpc.status).toBe(401);

      const rpcBody = JSON.stringify({ method: "daemon.health", params: {} });
      const authHeaders = buildDaemonAuthHeaders({
        method: "POST",
        path: "/rpc",
        body: rpcBody,
        secret,
      });
      const authRpc = await fetch(`${baseUrl}/rpc`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...authHeaders,
        },
        body: rpcBody,
      });
      expect(authRpc.status).toBe(200);
      expect(await authRpc.json()).toMatchObject({
        ok: true,
        result: { ready: true, status: "ready" },
      });

      const gwBody = JSON.stringify({
        deploymentId: "dep_missing",
        method: "POST",
        pathSuffix: "",
        headers: { "content-type": "application/json" },
        body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
      });
      const gwHeaders = buildDaemonAuthHeaders({
        method: "POST",
        path: "/rpc/mcp-gateway",
        body: gwBody,
        secret,
      });
      const gwRes = await fetch(`${baseUrl}/rpc/mcp-gateway`, {
        method: "POST",
        headers: { "content-type": "application/json", ...gwHeaders },
        body: gwBody,
      });
      expect(gwRes.status).toBe(503);
      expect(await gwRes.json()).toMatchObject({
        ok: false,
        code: "DEPLOYMENT_NOT_RUNNING",
      });
    } finally {
      await handle.close();
    }
  });

  it("runs orphan recovery respecting TOOLPLANE_REAP_ORPHAN_CONTAINERS and grace period", async () => {
    const removed: string[] = [];
    const now = 1_700_000_000_000;
    const deps = {
      sweepStaleNodes: vi.fn().mockResolvedValue(2),
      reapProcesses: vi.fn().mockResolvedValue(undefined),
      listOrphanedSandboxes: vi.fn().mockResolvedValue([
        { sandboxId: "sb_old_stopped", running: false },
        { sandboxId: "sb_young_stopped", running: false },
        { sandboxId: "sb_running", running: true },
      ]),
      listInstanceContainersForReap: vi.fn().mockResolvedValue([
        {
          containerId: "c_old",
          sandboxId: "sb_old_stopped",
          running: false,
          createdAtMs: now - 20 * 60_000,
        },
        {
          containerId: "c_young",
          sandboxId: "sb_young_stopped",
          running: false,
          createdAtMs: now - 60_000,
        },
        {
          containerId: "c_running",
          sandboxId: "sb_running",
          running: true,
          createdAtMs: now - 20 * 60_000,
        },
      ]),
      removeContainer: vi.fn(async (id: string) => {
        removed.push(id);
      }),
      nowMs: () => now,
    };

    const reportOnly = await runOrphanRecoveryPass({
      reapContainers: false,
      deps,
    });
    expect(reportOnly).toEqual({
      staleNodesMarkedOffline: 2,
      orphanedProcessesReaped: true,
      orphanedSandboxesDetected: 3,
      orphanedContainersReaped: 0,
    });
    expect(removed).toEqual([]);

    const reaped = await runOrphanRecoveryPass({
      reapContainers: true,
      graceMs: 10 * 60_000,
      deps,
    });
    expect(reaped.orphanedContainersReaped).toBe(1);
    expect(removed).toEqual(["c_old"]);
  });

  it("forwards kickWorkCoordinator, wakeAgentWorker, and supervisor mutations via daemonRpc in web role", async () => {
    vi.stubEnv("TOOLPLANE_TEST_RUNTIME_OWNER", "1");
    vi.stubEnv("TOOLPLANE_PROCESS_ROLE", "web");
    setWebRuntimeAvailabilityCache({
      ready: true,
      checkedAt: Date.now(),
      nodeId: "rt-node-1",
      endpointUrl: "http://127.0.0.1:3001",
    });

    const workKickSpy = vi.fn().mockResolvedValue({ kicked: true });
    const a2aKickSpy = vi.fn().mockResolvedValue({ kicked: true });
    const stopSpy = vi.fn().mockResolvedValue({ stopped: true });
    vi.doMock("@/lib/runtime/daemon-client", () => ({
      daemonRpc: {
        workKick: workKickSpy,
        a2aKick: a2aKickSpy,
        deploymentStop: stopSpy,
      },
    }));

    const { kickWorkCoordinator, startWorkCoordinator } = await import(
      "@/lib/work/coordinator"
    );
    const { wakeAgentWorker, startAgentWorker } = await import(
      "@/lib/agents/execution/worker"
    );
    const { stopProcess } = await import("@/lib/process/supervisor");

    kickWorkCoordinator();
    wakeAgentWorker();
    await stopProcess("dep_123");

    await vi.waitFor(() => {
      expect(workKickSpy).toHaveBeenCalledTimes(1);
      expect(a2aKickSpy).toHaveBeenCalledTimes(1);
      expect(stopSpy).toHaveBeenCalledWith("dep_123");
    });

    await expect(startWorkCoordinator()).rejects.toThrow(
      RuntimeUnavailableError,
    );
    await expect(startAgentWorker()).rejects.toThrow(RuntimeUnavailableError);
    vi.doUnmock("@/lib/runtime/daemon-client");
  });
});
