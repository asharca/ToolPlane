import { describe, expect, it, vi } from "vitest";
import { closeWorkspaceOperations } from "@/lib/workspace/operation-gate";
import {
  runMcpDeploymentCall,
  runMcpDeploymentOperation,
} from "@/lib/workspace/mcp-operation";

describe("MCP deployment operation queue", () => {
  it("serializes operations for one deployment", async () => {
    const workspaceId = `mcp-operation-workspace-${Date.now()}`;
    const deploymentId = `mcp-operation-deployment-${Date.now()}`;
    const events: string[] = [];
    let releaseFirst!: () => void;

    const first = runMcpDeploymentOperation(
      workspaceId,
      deploymentId,
      async () => {
        events.push("first:start");
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        events.push("first:end");
      },
    );
    await vi.waitFor(() => expect(events).toEqual(["first:start"]));

    const second = runMcpDeploymentOperation(
      workspaceId,
      deploymentId,
      async () => {
        events.push("second");
      },
    );
    await Promise.resolve();
    expect(events).toEqual(["first:start"]);

    releaseFirst();
    await Promise.all([first, second]);
    expect(events).toEqual(["first:start", "first:end", "second"]);
  });

  it("runs calls side by side but never under a configuration write", async () => {
    const workspaceId = `mcp-call-workspace-${Date.now()}`;
    const deploymentId = `mcp-call-deployment-${Date.now()}`;
    const events: string[] = [];
    const slow = Promise.withResolvers<void>();
    const call = (name: string, until?: Promise<void>) =>
      runMcpDeploymentCall(
        workspaceId,
        deploymentId,
        async () => events.push(`${name}:prepare`),
        async () => {
          events.push(`${name}:call`);
          await until;
          events.push(`${name}:end`);
        },
      );

    const first = call("slow", slow.promise);
    await call("fast");
    expect(events).toEqual([
      "slow:prepare",
      "slow:call",
      "fast:prepare",
      "fast:call",
      "fast:end",
    ]);

    events.length = 0;
    const write = runMcpDeploymentOperation(
      workspaceId,
      deploymentId,
      async () => {
        events.push("write");
      },
    );
    const later = call("later");
    // Another deployment's full round trip leaves these two still waiting.
    await runMcpDeploymentCall(
      workspaceId,
      `${deploymentId}-other`,
      async () => undefined,
      async () => undefined,
    );
    expect(events).toEqual([]);
    slow.resolve();
    await Promise.all([first, write, later]);
    expect(events).toEqual([
      "slow:end",
      "write",
      "later:prepare",
      "later:call",
      "later:end",
    ]);
  });

  it("drains calls before a preparation replaces their connection", async () => {
    const workspaceId = `mcp-drain-workspace-${Date.now()}`;
    const deploymentId = `mcp-drain-deployment-${Date.now()}`;
    const events: string[] = [];
    const active = Promise.withResolvers<void>();
    const first = runMcpDeploymentCall(
      workspaceId,
      deploymentId,
      async () => undefined,
      async () => {
        await active.promise;
        events.push("first:end");
        throw new Error("failed call");
      },
    );
    const second = runMcpDeploymentCall(
      workspaceId,
      deploymentId,
      async (lease) => {
        await lease.drainCalls();
        events.push("replace");
      },
      async () => "ok",
    );
    active.resolve();
    await expect(first).rejects.toThrow("failed call");
    await expect(second).resolves.toEqual({ accepted: true, value: "ok" });
    expect(events).toEqual(["first:end", "replace"]);
  });

  it("releases the queue after an operation throws", async () => {
    const workspaceId = `mcp-operation-error-workspace-${Date.now()}`;
    const deploymentId = `mcp-operation-error-deployment-${Date.now()}`;
    await expect(
      runMcpDeploymentOperation(workspaceId, deploymentId, async () => {
        throw new Error("failed operation");
      }),
    ).rejects.toThrow("failed operation");

    const next = await runMcpDeploymentOperation(
      workspaceId,
      deploymentId,
      async () => "recovered",
    );
    expect(next).toEqual({ accepted: true, value: "recovered" });
  });

  it("rejects new work after workspace teardown begins", async () => {
    const workspaceId = `mcp-operation-closed-workspace-${Date.now()}`;
    await closeWorkspaceOperations(workspaceId);

    const operation = vi.fn();
    await expect(
      runMcpDeploymentOperation(
        workspaceId,
        `mcp-operation-closed-deployment-${Date.now()}`,
        operation,
      ),
    ).resolves.toEqual({ accepted: false });
    expect(operation).not.toHaveBeenCalled();
  });
});
