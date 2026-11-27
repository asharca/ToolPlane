import "server-only";
import { Task, TaskState } from "@a2a-js/sdk";
import type { A2ATask } from "@prisma/client";
import { z } from "zod";
import { settled } from "@/lib/a2a/model";
import { isLocalGrant, type TaskGrant } from "@/lib/a2a/principal";
import { redactText } from "@/lib/observability/redaction";
import { db } from "@/lib/db";
import { taskOutput } from "./live-output";
import { nativeUiView } from "./native-ui";
import type { LiveTaskOutput } from "./live-output-types";

const stage = z.enum([
  "queued",
  "preparing",
  "waiting-model",
  "generating",
  "tool-running",
]);
const todoReplaySchema = z.object({
  id: z.number().int(),
  text: z.string().max(1024),
  done: z.boolean(),
  status: z
    .enum(["pending", "in_progress", "completed", "abandoned", "blocked"])
    .optional(),
  phase: z.string().max(240).optional(),
  blocker: z.string().max(512).optional(),
  source: z
    .object({
      subagentId: z.string(),
      subagentVersionId: z.string().optional(),
      subagentName: z.string().optional(),
      parentToolCallId: z.string().optional(),
      depth: z.number().optional(),
    })
    .optional(),
});

/** Durable copy of a settled local task's output in `toolplaneLiveOutput`. */
export const taskOutputReplaySchema = z.object({
  taskId: z.string(),
  text: z.string().max(65_536),
  truncated: z.boolean().optional(),
  todos: z.array(todoReplaySchema).max(64).optional(),
  activities: z
    .array(
      z.object({
        id: z.string(),
        type: z.enum(["runtime", "reasoning", "tool"]),
        status: z.enum(["running", "completed", "failed", "cancelled"]),
        text: z.string().optional(),
        runtimeKind: z.string().optional(),
        source: z
          .object({
            subagentId: z.string(),
            subagentVersionId: z.string().optional(),
            subagentName: z.string().optional(),
            parentToolCallId: z.string().optional(),
            depth: z.number().optional(),
          })
          .optional(),
        toolCallId: z.string().optional(),
        toolName: z.string().optional(),
        deploymentName: z.string().optional(),
        originalToolName: z.string().optional(),
        durationMs: z.number().optional(),
        startedAt: z.number().optional(),
        completedAt: z.number().optional(),
        input: z.unknown().optional(),
        output: z.unknown().optional(),
        patch: z.string().optional(),
        truncated: z.boolean().optional(),
        firstChangedLine: z.number().int().positive().optional(),
        isError: z.boolean().optional(),
        textOffset: z.number().int().nonnegative().optional(),
      }),
    )
    .max(49),
  startedAt: z.number().optional(),
  completedAt: z.number().optional(),
  stages: z
    .array(z.object({ stage, at: z.number() }))
    .max(512)
    .optional(),
  runtimeKind: z.string().optional(),
  modelName: z.string().optional(),
});
/** Ledger recovery never interprets remote metadata as locally observed tools. */
export function readTaskOutput(row: A2ATask): LiveTaskOutput {
  const done = settled(row.state);
  const local = isLocalGrant(row.grant as unknown as TaskGrant);
  const task = Task.fromJSON(row.snapshot);
  const parts = task.artifacts.length
    ? task.artifacts.flatMap((artifact) => artifact.parts)
    : (task.status?.message?.parts ?? []);
  const observedText =
    local && !done
      ? ""
      : redactText(
          parts
            .flatMap((part) =>
              part.content?.$case === "text" ? [part.content.value] : [],
            )
            .join("\n"),
        );
  const text = observedText.slice(0, 65_536);
  const projectedTodos = local
    ? nativeUiView(row.uiProjection)
        .todos.slice(0, 64)
        .map((todo) => ({
          id: todo.id,
          text: redactText(todo.text.slice(0, 512)),
          done: todo.done,
          ...(todo.status ? { status: todo.status } : {}),
          ...(todo.phase
            ? { phase: redactText(todo.phase.slice(0, 120)) }
            : {}),
          ...(todo.blocker
            ? { blocker: redactText(todo.blocker.slice(0, 240)) }
            : {}),
          ...(todo.source ? { source: todo.source } : {}),
        }))
    : [];
  const live = local ? taskOutput(row.id) : null;
  if (live && (done ? live.done : live.active)) {
    const mergedTodos = live.todos?.length ? live.todos : projectedTodos;
    return {
      ...live,
      ...(done && !live.text ? { text } : {}),
      ...(mergedTodos.length ? { todos: mergedTodos } : {}),
    };
  }
  const replay = local
    ? taskOutputReplaySchema.safeParse(task.metadata?.toolplaneLiveOutput)
    : null;
  if (done && replay?.success && replay.data.taskId === row.id) {
    const mergedTodos = replay.data.todos?.length
      ? replay.data.todos
      : projectedTodos;
    return {
      ...replay.data,
      text: replay.data.text || text,
      ...(mergedTodos.length ? { todos: mergedTodos } : {}),
      active: false,
      done: true,
    };
  }
  const executionStage = z
    .object({ executionStage: stage.optional() })
    .safeParse(row.uiProjection);
  const failed =
    row.state === TaskState.TASK_STATE_FAILED ||
    row.state === TaskState.TASK_STATE_REJECTED;
  return {
    taskId: row.id,
    text,
    ...(projectedTodos.length ? { todos: projectedTodos } : {}),
    ...(observedText.length > 65_536 ? { truncated: true } : {}),
    activities:
      done && local
        ? [
            {
              id: "runtime:final",
              type: "runtime",
              status:
                row.state === TaskState.TASK_STATE_CANCELED
                  ? "cancelled"
                  : failed
                    ? "failed"
                    : "completed",
            },
          ]
        : [],
    active: !done,
    done,
    startedAt: row.createdAt.getTime(),
    ...(local ? { runtimeKind: row.executionBackend } : {}),
    ...(!done
      ? {
          executionStage:
            row.phase === "queued"
              ? "queued"
              : executionStage.success && executionStage.data.executionStage
                ? executionStage.data.executionStage
                : "preparing",
        }
      : {}),
  };
}

/** Text a local task streamed before settling; never its status/failure text. */
export async function recordedTaskOutput(
  taskId: string,
): Promise<{ text: string; startedAt?: number }> {
  const live = taskOutput(taskId);
  if (live) return { text: live.text, startedAt: live.startedAt };
  const row = await db.a2ATask.findUnique({
    where: { id: taskId },
    select: { snapshot: true, grant: true },
  });
  if (!row || !isLocalGrant(row.grant as unknown as TaskGrant))
    return { text: "" };
  const replay = taskOutputReplaySchema.safeParse(
    Task.fromJSON(row.snapshot).metadata?.toolplaneLiveOutput,
  );
  return replay.success && replay.data.taskId === taskId
    ? { text: replay.data.text, startedAt: replay.data.startedAt }
    : { text: "" };
}
