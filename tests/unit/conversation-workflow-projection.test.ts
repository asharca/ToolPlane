// @vitest-environment node
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Task, TaskState } from "@a2a-js/sdk";
import type { A2ATask } from "@prisma/client";
import { TODO_LIST_PART } from "@/lib/conversation/content-blocks";
import {
  liveTurnParts,
  projectContent,
} from "@/lib/conversation/content-projection";
import {
  a2aDeliverableParts,
  partitionA2ATaskConversation,
} from "@/lib/conversation/a2a-parts";
import {
  configureTaskOutput,
  finishTaskOutput,
  publishTaskTodos,
  startTaskOutput,
  taskOutput,
} from "@/lib/agents/execution/live-output";
import { readTaskOutput } from "@/lib/agents/execution/live-output-read";

describe("Unified turn projection and A2A deliverable ordering", () => {
  it("projects todo checklist first, process and reply text in the middle, and deliverables last", () => {
    const blocks = projectContent(
      "msg-1",
      [
        {
          type: "file",
          url: "/api/v1/attachments/att_early",
          filename: "report.pdf",
          mediaType: "application/pdf",
        },
        {
          type: "reasoning",
          text: "**Inspecting schema**\nChecking fields.",
          state: "done",
        },
        {
          type: "dynamic-tool",
          toolCallId: "call-1",
          toolName: "bash",
          state: "output-available",
          input: { command: "ls -la" },
          output: "ok",
        },
        {
          type: "text",
          text: "Analysis complete.",
          state: "done",
        },
        {
          type: TODO_LIST_PART,
          data: {
            todos: [
              {
                id: 1,
                text: "Inspect schema",
                done: true,
                status: "completed",
              },
              {
                id: 2,
                text: "Generate report",
                done: false,
                status: "in_progress",
              },
            ],
          },
        },
      ],
      { streaming: false },
    );

    expect(blocks.map((block) => block.kind)).toEqual([
      "todo-list",
      "process",
      "text",
      "file",
    ]);
    const todoBlock = blocks[0];
    expect(todoBlock?.kind === "todo-list" ? todoBlock.todos : []).toEqual([
      { id: 1, text: "Inspect schema", done: true, status: "completed" },
      { id: 2, text: "Generate report", done: false, status: "in_progress" },
    ]);
  });

  it("reconstructs todo state from in-turn plan and update tool steps when no explicit snapshot is present", () => {
    const blocks = projectContent(
      "msg-fallback",
      [
        {
          type: "dynamic-tool",
          toolCallId: "todo-plan",
          toolName: "todo",
          state: "output-available",
          input: {
            action: "plan",
            steps: [
              { text: "Collect metrics", status: "in_progress" },
              { text: "Write summary", status: "pending" },
            ],
          },
        },
        {
          type: "dynamic-tool",
          toolCallId: "todo-update",
          toolName: "todo",
          state: "output-available",
          input: {
            action: "update",
            updates: [
              { id: 1, status: "completed" },
              { id: 2, status: "in_progress" },
            ],
          },
        },
        {
          type: "text",
          text: "Working on summary...",
        },
      ],
      { streaming: true },
    );

    expect(blocks[0]).toEqual({
      kind: "todo-list",
      id: "msg-fallback:todos",
      todos: [
        { id: 1, text: "Collect metrics", done: true, status: "completed" },
        { id: 2, text: "Write summary", done: false, status: "in_progress" },
      ],
    });
  });

  it("keeps liveTurnParts aligned with persisted turn ordering", () => {
    const parts = liveTurnParts({
      text: "Final answer",
      activities: [
        {
          id: "tool:1",
          type: "tool",
          status: "completed",
          toolCallId: "1",
          toolName: "read",
          textOffset: 0,
        },
      ],
      todos: [{ id: 1, text: "Read source", done: true, status: "completed" }],
    });
    const blocks = projectContent("live-1", parts, { streaming: false });
    expect(blocks.map((block) => block.kind)).toEqual([
      "todo-list",
      "process",
      "text",
    ]);
  });

  it("promotes A2A result reply text into messages while keeping deliverables at the end", () => {
    const partitioned = partitionA2ATaskConversation(
      [
        {
          id: "u1",
          taskId: "task-1",
          role: "user",
          parts: [{ text: "Generate the quarterly report" }],
          time: null,
        },
      ],
      [
        {
          id: "toolplane-outputs",
          taskId: "task-1",
          name: "outputs",
          parts: [
            {
              filename: "q3-report.pdf",
              mediaType: "application/pdf",
              metadata: { toolplaneFileId: "file_123" },
            },
          ],
        },
        {
          id: "res-1",
          taskId: "task-1",
          name: "result",
          parts: [{ text: "Here is the Q3 summary and attached report." }],
        },
      ],
    );

    expect(partitioned.messages).toHaveLength(2);
    expect(partitioned.messages[0]?.role).toBe("user");
    expect(partitioned.messages[1]).toMatchObject({
      role: "agent",
      taskId: "task-1",
      parts: [{ text: "Here is the Q3 summary and attached report." }],
    });
    expect(partitioned.artifacts.map((artifact) => artifact.id)).toEqual([
      "toolplane-outputs",
    ]);

    const deliverables = a2aDeliverableParts(
      [
        {
          artifactId: "toolplane-outputs",
          name: "outputs",
          parts: [
            {
              data: { toolplaneFileId: "file_123" },
              filename: "q3-report.csv",
              mediaType: "text/csv",
              metadata: { toolplaneFileId: "file_123" },
            },
          ],
        },
        {
          artifactId: "res-1",
          name: "result",
          parts: [{ text: "Here is the Q3 summary and attached report." }],
        },
        {
          artifactId: "summary-doc",
          name: "summary",
          parts: [{ text: "# Summary\nAll passed." }],
        },
        {
          artifactId: "metrics-json",
          name: "metrics",
          parts: [{ data: { revenue: 120 } }],
        },
      ],
      { taskId: "task-1", producer: "Analyst" },
    );

    expect(deliverables).toHaveLength(3);
    expect(deliverables[0]).toMatchObject({
      type: "file",
      filename: "q3-report.csv",
      mediaType: "text/csv",
      url: "/api/v1/a2a/files/file_123/download?task=task-1",
    });
    expect(deliverables[0]).not.toHaveProperty("textContent");
    expect(deliverables[1]).toMatchObject({
      type: "file",
      filename: "summary.md",
      mediaType: "text/markdown",
    });
    expect(deliverables[2]).toMatchObject({
      type: "file",
      filename: "metrics.json",
      mediaType: "application/json",
    });
  });

  it("redacts secrets in live task todos and replays settled todos from metadata", () => {
    const id = randomUUID();
    startTaskOutput(id);
    configureTaskOutput(id, ["super-secret-key"], "fixture");
    publishTaskTodos(id, [
      {
        id: 1,
        text: "Verify super-secret-key rotation",
        done: false,
        status: "in_progress",
      },
    ]);
    const live = taskOutput(id);
    expect(live?.todos).toEqual([
      {
        id: 1,
        text: "Verify [REDACTED] rotation",
        done: false,
        status: "in_progress",
      },
    ]);
    finishTaskOutput(id, "completed");

    const replayId = randomUUID();
    const row = {
      id: replayId,
      state: TaskState.TASK_STATE_COMPLETED,
      phase: "done",
      createdAt: new Date(),
      executionBackend: "pi-sdk",
      grant: { kind: "local" },
      uiProjection: {
        todos: [
          { id: 1, text: "Projected step", done: true, status: "completed" },
        ],
      },
      snapshot: Task.toJSON(
        Task.fromJSON({
          id: replayId,
          status: { state: "TASK_STATE_COMPLETED" },
        }),
      ),
    } as unknown as A2ATask;
    expect(readTaskOutput(row).todos).toEqual([
      { id: 1, text: "Projected step", done: true, status: "completed" },
    ]);
  });
});
