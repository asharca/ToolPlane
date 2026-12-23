// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Task, TaskState } from "@a2a-js/sdk";
import type { A2ATask } from "@prisma/client";
import { assertDefined } from "../assert-defined";
const state = vi.hoisted(() => ({
  rows: new Map<string, A2ATask>(),
  owner: true,
  closing: false,
  messages: new Map<string, string>(),
  release: vi.fn(),
  claim: vi.fn(),
  interrupt: vi.fn(),
  finish: vi.fn(),
  releaseClaim: vi.fn(),
  find: vi.fn(),
  assigned: vi.fn(),
  live: vi.fn(),
  target: vi.fn(),
  localWaits: vi.fn(),
  remoteWaits: vi.fn(),
  log: vi.fn(),
  execute: vi.fn(),
  admit: vi.fn(),
  stageFiles: vi.fn(),
  recordEpisode: vi.fn(),
  tickEvolutionJobs: vi.fn(),
  deferFiles: vi.fn(),
  feedback: vi.fn(),
}));
vi.mock("@/lib/agents/agent-execution-gate", () => ({
  AgentExecutionBusyError: class AgentExecutionBusyError extends Error {},
  withAgentExecutionLease: state.admit,
}));
// Evolution persistence and scheduling are separate from worker admission.
vi.mock("@/lib/agents/evolution/service", () => ({
  recordEpisode: state.recordEpisode,
}));
vi.mock("@/lib/agents/evolution/jobs", () => ({
  tickEvolutionJobs: state.tickEvolutionJobs,
}));
vi.mock("@/lib/a2a/local-sandbox", () => ({
  localTaskSandbox: () => state.target(),
}));
vi.mock("@/lib/agents/conversation-sandbox", () => ({
  deleteAgentContextSandbox: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  db: {
    a2ATask: {
      findUnique: vi.fn(async ({ where }) => state.rows.get(where.id) ?? null),
      findMany: state.find,
      updateMany: vi.fn(async ({ where, data }) => {
        const row = state.rows.get(where.id);
        if (!row || row.leaseToken !== where.leaseToken) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
      update: vi.fn(async ({ where, data }) => {
        const row = state.rows.get(where.id);
        if (row) Object.assign(row, data);
        return row;
      }),
    },
    agentSandbox: { findMany: state.assigned },
    a2AContext: { findMany: vi.fn(async () => []), deleteMany: vi.fn() },
    $transaction: vi.fn(async (operation) =>
      operation({
        $queryRaw: vi.fn(async () => []),
        agentUsage: {
          findUnique: vi.fn(async () => null),
          upsert: vi.fn(async ({ create }) => create),
        },
        agent: {
          findUniqueOrThrow: vi.fn(async () => ({ monthlyBudgetMicros: null })),
        },
      }),
    ),
  },
}));
vi.mock("@/lib/a2a/store", () => ({
  claimTask: state.claim,
  finishTask: state.finish,
  interruptTask: state.interrupt,
  releasePiHarnessClaim: state.releaseClaim,
  deferTaskFileStaging: state.deferFiles,
  recordTaskExecutionStage: vi.fn(),
}));
vi.mock("@/lib/runtime/ownership-state", () => ({
  assertRuntimeOwner: () => {
    if (!state.owner) throw new Error("not owner");
  },
  assertLocalRuntimeDaemon: () => {
    if (!state.owner) throw new Error("not owner");
  },
  assertRuntimeOwnerAsync: async () => {
    if (!state.owner) throw new Error("not owner");
  },
  runtimeCanOperate: () => state.owner,
  runtimeAbortSignal: () => undefined,
  trackRuntimeOperation: (run: () => Promise<unknown>) => run(),
}));
vi.mock("@/lib/workspace/operation-gate", () => ({
  beginWorkspaceOperation: () => (state.closing ? null : state.release),
}));
vi.mock("@/lib/a2a/principal", () => ({
  assertLiveGrant: state.live,
  isLocalGrant: (grant: { kind?: string }) => grant.kind === "local",
  isRemoteGrant: (grant: { kind?: string }) => grant.kind === "remote",
  isWorkspaceGrant: (grant: { kind?: string }) =>
    grant.kind === "local" || grant.kind === "remote",
}));
vi.mock("@/lib/a2a/local-policy", () => ({ localTarget: state.target }));
vi.mock("@/lib/a2a/local-continuation", () => ({
  reconcileLocalWaits: state.localWaits,
}));
vi.mock("@/lib/a2a/remote-executor", () => ({
  reconcileRemoteTasks: state.remoteWaits,
}));
vi.mock("@/lib/agents/execution/executor", () => ({
  executeTask: state.execute,
}));
vi.mock("@/lib/agents/pi-harness", () => ({
  PiRuntimeInterruptedError: class PiRuntimeInterruptedError extends Error {},
}));
vi.mock("@/lib/observability/system", () => ({ logSystemEvent: state.log }));
vi.mock("@/lib/feedback/service", () => ({
  recordSystemFailureFeedback: state.feedback,
}));
vi.mock("@/lib/observability/a2a-log", () => ({
  recordA2AEvent: vi.fn(),
  taskStateName: (name: string) => name,
}));
vi.mock("@/lib/a2a/files", () => ({ cleanupTaskFiles: vi.fn(async () => 0) }));
vi.mock("@/lib/attachments/uploads", () => ({
  cleanupAttachmentUploads: vi.fn(async () => undefined),
}));
vi.mock("@/lib/a2a/task-files", () => ({
  stageTaskFileTransfers: state.stageFiles,
}));
import { db } from "@/lib/db";
import { A2AQuotaError } from "@/lib/a2a/quotas";
import { A2A_LIMITS } from "@/lib/a2a/model";
import { PiRuntimeInterruptedError } from "@/lib/agents/pi-harness";
import { AgentExecutionBusyError } from "@/lib/agents/agent-execution-gate";
import {
  executeAgentTask,
  startAgentWorker,
  stopAgentWorker,
  tickAgentWorker,
} from "@/lib/agents/execution/worker";
import { withSandboxExecutionLease } from "@/lib/agents/sandbox-execution-gate";

function task(
  kind = "local",
  backend = kind === "local" ? "pi-sdk" : "legacy",
  bound = false,
) {
  const row = {
    id: "task",
    contextId: "context",
    state: TaskState.TASK_STATE_SUBMITTED,
    phase: "queued",
    snapshot: Task.toJSON(
      Task.fromJSON({
        id: "task",
        contextId: "context",
        status: { state: "TASK_STATE_SUBMITTED" },
      }),
    ),
    executionBackend: backend,
    nativeOperationId: bound ? "operation" : null,
    leaseToken: "lease",
    deadlineAt: new Date(Date.now() + 60_000),
    grant: {
      kind,
      workspaceId: "workspace",
      agentId: "agent",
      agentRevisionId: "revision-1",
      sourceAgentId: "agent",
      remoteAgentId: "remote",
      ownerKey: "owner",
      ancestorTaskIds: [],
      entryPolicy: "delegation",
    },
  } as unknown as A2ATask;
  state.rows.set(row.id, row);
  return row;
}
beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  state.admit.mockImplementation((_input, run) => run());
  state.rows.clear();
  state.messages.clear();
  state.owner = true;
  state.closing = false;
  state.find.mockResolvedValue([]);
  state.assigned.mockResolvedValue([{ sandboxId: "sandbox" }]);
  state.target.mockResolvedValue({ sandboxId: "sandbox" });
  state.remoteWaits.mockResolvedValue(undefined);
  state.localWaits.mockResolvedValue(undefined);
  state.recordEpisode.mockResolvedValue(undefined);
  state.tickEvolutionJobs.mockResolvedValue(undefined);
  state.deferFiles.mockImplementation(async (id) => {
    const row = state.rows.get(id);
    if (row)
      Object.assign(row, { phase: "file-staging-failed", leaseToken: null });
  });
  state.claim.mockImplementation(async (id) => state.rows.get(id) ?? null);
  state.finish.mockImplementation(async (id, leaseToken, terminal, message) => {
    const row = state.rows.get(id);
    if (!row || row.leaseToken !== leaseToken) return undefined;
    const actual = row.cancelRequestedAt
      ? TaskState.TASK_STATE_CANCELED
      : terminal;
    const detail =
      actual === TaskState.TASK_STATE_CANCELED ? undefined : message;
    Object.assign(row, { state: actual, leaseToken: null });
    if (detail !== undefined) state.messages.set(id, detail);
    return { state: actual, detail };
  });
  state.interrupt.mockImplementation(async (id, message) => {
    const row = state.rows.get(id);
    if (row) {
      Object.assign(row, { state: TaskState.TASK_STATE_FAILED });
      state.messages.set(id, message);
    }
  });
  state.releaseClaim.mockImplementation(async (id, leaseToken) => {
    const row = state.rows.get(id);
    if (row?.leaseToken === leaseToken)
      Object.assign(assertDefined(row), {
        leaseToken: null,
        phase: "resumable",
      });
  });
  await startAgentWorker();
  vi.clearAllTimers();
});
afterEach(() => {
  stopAgentWorker();
  vi.useRealTimers();
});

describe("A2A worker admission and recovery boundaries", () => {
  it("does not admit an executor while input file reception is pending or failed", async () => {
    const row = task();
    row.phase = "file-receiving";
    state.stageFiles.mockResolvedValue(false);
    const executor = vi.fn();
    await executeAgentTask(row.id, executor);
    expect(state.claim).not.toHaveBeenCalled();
    expect(executor).not.toHaveBeenCalled();
    row.phase = "file-transfer-failed";
    await executeAgentTask(row.id, executor);
    expect(executor).not.toHaveBeenCalled();
  });
  it("keeps sandbox file preparation failure nonterminal without replaying the model", async () => {
    const row = task();
    const executor = vi.fn(async () => {
      throw Object.assign(new Error("sandbox file copy failed"), {
        code: "A2A_SANDBOX_FILE_STAGING_FAILED",
      });
    });
    await executeAgentTask(row.id, executor);
    expect(state.finish).not.toHaveBeenCalled();
    expect(state.interrupt).not.toHaveBeenCalled();
    expect(row.phase).toBe("file-staging-failed");
    await executeAgentTask(row.id, executor);
    expect(executor).toHaveBeenCalledOnce();
  });
  it("keeps remote observations pooled without capping local SDK sandboxes", async () => {
    const released = Promise.withResolvers<void>();
    const running: Promise<void>[] = [];
    function row(id: string, kind: string) {
      const value = task(kind);
      state.rows.delete(value.id);
      value.id = id;
      state.rows.set(id, value);
      return value;
    }
    try {
      for (let index = 0; index < A2A_LIMITS.workerConcurrency; index++) {
        const held = row(`pooled-${index}`, "remote");
        const entered = Promise.withResolvers<void>();
        const execution = executeAgentTask(held.id, async () => {
          entered.resolve();
          await released.promise;
          return { state: TaskState.TASK_STATE_COMPLETED };
        });
        running.push(execution);
        await Promise.race([
          entered.promise,
          execution.then(() => {
            throw new Error("Expected available pooled capacity");
          }),
        ]);
      }
      const queued = row("pooled-waiting", "remote");
      const result = { state: TaskState.TASK_STATE_COMPLETED };
      await executeAgentTask(queued.id, async () => result);
      expect(queued.state).toBe(TaskState.TASK_STATE_SUBMITTED);
      const local = row("local-running", "local");
      await executeAgentTask(local.id, async () => result);
      expect(local.state).toBe(TaskState.TASK_STATE_COMPLETED);
      released.resolve();
      await Promise.all(running);
      await executeAgentTask(queued.id, async () => result);
      expect(queued.state).toBe(TaskState.TASK_STATE_COMPLETED);
    } finally {
      released.resolve();
      await Promise.all(running);
    }
  });
  it.each([false, true])(
    "keeps full-capacity tasks unclaimed and resumes after admission (child=%s)",
    async (child) => {
      const row = task();
      row.leaseToken = null;
      row.grant = {
        ...(row.grant as object),
        ancestorTaskIds: child ? ["parent"] : [],
      };
      state.admit.mockRejectedValue(new AgentExecutionBusyError());
      await executeAgentTask(row.id);
      expect(row).toMatchObject({
        state: TaskState.TASK_STATE_SUBMITTED,
        phase: "queued",
        leaseToken: null,
      });
      expect(state.claim).not.toHaveBeenCalled();
      expect(state.target).not.toHaveBeenCalled();
      expect(state.execute).not.toHaveBeenCalled();
      expect(state.finish).not.toHaveBeenCalled();
      expect(state.interrupt).not.toHaveBeenCalled();
      expect(state.releaseClaim).not.toHaveBeenCalled();
      expect(state.release).not.toHaveBeenCalled();

      state.admit.mockImplementation((_input, run) => run());
      state.claim.mockImplementationOnce(async () => {
        row.leaseToken = "resumed-lease";
        return row;
      });
      state.execute.mockResolvedValue({
        state: TaskState.TASK_STATE_COMPLETED,
      });
      await executeAgentTask(row.id);
      expect(state.claim).toHaveBeenCalledExactlyOnceWith(row.id);
      expect(state.execute).toHaveBeenCalledOnce();
      expect(state.finish).toHaveBeenCalledWith(
        row.id,
        "resumed-lease",
        TaskState.TASK_STATE_COMPLETED,
        undefined,
        undefined,
        undefined,
      );
      expect(row).toMatchObject({
        state: TaskState.TASK_STATE_COMPLETED,
        leaseToken: null,
      });
      expect(state.release).toHaveBeenCalledOnce();
    },
  );
  it("does not execute duplicate concurrent claims or operate after owner loss", async () => {
    task();
    const ready = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    const executor = vi.fn(async () => {
      ready.resolve();
      await done.promise;
      return { state: TaskState.TASK_STATE_COMPLETED };
    });
    const first = executeAgentTask("task", executor);
    await ready.promise;
    await executeAgentTask("task", executor);
    expect(executor).toHaveBeenCalledOnce();
    done.resolve();
    await first;
    state.owner = false;
    await executeAgentTask("task", executor);
    expect(executor).toHaveBeenCalledOnce();
  });

  it.each(["pi-sdk", "pi-harness"])(
    "quota exhaustion does not replay a %s operation",
    async (backend) => {
      const row = task("local", backend, backend === "pi-harness");
      state.claim.mockRejectedValue(new A2AQuotaError());
      if (backend === "pi-harness")
        await expect(executeAgentTask(row.id)).rejects.toBeInstanceOf(
          A2AQuotaError,
        );
      else {
        await executeAgentTask(row.id);
        expect(row.state).toBe(TaskState.TASK_STATE_FAILED);
      }
      expect(state.execute).not.toHaveBeenCalled();
    },
  );

  it.each(["remote", "local"])(
    "settles unavailable execution for a %s target without disclosing errors",
    async (kind) => {
      const row = task(kind);
      await executeAgentTask(row.id, async () => {
        throw new Error("credential=secret");
      });
      expect(row.state).toBe(TaskState.TASK_STATE_FAILED);
      expect(state.messages.get(row.id)).not.toContain("secret");
      expect(
        kind === "remote" ? state.interrupt : state.finish,
      ).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    "allows deferred observations only for remote targets (remote=%s)",
    async (remote) => {
      const row = task(remote ? "remote" : "local");
      await executeAgentTask(row.id, async () => ({
        state: TaskState.TASK_STATE_WORKING,
        deferred: true,
      }));
      expect(row.state).toBe(
        remote ? TaskState.TASK_STATE_SUBMITTED : TaskState.TASK_STATE_FAILED,
      );
      expect(state.release).toHaveBeenCalledOnce();
    },
  );

  it.each([TaskState.TASK_STATE_WORKING, TaskState.TASK_STATE_CANCELED])(
    "rejects invalid SDK terminal state %s",
    async (terminal) => {
      const row = task();
      await executeAgentTask(row.id, async () => ({ state: terminal }));
      expect(row.state).toBe(TaskState.TASK_STATE_FAILED);
    },
  );

  it.each([
    "PI_SESSION_MISSING: secret prompt",
    "PI_MODEL_UNAVAILABLE",
    "unexpected secret",
    17,
  ])(
    "sanitizes retired drain failure %# to fixed error codes",
    async (message) => {
      const row = task("local", "pi-harness", true);
      await executeAgentTask(row.id, async () => {
        throw typeof message === "string" ? new Error(message) : message;
      });
      expect(row.state).toBe(TaskState.TASK_STATE_FAILED);
      expect(state.messages.get(row.id)).toMatch(
        /^(PI_SESSION_MISSING|PI_MODEL_UNAVAILABLE|PI_EXECUTION_FAILED):/,
      );
      expect(state.messages.get(row.id)).not.toContain("secret");
      expect(state.finish.mock.calls[0][5]).toEqual({
        nativeOperationId: "operation",
      });
    },
  );
  it.each([
    [new A2AQuotaError(), "PI_STORAGE_QUOTA_EXCEEDED"],
    [
      new Error("PI_OUTPUT_TRUNCATED: model stopped at its output limit"),
      "PI_OUTPUT_TRUNCATED",
    ],
    [
      new Error("PI_SDK_MODEL_FAILED: HTTP_503"),
      "PI_SDK_MODEL_FAILED: HTTP_503",
    ],
    [
      new Error("PI_SDK_MODEL_FAILED: GATEWAY_ERROR"),
      "PI_SDK_MODEL_FAILED: GATEWAY_ERROR",
    ],
  ])("preserves bounded native failure code %s", async (error, code) => {
    const row = task("local", "pi-harness", true);
    await executeAgentTask(row.id, async () => {
      throw error;
    });
    expect(row.state).toBe(TaskState.TASK_STATE_FAILED);
    expect(state.messages.get(row.id)).toMatch(new RegExp(`^${code}[:.]`));
  });

  it("releases an interrupted retired bound-operation drain without recording task failure", async () => {
    const row = task("local", "pi-harness", true);
    await executeAgentTask(row.id, async () => {
      throw new PiRuntimeInterruptedError("owner lost");
    });
    expect(row).toMatchObject({
      phase: "resumable",
      leaseToken: null,
      state: TaskState.TASK_STATE_SUBMITTED,
    });
    expect(state.finish).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "recovers a bound operation when sandbox assignment changes (bound=%s)",
    async (bound) => {
      const row = task("local", "pi-harness", bound);
      state.assigned.mockResolvedValue([]);
      state.target.mockRejectedValue(new Error("private provider error"));
      if (bound) {
        await expect(executeAgentTask(row.id)).rejects.toBeInstanceOf(
          PiRuntimeInterruptedError,
        );
        expect(row.state).toBe(TaskState.TASK_STATE_SUBMITTED);
        expect(state.finish).not.toHaveBeenCalled();
        expect(state.claim).not.toHaveBeenCalled();
      } else {
        await executeAgentTask(row.id);
        expect(row.state).toBe(TaskState.TASK_STATE_FAILED);
        expect(state.messages.get(row.id)).toMatch(/^PI_TARGET_UNAVAILABLE:/);
      }
      expect(state.execute).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "keeps sandbox-busy tasks unclaimed and resumes after release (child=%s)",
    async (child) => {
      const row = task();
      row.leaseToken = null;
      if (child)
        row.grant = {
          ...(row.grant as object),
          ancestorTaskIds: ["parent"],
        };
      await withSandboxExecutionLease("sandbox", () =>
        executeAgentTask(row.id),
      );
      expect(row).toMatchObject({
        state: TaskState.TASK_STATE_SUBMITTED,
        phase: "queued",
        leaseToken: null,
      });
      expect(state.execute).not.toHaveBeenCalled();
      expect(state.claim).not.toHaveBeenCalled();
      expect(state.finish).not.toHaveBeenCalled();
      expect(state.interrupt).not.toHaveBeenCalled();
      expect(state.releaseClaim).not.toHaveBeenCalled();
      expect(state.release).not.toHaveBeenCalled();

      state.claim.mockImplementationOnce(async () => {
        row.leaseToken = "resumed-lease";
        return row;
      });
      state.execute.mockResolvedValue({
        state: TaskState.TASK_STATE_COMPLETED,
      });
      await executeAgentTask(row.id);
      expect(state.claim).toHaveBeenCalledExactlyOnceWith(row.id);
      expect(state.execute).toHaveBeenCalledOnce();
      expect(row).toMatchObject({
        state: TaskState.TASK_STATE_COMPLETED,
        leaseToken: null,
      });
      expect(state.release).toHaveBeenCalledOnce();
    },
  );

  it("aborts legacy work when its claim changes and clears watchdogs", async () => {
    const row = task();
    const ready = Promise.withResolvers<void>();
    const executor = vi.fn(async (_row, signal: AbortSignal) => {
      ready.resolve();
      const stopped = Promise.withResolvers<void>();
      signal.addEventListener("abort", () => stopped.resolve(), { once: true });
      await stopped.promise;
      signal.throwIfAborted();
      return { state: TaskState.TASK_STATE_COMPLETED };
    });
    const operation = executeAgentTask(row.id, executor);
    await ready.promise;
    state.rows.delete(row.id);
    await vi.advanceTimersByTimeAsync(1_000);
    await operation;
    expect(state.finish).toHaveBeenCalledWith(
      "task",
      "lease",
      TaskState.TASK_STATE_FAILED,
      expect.stringContaining("No automatic replay"),
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("expires unstarted tasks, isolates remote observation failures and prunes only inactive contexts", async () => {
    const row = task();
    state.find.mockResolvedValueOnce([{ id: row.id }]).mockResolvedValue([]);
    state.remoteWaits.mockRejectedValue(new Error("private network error"));
    vi.mocked(db.a2AContext.findMany).mockResolvedValueOnce([
      { id: "expired-context" },
    ] as never);
    await tickAgentWorker();
    expect(row.state).toBe(TaskState.TASK_STATE_FAILED);
    expect(state.log).toHaveBeenCalledWith(
      "a2a.remote.reconcile_failed",
      expect.objectContaining({ domain: "a2a", error: expect.any(Error) }),
    );
    expect(db.a2AContext.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { in: ["expired-context"] } }),
      }),
    );
    const calls = vi.mocked(db.a2AContext.findMany).mock.calls.length;
    await tickAgentWorker();
    expect(db.a2AContext.findMany).toHaveBeenCalledTimes(calls);
  });

  it("does not log execution failure or record feedback when a cancelled task aborts", async () => {
    const row = task();
    await executeAgentTask(row.id, async () => {
      row.cancelRequestedAt = new Date();
      throw new Error("AbortError");
    });
    expect(row.state).toBe(TaskState.TASK_STATE_CANCELED);
    expect(state.messages.get(row.id)).toBeUndefined();
    expect(state.feedback).not.toHaveBeenCalled();
    expect(state.log).not.toHaveBeenCalledWith(
      "agent.task.execution_failed",
      expect.anything(),
    );
  });

  it("logs safe unmapped PI_EXECUTION_FAILED diagnostics but skips redundant log for mapped failures", async () => {
    const unmapped = task();
    const dbErr = Object.assign(new Error("credential=secret"), {
      code: "P2022",
    });
    await executeAgentTask(unmapped.id, async () => {
      throw dbErr;
    });
    expect(unmapped.state).toBe(TaskState.TASK_STATE_FAILED);
    expect(state.log).toHaveBeenCalledWith("agent.task.execution_failed", {
      domain: "agent",
      workspaceId: "workspace",
      agentId: "agent",
      taskId: unmapped.id,
      errorCode: "P2022",
      error: dbErr,
    });
    expect(state.feedback).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        code: "PI_EXECUTION_FAILED",
        taskId: unmapped.id,
      }),
    );

    state.log.mockClear();
    state.feedback.mockClear();
    const mapped = task();
    await executeAgentTask(mapped.id, async () => {
      throw new Error("PI_SDK_MODEL_FAILED: HTTP_503");
    });
    expect(mapped.state).toBe(TaskState.TASK_STATE_FAILED);
    expect(state.log).not.toHaveBeenCalledWith(
      "agent.task.execution_failed",
      expect.anything(),
    );
    expect(state.feedback).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        code: "PI_SDK_MODEL_FAILED",
        reason: "HTTP_503",
        taskId: mapped.id,
      }),
    );
  });
});
