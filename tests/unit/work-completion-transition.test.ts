// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createWorkCompletionTransition } from "@/components/dashboard/work/completion-transition";
import { inboxAlertKeys, newInboxAlerts } from "@/lib/work/inbox-alerts";

it("baselines history, alerts once per new request and decision, and skips reconnect replays", () => {
  const history = ["agent:old", "reply:waiting"];
  expect(newInboxAlerts(null, history)).toEqual([]);
  expect(newInboxAlerts(history, [...history, "gateway:new"])).toEqual([
    "gateway:new",
  ]);
  const afterDecision = ["reply:waiting", "decision:agent:old"];
  expect(newInboxAlerts(history, afterDecision)).toEqual([
    "decision:agent:old",
  ]);
  expect(newInboxAlerts(afterDecision, [...afterDecision].reverse())).toEqual(
    [],
  );
  expect(newInboxAlerts(afterDecision, [])).toEqual([]);
});

it("keeps private channel alerts scoped to their agent and skips already delivered channel approvals", () => {
  const request = {
    kind: "agent" as const,
    title: null,
    at: 10,
    agentId: "a",
    approval: {
      id: "1",
      entryKind: "work",
      toolName: "bash",
      argumentSummary: "{}",
      shortCode: "abc",
      expiresAt: new Date(1000).toISOString(),
    },
  };
  expect(
    inboxAlertKeys(
      [
        { ...request, key: "own" },
        { ...request, key: "other", agentId: "b" },
        {
          ...request,
          key: "channel",
          approval: { ...request.approval, entryKind: "channel" },
        },
      ],
      "a",
    ),
  ).toEqual(["own"]);
});

describe("Work completion notification transitions", () => {
  it("never rings for historical or reconnect-completed snapshots", () => {
    const completion = createWorkCompletionTransition();
    expect(
      completion.observe("snapshot", {
        startedAt: 100,
        active: false,
        done: true,
      }),
    ).toBeNull();
    expect(
      completion.observe("done", {
        startedAt: 100,
        active: false,
        done: true,
      }),
    ).toBeNull();

    completion.observe("start", { startedAt: 200, active: true, done: false });
    completion.disconnect();
    completion.observe("snapshot", {
      startedAt: 200,
      active: false,
      done: true,
    });
    expect(
      completion.observe("done", {
        startedAt: 200,
        active: false,
        done: true,
      }),
    ).toBeNull();
  });

  it("rings only once for each continuously observed live turn", () => {
    const completion = createWorkCompletionTransition();
    completion.observe("snapshot", {
      startedAt: 100,
      active: true,
      done: false,
    });
    expect(
      completion.observe("done", {
        startedAt: 100,
        active: false,
        done: true,
      }),
    ).toBe(100);
    expect(
      completion.observe("done", {
        startedAt: 100,
        active: false,
        done: true,
      }),
    ).toBeNull();
    completion.observe("snapshot", {
      startedAt: 100,
      active: true,
      done: false,
    });
    expect(
      completion.observe("done", {
        startedAt: 100,
        active: false,
        done: true,
      }),
    ).toBeNull();

    completion.observe("start", { startedAt: 200, active: true, done: false });
    expect(
      completion.observe("done", {
        startedAt: 200,
        active: false,
        done: true,
      }),
    ).toBe(200);
  });

  it("requires matching valid turn identity and never catches up across a gap", () => {
    const completion = createWorkCompletionTransition();
    completion.observe("start", { startedAt: 100, active: true, done: false });
    expect(
      completion.observe("done", {
        startedAt: 200,
        active: false,
        done: true,
      }),
    ).toBeNull();
    completion.observe("start", { active: true });
    expect(
      completion.observe("done", { active: false, done: true }),
    ).toBeNull();
    completion.observe("start", { startedAt: Number.NaN, active: true });
    expect(
      completion.observe("done", {
        startedAt: Number.NaN,
        active: false,
        done: true,
      }),
    ).toBeNull();
    completion.observe("start", { startedAt: 300, active: true, done: false });
    completion.disconnect();
    expect(
      completion.observe("done", {
        startedAt: 300,
        active: false,
        done: true,
      }),
    ).toBeNull();

    // A reconnect still observing a running turn may ring for its future end.
    completion.observe("snapshot", {
      startedAt: 400,
      active: true,
      done: false,
    });
    expect(
      completion.observe("done", {
        startedAt: 400,
        active: false,
        done: true,
      }),
    ).toBe(400);
  });
});
