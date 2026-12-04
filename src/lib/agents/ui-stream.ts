import "server-only";

import type { AssistantMessageEvent, ToolCall } from "@earendil-works/pi-ai";
import {
  PROCESS_TIMING_PART,
  type ProcessTiming,
} from "@/lib/conversation/content-blocks";
import type { SandboxRuntimeActivity } from "./sandbox-runtime";
import type { AgentMessageQueue } from "./execution/message-queue";
type ChildRuntimeActivity = SandboxRuntimeActivity & {
  source: NonNullable<SandboxRuntimeActivity["source"]>;
  text?: string;
};

type AgentUiChunk =
  | { type: "text-start"; id: string }
  | { type: "text-delta"; id: string; delta: string }
  | { type: "text-end"; id: string }
  | { type: "reasoning-start"; id: string }
  | { type: "reasoning-delta"; id: string; delta: string }
  | { type: "reasoning-end"; id: string }
  | { type: "tool-input-start"; toolCallId: string; toolName: string }
  | {
      type: "tool-input-available";
      toolCallId: string;
      toolName: string;
      input: unknown;
    }
  | { type: "tool-output-available"; toolCallId: string; output: unknown }
  | { type: "tool-output-error"; toolCallId: string; errorText: string }
  | { type: "data-subagent-activity"; id: string; data: ChildRuntimeActivity }
  | { type: "data-agent-message-queue"; id: string; data: AgentMessageQueue }
  | { type: typeof PROCESS_TIMING_PART; id: string; data: ProcessTiming };

type AgentUiWriter = { write(chunk: AgentUiChunk): void };
type NativeUiWriter = {
  write(
    chunk: Exclude<AgentUiChunk, { type: "data-agent-message-queue" }>,
  ): void;
};

function errorText(value: unknown): string {
  if (value instanceof Error) return value.message;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function createNativeUiStreamBridge(
  writer: NativeUiWriter,
  prefix: string,
) {
  const textIds = new Map<number, string>();
  const reasoningIds = new Map<number, string>();
  let sequence = 0;
  // A process segment spans from bridge creation or the previous reply text's
  // end to the next reply text's start; it is announced only once a reasoning
  // or tool event occurs in it.
  let segmentStartedAt = Date.now();
  let segment: { id: string; startedAt: number } | null = null;
  let segmentSequence = 0;

  function openProcess() {
    if (segment) return;
    segment = {
      id: `${prefix}-process-${segmentSequence++}`,
      startedAt: segmentStartedAt,
    };
    writer.write({
      type: PROCESS_TIMING_PART,
      id: segment.id,
      data: { startedAt: segment.startedAt },
    });
  }

  function closeProcess() {
    if (!segment) return;
    writer.write({
      type: PROCESS_TIMING_PART,
      id: segment.id,
      data: { startedAt: segment.startedAt, completedAt: Date.now() },
    });
    segment = null;
  }

  function start(kind: "text" | "reasoning", contentIndex: number) {
    if (kind === "text") closeProcess();
    else openProcess();
    const ids = kind === "text" ? textIds : reasoningIds;
    const id = `${prefix}-${kind}-${sequence++}`;
    ids.set(contentIndex, id);
    writer.write({ type: `${kind}-start`, id });
    return id;
  }

  function finishParts(kind: "text" | "reasoning") {
    const ids = kind === "text" ? textIds : reasoningIds;
    for (const id of ids.values()) writer.write({ type: `${kind}-end`, id });
    ids.clear();
  }

  return {
    onEvent(event: AssistantMessageEvent) {
      if (event.type === "text_start") {
        start("text", event.contentIndex);
      } else if (event.type === "text_delta") {
        const id =
          textIds.get(event.contentIndex) ?? start("text", event.contentIndex);
        writer.write({ type: "text-delta", id, delta: event.delta });
      } else if (event.type === "text_end") {
        const id = textIds.get(event.contentIndex);
        if (id) writer.write({ type: "text-end", id });
        textIds.delete(event.contentIndex);
        segmentStartedAt = Date.now();
      } else if (event.type === "thinking_start") {
        start("reasoning", event.contentIndex);
      } else if (event.type === "thinking_delta") {
        const id =
          reasoningIds.get(event.contentIndex) ??
          start("reasoning", event.contentIndex);
        writer.write({ type: "reasoning-delta", id, delta: event.delta });
      } else if (event.type === "thinking_end") {
        const id = reasoningIds.get(event.contentIndex);
        if (id) writer.write({ type: "reasoning-end", id });
        reasoningIds.delete(event.contentIndex);
      } else if (event.type === "toolcall_end") {
        openProcess();
        writer.write({
          type: "tool-input-start",
          toolCallId: event.toolCall.id,
          toolName: event.toolCall.name,
        });
        writer.write({
          type: "tool-input-available",
          toolCallId: event.toolCall.id,
          toolName: event.toolCall.name,
          input: event.toolCall.arguments,
        });
      }
    },
    onToolResult(toolCall: ToolCall, output: unknown, isError: boolean) {
      writer.write(
        isError
          ? {
              type: "tool-output-error",
              toolCallId: toolCall.id,
              errorText: errorText(output),
            }
          : { type: "tool-output-available", toolCallId: toolCall.id, output },
      );
    },
    finish() {
      finishParts("reasoning");
      finishParts("text");
      closeProcess();
    },
  };
}

export function createSandboxUiStreamBridge(
  writer: AgentUiWriter,
  prefix: string,
) {
  const toolNames = new Map<string, string>();
  const startedTools = new Set<string>();
  const completedTools = new Set<string>();
  let textId: string | null = null;
  let reasoningId: string | null = null;
  let sequence = 0;
  const childReasoning = new Map<
    string,
    { id: string; text: string; active: boolean }
  >();
  const childTools = new Map<string, SandboxRuntimeActivity>();

  function endText() {
    if (!textId) return;
    writer.write({ type: "text-end", id: textId });
    textId = null;
  }

  function endReasoning() {
    if (!reasoningId) return;
    writer.write({ type: "reasoning-end", id: reasoningId });
    reasoningId = null;
  }

  return {
    onMessageQueue(queue: AgentMessageQueue) {
      writer.write({
        type: "data-agent-message-queue",
        id: `${prefix}-queue`,
        data: queue,
      });
    },
    onTextDelta(delta: string) {
      endReasoning();
      if (!textId) {
        textId = `${prefix}-text-${sequence++}`;
        writer.write({ type: "text-start", id: textId });
      }
      writer.write({ type: "text-delta", id: textId, delta });
    },
    onActivity(activity: SandboxRuntimeActivity) {
      endText();
      if (activity.source) {
        endReasoning();
        const childKey = JSON.stringify([
          activity.source.subagentId,
          activity.source.parentToolCallId,
        ]);
        if (activity.type === "reasoning") {
          let state = childReasoning.get(childKey);
          if (!state || (!state.active && activity.status === "running")) {
            state = {
              id: `${prefix}-child-reasoning-${sequence++}`,
              text: "",
              active: true,
            };
            childReasoning.set(childKey, state);
          }
          state.text += activity.delta ?? "";
          state.active = activity.status === "running";
          writer.write({
            type: "data-subagent-activity",
            id: state.id,
            data: { ...activity, source: activity.source, text: state.text },
          });
        } else {
          const id = `${prefix}-child-tool-${childKey}:${activity.toolCallId ?? "execution"}`;
          const previous = childTools.get(id);
          if (
            previous &&
            previous.status !== "running" &&
            activity.status === "running"
          )
            return;
          const next = {
            ...previous,
            ...activity,
            source: activity.source,
            input:
              activity.input === undefined ? previous?.input : activity.input,
            output:
              activity.output === undefined
                ? previous?.output
                : activity.output,
            toolName: activity.toolName ?? previous?.toolName,
          };
          childTools.set(id, next);
          writer.write({ type: "data-subagent-activity", id, data: next });
        }
        return;
      }
      if (activity.type === "reasoning") {
        if (activity.status === "running") {
          if (!reasoningId) {
            reasoningId = `${prefix}-reasoning-${sequence++}`;
            writer.write({ type: "reasoning-start", id: reasoningId });
          }
          if (activity.delta) {
            writer.write({
              type: "reasoning-delta",
              id: reasoningId,
              delta: activity.delta,
            });
          }
        } else {
          endReasoning();
        }
        return;
      }

      endReasoning();
      const toolCallId = activity.toolCallId;
      if (!toolCallId || completedTools.has(toolCallId)) return;
      const toolName = activity.toolName ?? toolNames.get(toolCallId) ?? "tool";
      toolNames.set(toolCallId, toolName);
      if (!startedTools.has(toolCallId)) {
        startedTools.add(toolCallId);
        writer.write({ type: "tool-input-start", toolCallId, toolName });
        writer.write({
          type: "tool-input-available",
          toolCallId,
          toolName,
          input: activity.input ?? {},
        });
      }
      if (activity.status === "running") return;

      completedTools.add(toolCallId);
      writer.write(
        activity.isError || activity.status === "failed"
          ? {
              type: "tool-output-error",
              toolCallId,
              errorText: errorText(activity.output ?? "Tool failed"),
            }
          : {
              type: "tool-output-available",
              toolCallId,
              output: activity.output ?? null,
            },
      );
    },
    finish() {
      endReasoning();
      endText();
    },
  };
}
