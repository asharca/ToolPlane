// @vitest-environment node
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  failContainer: null as string | null,
  psOutput: "",
  rmResponses: new Map<string, Array<{ code: number; stderr?: string }>>(),
}));

vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));

import {
  removeDockerSandboxRuntimeStrict,
  sandboxContainerName,
  sandboxSyncContainerName,
} from "@/lib/sandboxes/runtime";

describe("strict Docker sandbox cleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.failContainer = null;
    mocks.psOutput = "";
    mocks.rmResponses.clear();
    mocks.spawn.mockImplementation((_command: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: vi.fn(),
      });
      queueMicrotask(() => {
        if (args[0] === "ps") {
          if (mocks.psOutput)
            child.stdout.emit("data", Buffer.from(mocks.psOutput));
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
          return;
        }
        const target = args[0] === "rm" ? args.at(-1) : undefined;
        const queued = target
          ? mocks.rmResponses.get(target)?.shift()
          : undefined;
        if (queued) {
          if (queued.stderr)
            child.stderr.emit("data", Buffer.from(queued.stderr));
          child.emit("exit", queued.code, null);
          child.emit("close", queued.code, null);
          return;
        }
        const failed =
          mocks.failContainer !== null && args.includes(mocks.failContainer);
        if (failed) child.stderr.emit("data", Buffer.from("cleanup denied"));
        child.emit("exit", failed ? 1 : 0, null);
        child.emit("close", failed ? 1 : 0, null);
      });
      return child;
    });
  });

  it("removes all volume consumers before deleting the volume", async () => {
    await removeDockerSandboxRuntimeStrict("sandbox-1", "volume-1");

    const operations = mocks.spawn.mock.calls.map(
      ([, args]) => args as string[],
    );
    const volumeRemoval = operations.findIndex((args) =>
      args.includes("volume-1"),
    );
    expect(volumeRemoval).toBeGreaterThan(-1);
    for (const container of [
      sandboxContainerName("sandbox-1"),
      sandboxSyncContainerName("sandbox-1"),
    ]) {
      const containerRemoval = operations.findIndex((args) =>
        args.includes(container),
      );
      expect(containerRemoval).toBeGreaterThan(-1);
      expect(containerRemoval).toBeLessThan(volumeRemoval);
    }
  });

  it.each([
    sandboxContainerName("sandbox-1"),
    sandboxSyncContainerName("sandbox-1"),
  ])(
    "preserves the volume if consumer cleanup fails for %s",
    async (container) => {
      mocks.failContainer = container;
      await expect(
        removeDockerSandboxRuntimeStrict("sandbox-1", "volume-1"),
      ).rejects.toThrow("cleanup denied");
      expect(
        mocks.spawn.mock.calls.some(([, args]) =>
          (args as string[]).includes("volume-1"),
        ),
      ).toBe(false);
    },
  );

  it("removes labeled and legacy session-mcp containers before deleting the volume and ignores unrelated containers", async () => {
    const legacyName = `toolplane-mcp-session-mcp-${"a".repeat(64)}`;
    const labeledName = "toolplane-mcp-companion-1";
    const unrelatedName = "unrelated-container";
    mocks.psOutput = [
      `id-legacy\t/${legacyName}\t`,
      `id-labeled\t/${labeledName}\tsandbox-1`,
      `id-other\t/${unrelatedName}\tother-sandbox`,
    ].join("\n");

    await removeDockerSandboxRuntimeStrict("sandbox-1", "volume-1");

    const operations = mocks.spawn.mock.calls.map(
      ([, args]) => args as string[],
    );
    const volumeRemoval = operations.findIndex(
      (args) => args[0] === "volume" && args.includes("volume-1"),
    );
    expect(volumeRemoval).toBeGreaterThan(-1);
    for (const container of [legacyName, labeledName]) {
      const containerRemoval = operations.findIndex(
        (args) => args[0] === "rm" && args.includes(container),
      );
      expect(containerRemoval).toBeGreaterThan(-1);
      expect(containerRemoval).toBeLessThan(volumeRemoval);
    }
    expect(operations.some((args) => args.includes(unrelatedName))).toBe(false);
  });

  it("preserves the volume if removing an attached session-mcp container fails", async () => {
    const legacyName = `toolplane-mcp-session-mcp-${"b".repeat(64)}`;
    mocks.psOutput = `id-legacy\t/${legacyName}\t\n`;
    mocks.failContainer = legacyName;

    await expect(
      removeDockerSandboxRuntimeStrict("sandbox-1", "volume-1"),
    ).rejects.toThrow("cleanup denied");
    expect(
      mocks.spawn.mock.calls.some(
        ([, args]) => (args as string[])[0] === "volume",
      ),
    ).toBe(false);
  });

  it("retries when docker reports session-mcp container removal is already in progress", async () => {
    const legacyName = `toolplane-mcp-session-mcp-${"c".repeat(64)}`;
    mocks.psOutput = `id-legacy\t/${legacyName}\t\n`;
    mocks.rmResponses.set(legacyName, [
      {
        code: 1,
        stderr: `Error response from daemon: removal of container ${legacyName} is already in progress`,
      },
      { code: 0 },
    ]);

    await removeDockerSandboxRuntimeStrict("sandbox-1", "volume-1");

    const rmAttempts = mocks.spawn.mock.calls.filter(
      ([, args]) =>
        (args as string[])[0] === "rm" &&
        (args as string[]).includes(legacyName),
    );
    expect(rmAttempts).toHaveLength(2);
    expect(
      mocks.spawn.mock.calls.some(
        ([, args]) =>
          (args as string[])[0] === "volume" &&
          (args as string[]).includes("volume-1"),
      ),
    ).toBe(true);
  });
});
