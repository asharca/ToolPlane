// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ user: vi.fn(), work: vi.fn() }));
vi.mock("@/lib/auth/request-user", () => ({
  resolveRequestUser: mocks.user,
  resolveRequestPrincipal: async (req: Request) => {
    const user = await mocks.user(req);
    return user ? { user, credential: "session", token: null } : null;
  },
}));
vi.mock("@/lib/work/sessions", () => ({ getWorkSessionForUser: mocks.work }));
vi.mock("@/lib/workspace/scope", () => ({
  resolveWorkspaceScope: async () => ({ id: "workspace-events" }),
}));
vi.mock("@/lib/observability/http", () => ({
  withRequestLogging: (_path: string, handler: unknown) => handler,
}));
vi.mock("@/lib/workspace/access-stream", () => ({
  workspaceAccessStream: (stream: ReadableStream<Uint8Array>) => stream,
}));
import { GET } from "@/app/api/v1/work-sessions/[workSessionId]/events/route";
import {
  finishWorkOutput,
  publishWorkActivity,
  publishWorkOutput,
  publishWorkExecutionStage,
  resetWorkMessageOutput,
  startWorkOutput,
  subscribeWorkOutput,
} from "@/lib/work/run-control";

function work(status: string, text = "") {
  return {
    workspaceId: "workspace-events",
    status,
    conversation: {
      messages: text
        ? [{ role: "assistant", parts: [{ type: "text", text }] }]
        : [],
    },
  };
}
async function open(id: string) {
  return GET(
    new Request(`http://localhost/api/v1/work-sessions/${id}/events`),
    {
      params: Promise.resolve({ workSessionId: id }),
    },
  );
}
function retained(id: string) {
  startWorkOutput(id, { startedAt: 100 });
  publishWorkOutput(id, "previous-turn");
  finishWorkOutput(id);
}

describe("Work events across consecutive turns", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.user.mockResolvedValue({ id: "user-events" });
  });

  it("keeps a queued follow-up subscribed instead of replaying the previous completion", async () => {
    const id = "events-queued-follow-up";
    retained(id);
    mocks.work.mockResolvedValue(work("queued"));
    const response = await open(id);
    const output = response.text();
    startWorkOutput(id, { startedAt: 200 });
    publishWorkOutput(id, "current-turn");
    finishWorkOutput(id);
    const text = await output;
    expect(text).toContain("event: start");
    expect(text).toContain('"startedAt":200');
    expect(text).toContain("current-turn");
    expect(text).toContain("event: done");
    expect(text).not.toContain("previous-turn");
  });

  it("returns current persisted output when completion races the initial live lookup", async () => {
    const id = "events-terminal-lookup-race";
    retained(id);
    mocks.work
      .mockResolvedValueOnce(work("running"))
      .mockResolvedValueOnce(work("idle", "persisted-current-turn"));
    const response = await open(id);
    const text = await response.text();
    expect(text).toContain("persisted-current-turn");
    expect(text).toContain("event: done");
    expect(text).not.toContain("previous-turn");
  });

  it("does not close a newly started turn when the terminal recheck resolves late", async () => {
    const id = "events-delayed-recheck";
    retained(id);
    const recheck = Promise.withResolvers<ReturnType<typeof work>>();
    mocks.work
      .mockResolvedValueOnce(work("queued"))
      .mockReturnValueOnce(recheck.promise);
    const response = await open(id);
    const output = response.text();
    startWorkOutput(id, { startedAt: 300 });
    recheck.resolve(work("idle", "stale-persisted-turn"));
    await recheck.promise;
    publishWorkOutput(id, "new-live-turn");
    finishWorkOutput(id);
    const text = await output;
    expect(text).toContain("new-live-turn");
    expect(text).toContain('"startedAt":300');
    expect(text).not.toContain("stale-persisted-turn");
  });

  it("replays only the live stage and clears it at completion and on the next turn", () => {
    const id = "events-execution-stage";
    startWorkOutput(id);
    publishWorkExecutionStage(id, "waiting-model");
    const subscription = subscribeWorkOutput(id, () => {});
    expect(subscription.snapshot.executionStage).toBe("waiting-model");
    subscription.unsubscribe();
    finishWorkOutput(id);
    publishWorkExecutionStage(id, "generating");
    const terminal = subscribeWorkOutput(id, () => {});
    expect(terminal.snapshot.executionStage).toBeUndefined();
    terminal.unsubscribe();
    startWorkOutput(id);
    const next = subscribeWorkOutput(id, () => {});
    expect(next.snapshot.executionStage).toBe("queued");
    next.unsubscribe();
    finishWorkOutput(id);
  });

  it("does not replay historical unfinished tools as live execution", async () => {
    mocks.work.mockResolvedValue({
      ...work("idle"),
      conversation: {
        messages: [
          {
            role: "assistant",
            parts: [
              {
                type: "work-tool",
                toolCallId: "interrupted",
                toolName: "bash",
                status: "running",
              },
            ],
          },
        ],
      },
    });
    const response = await open("events-historical-interruption");
    const text = await response.text();
    expect(text).toContain('"status":"cancelled"');
    expect(text).not.toContain('"status":"running"');
    expect(text).not.toContain("executionStage");
  });

  it("streams incremental delta/activity frames without resending full snapshots and marks only message resets for transcript refresh", async () => {
    const id = "events-incremental-frames";
    startWorkOutput(id, { startedAt: 400 });
    mocks.work.mockResolvedValue(work("running"));
    const response = await open(id);
    const output = response.text();
    publishWorkExecutionStage(id, "generating");
    publishWorkActivity(id, {
      id: "tool:1",
      type: "tool",
      status: "completed",
      toolName: "bash",
      output: "LONG_TOOL_OUTPUT_SENTINEL",
    });
    publishWorkOutput(id, "first-chunk-");
    publishWorkOutput(id, "second-chunk");
    resetWorkMessageOutput(id);
    finishWorkOutput(id);
    const text = await output;
    const frames = text
      .trim()
      .split("\n\n")
      .map((block) => {
        const event = /^event:\s*(.+)$/m.exec(block)?.[1];
        const dataLine = /^data:\s*(.+)$/m.exec(block)?.[1];
        return {
          event,
          data:
            dataLine && dataLine !== "[DONE]"
              ? (JSON.parse(dataLine) as Record<string, unknown>)
              : null,
        };
      });
    const deltas = frames.filter((frame) => frame.event === "delta");
    expect(deltas).toHaveLength(2);
    expect(deltas[1]?.data).toEqual({ delta: "second-chunk" });
    const activities = frames.filter((frame) => frame.event === "activity");
    expect(activities).toHaveLength(1);
    expect(activities[0]?.data).not.toHaveProperty("activities");
    expect(activities[0]?.data).toHaveProperty("activity.id", "tool:1");
    const stages = frames.filter((frame) => frame.event === "stage");
    expect(stages[0]?.data).not.toHaveProperty("refreshTranscript");
    expect(stages.at(-1)?.data).toHaveProperty("refreshTranscript", true);
  });
});
