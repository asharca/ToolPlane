import {
  ADVISOR_SUGGESTIONS_PART,
  AdvisorSuggestionsSchema,
} from "@/lib/agents/advisor";
import {
  CONTEXT_MAINTENANCE_PART,
  ContextMaintenanceSchema,
} from "@/lib/agents/context-maintenance";
import {
  STREAM_RULE_TRIGGER_PART,
  StreamRuleTriggerSchema,
  type StreamRuleTrigger,
} from "@/lib/agents/stream-rules";
import { agentTimelineDisplayParts } from "@/lib/agents/turn-timeline";
import {
  PROCESS_TIMING_PART,
  TODO_LIST_PART,
  assertNever,
  contentProcessStatus,
  extractTodoItemsFromSteps,
  interleaveLiveText,
  isProcessDataType,
  parseTodoBlockItems,
  workToolName,
  type ContentBlock,
  type ContentToolOverride,
  type ContentStep,
  type ProcessTiming,
  type TodoBlockItem,
  type ToolBlockStatus,
} from "./content-blocks";

/**
 * The one projection from conversation parts to display content. Persisted
 * Work records, Agent chat UI-message parts, recorded turn timelines and live
 * Work output all pass through here, so the console, every entry that renders
 * a conversation and the Markdown export show the same blocks.
 */

type Part = { type: string; [key: string]: unknown };

const OMITTED: Part = { type: "omitted" };

function toolStatus(state: unknown, streaming: boolean): ToolBlockStatus {
  switch (state) {
    case "approval-requested":
      return "awaiting";
    case "output-available":
      return "succeeded";
    case "output-error":
    case "output-denied":
      return "failed";
    default:
      return streaming ? "running" : "cancelled";
  }
}

function timestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

/** The recorded wall-clock span of a step; absent fields stay absent. */
function stepTimes(part: Part): { startedAt?: number; completedAt?: number } {
  const startedAt = timestamp(part.startedAt);
  const completedAt = timestamp(part.completedAt);
  return {
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(completedAt === undefined ? {} : { completedAt }),
  };
}

function processTiming(value: unknown): ProcessTiming | null {
  if (!value || typeof value !== "object") return null;
  const data = value as Record<string, unknown>;
  const startedAt = timestamp(data.startedAt);
  if (startedAt === undefined) return null;
  const completedAt = timestamp(data.completedAt);
  return completedAt !== undefined && completedAt >= startedAt
    ? { startedAt, completedAt }
    : { startedAt };
}

type ProcessBlock = Extract<ContentBlock, { kind: "process" }>;

/**
 * The segment's own timing when recorded; otherwise the earliest step start to
 * the latest step completion. Never a sum of step durations.
 */
function processSpan(
  block: ProcessBlock,
  timings: readonly ProcessTiming[] | undefined,
): void {
  let startedAt: number | undefined;
  let completedAt: number | undefined;
  if (timings?.length) {
    let open = false;
    for (const timing of timings) {
      startedAt = Math.min(startedAt ?? timing.startedAt, timing.startedAt);
      if (timing.completedAt === undefined) open = true;
      else
        completedAt = Math.max(
          completedAt ?? timing.completedAt,
          timing.completedAt,
        );
    }
    if (open) completedAt = undefined;
  } else {
    for (const step of block.steps) {
      if (step.kind === "data") continue;
      if (step.startedAt !== undefined)
        startedAt = Math.min(startedAt ?? step.startedAt, step.startedAt);
      if (step.completedAt !== undefined)
        completedAt = Math.max(
          completedAt ?? step.completedAt,
          step.completedAt,
        );
    }
  }
  if (startedAt !== undefined) block.startedAt = startedAt;
  if (
    completedAt !== undefined &&
    (startedAt === undefined || completedAt >= startedAt)
  )
    block.completedAt = completedAt;
}

/** Work's own records: persisted Work parts, live activities, timeline steps. */
function isWorkRecord(part: Part): boolean {
  switch (part.type) {
    case "work-tool":
    case "tool":
    case "work-runtime":
    case "runtime":
    case "hook-activity":
      return true;
    case "reasoning":
      return "status" in part || Boolean(part.source);
    default:
      return Boolean(part.source);
  }
}

/** A Work record in the UI-message vocabulary the block builder reads. */
function workRecordPart(part: Part, streaming: boolean): Part {
  const reasoning = part.type === "reasoning";
  const status =
    !streaming && part.status === "running"
      ? reasoning
        ? "completed"
        : "cancelled"
      : part.status;
  if (part.source)
    return {
      type: "data-subagent-activity",
      data: { ...part, status, type: reasoning ? "reasoning" : "tool" },
    };
  if (part.type === "hook-activity")
    return { type: "data-hook-activity", data: part.data };
  if (reasoning)
    return { ...part, state: status === "running" ? "streaming" : "done" };
  if (part.type === "work-tool" || part.type === "tool")
    return {
      ...part,
      type: "dynamic-tool",
      toolName: workToolName(part),
      state:
        part.isError || status === "failed"
          ? "output-error"
          : status === "cancelled"
            ? "input-available"
            : status === "running"
              ? "input-streaming"
              : "output-available",
      // Explicit cancellation also applies while the rest of the turn streams.
      workCancelled: status === "cancelled",
    };
  if (status === "failed" || status === "cancelled")
    return { type: "data-work-runtime", data: { ...part, status } };
  return OMITTED;
}

/**
 * Display parts in source order, one per stored slot so streamed IDs stay
 * stable. Composer references are the user's context, rendered by the shell.
 */
function contentParts(parts: readonly Part[], streaming: boolean): Part[] {
  return agentTimelineDisplayParts(parts).map((part) => {
    if (part.type === "text")
      return "reference" in part && part.reference ? OMITTED : part;
    return isWorkRecord(part) ? workRecordPart(part, streaming) : part;
  });
}

/**
 * Display-only: never mutates the stored parts. Text and attachments delimit
 * adjacent process steps; unrecognized metadata is ignored. IDs follow
 * immutable part slots, not growing content. Only the trailing live
 * text/thinking slot streams; stopped in-flight tools become cancelled.
 * `toolOverride` lays receipt state over stored tool steps and `extraSteps`
 * joins the last process segment, so every status is settled here once.
 */
export function projectContent(
  messageId: string,
  stored: readonly Part[],
  {
    streaming,
    toolOverride,
    extraSteps,
  }: {
    streaming: boolean;
    toolOverride?: (toolCallId: string) => ContentToolOverride | undefined;
    extraSteps?: readonly ContentStep[];
  },
): ContentBlock[] {
  const parts = contentParts(stored, streaming);
  const bodyBlocks: ContentBlock[] = [];
  const deliverableBlocks: ContentBlock[] = [];
  const ruleTriggerIds = new Set<string>();
  const maintenance: ContentBlock[] = [];
  let explicitTodos: TodoBlockItem[] | null = null;
  const timings = new Map<ProcessBlock, ProcessTiming[]>();
  // A segment's timing precedes its first step; it never forms a block itself.
  let pendingTiming: ProcessTiming | null = null;
  const appendStep = (step: ContentStep, partIndex: number) => {
    const previous = bodyBlocks.at(-1);
    if (previous?.kind === "process") {
      previous.steps.push(step);
      return;
    }
    const block: ProcessBlock = {
      kind: "process",
      id: `${messageId}:process:${partIndex}`,
      status: "complete",
      steps: [step],
    };
    bodyBlocks.push(block);
    if (pendingTiming) timings.set(block, [pendingTiming]);
    pendingTiming = null;
  };

  parts.forEach((part, partIndex) => {
    const id = `${messageId}:part:${partIndex}`;
    if (part.type === TODO_LIST_PART) {
      const parsed = parseTodoBlockItems(part.data ?? part.todos);
      if (parsed !== null) explicitTodos = parsed;
      return;
    }
    if (part.type === STREAM_RULE_TRIGGER_PART) {
      const parsed = StreamRuleTriggerSchema.safeParse(part.data);
      if (parsed.success && !ruleTriggerIds.has(parsed.data.id)) {
        ruleTriggerIds.add(parsed.data.id);
        bodyBlocks.push({
          kind: "stream-rule",
          id: `${messageId}:rule:${parsed.data.id}`,
          trigger: parsed.data,
        });
      }
      return;
    }
    if (part.type === CONTEXT_MAINTENANCE_PART) {
      const parsed = ContextMaintenanceSchema.safeParse(part.data);
      if (parsed.success)
        maintenance.push({
          kind: "context-maintenance",
          id: `${messageId}:context:${parsed.data.kind}:${parsed.data.at}`,
          data: parsed.data,
        });
      return;
    }
    if (part.type === PROCESS_TIMING_PART) {
      const timing = processTiming(part.data);
      if (!timing) return;
      const previous = bodyBlocks.at(-1);
      if (previous?.kind !== "process") pendingTiming = timing;
      else timings.set(previous, [...(timings.get(previous) ?? []), timing]);
      return;
    }
    if (part.type === "text") {
      // Empty text slots still delimit process groups and retain their identity.
      pendingTiming = null;
      bodyBlocks.push({
        kind: "text",
        id,
        text: typeof part.text === "string" ? part.text : "",
        streaming: streaming && part.state !== "done",
      });
      return;
    }
    if (part.type === "reasoning") {
      const live = streaming && part.state !== "done";
      const durationMs =
        !live &&
        typeof part.startedAt === "number" &&
        typeof part.completedAt === "number" &&
        part.completedAt >= part.startedAt
          ? part.completedAt - part.startedAt
          : undefined;
      appendStep(
        {
          kind: "thinking",
          id,
          text: typeof part.text === "string" ? part.text : "",
          streaming: live,
          ...(durationMs === undefined ? {} : { durationMs }),
          ...stepTimes(part),
        },
        partIndex,
      );
      return;
    }
    if (part.type === "dynamic-tool" || part.type.startsWith("tool-")) {
      const toolCallId =
        typeof part.toolCallId === "string" ? part.toolCallId : id;
      appendStep(
        {
          kind: "tool",
          id: `${id}:tool:${toolCallId}`,
          toolCallId,
          toolName:
            typeof part.toolName === "string"
              ? part.toolName
              : part.type === "dynamic-tool"
                ? "tool"
                : part.type.slice(5),
          status:
            part.workCancelled === true
              ? "cancelled"
              : toolStatus(part.state, streaming),
          input: part.input,
          output: part.output,
          patch: typeof part.patch === "string" ? part.patch : undefined,
          truncated:
            typeof part.truncated === "boolean" ? part.truncated : undefined,
          firstChangedLine:
            typeof part.firstChangedLine === "number" &&
            Number.isInteger(part.firstChangedLine) &&
            part.firstChangedLine > 0
              ? part.firstChangedLine
              : undefined,
          durationMs:
            typeof part.durationMs === "number" ? part.durationMs : undefined,
          errorText:
            typeof part.errorText === "string" ? part.errorText : undefined,
          ...stepTimes(part),
          ...toolOverride?.(toolCallId),
        },
        partIndex,
      );
      return;
    }
    if (part.type === ADVISOR_SUGGESTIONS_PART) {
      const parsed = AdvisorSuggestionsSchema.safeParse(part.data);
      if (parsed.success)
        bodyBlocks.push({ kind: "advisor", id, advisory: parsed.data });
      return;
    }
    if (isProcessDataType(part.type)) {
      appendStep(
        { kind: "data", id, partIndex, type: part.type, data: part.data },
        partIndex,
      );
      return;
    }
    if (part.type === "file" || part.type === "image") {
      const url = part.type === "image" ? part.image : part.url;
      if (typeof url !== "string") return;
      const metadata = part.providerMetadata as
        | {
            toolplane?: {
              filename?: unknown;
              size?: unknown;
              producer?: { name?: unknown };
            };
          }
        | undefined;
      const toolplane = metadata?.toolplane;
      const filename = part.filename ?? toolplane?.filename;
      const producer = toolplane?.producer?.name;
      const size = toolplane?.size;
      deliverableBlocks.push({
        kind: "file",
        id,
        partIndex,
        url,
        ...(typeof part.textContent === "string"
          ? { textContent: part.textContent }
          : {}),
        filename: typeof filename === "string" ? filename : undefined,
        ...(typeof producer === "string" && { producer }),
        ...(typeof size === "number" &&
          Number.isSafeInteger(size) &&
          size >= 0 && { size }),
        mediaType:
          typeof part.mediaType === "string"
            ? part.mediaType
            : typeof part.mimeType === "string"
              ? part.mimeType
              : part.type === "image"
                ? "image/*"
                : "application/octet-stream",
      });
    }
  });
  if (extraSteps?.length) {
    const process = bodyBlocks.findLast((block) => block.kind === "process");
    if (process?.kind === "process") process.steps.push(...extraSteps);
    else
      bodyBlocks.push({
        kind: "process",
        id: `${messageId}:process:receipts`,
        status: "complete",
        steps: [...extraSteps],
      });
  }
  for (const block of bodyBlocks)
    if (block.kind === "process") processSpan(block, timings.get(block));
  const allSteps = bodyBlocks.flatMap((block) =>
    block.kind === "process" ? block.steps : [],
  );
  const todos =
    explicitTodos !== null
      ? explicitTodos
      : extractTodoItemsFromSteps(allSteps);

  // Canonical turn order across Agent, Channel, and A2A:
  // 1) Todo step checklist -> 2) Thinking & tool process + text -> 3) Deliverables -> 4) Context maintenance.
  const blocks: ContentBlock[] = [
    ...(todos.length
      ? [
          {
            kind: "todo-list" as const,
            id: `${messageId}:todos`,
            todos,
          },
        ]
      : []),
    ...bodyBlocks,
    ...deliverableBlocks,
    ...maintenance,
  ];

  const lastContentIndex = blocks.findLastIndex(
    (block) => block.kind === "text" || block.kind === "process",
  );
  blocks.forEach((block, index) => {
    const last = index === lastContentIndex;
    if (block.kind === "text") block.streaming &&= last;
    if (block.kind !== "process") return;
    block.steps.forEach((step, stepIndex) => {
      if (step.kind === "thinking")
        step.streaming &&= last && stepIndex === block.steps.length - 1;
    });
    block.status = contentProcessStatus(block.steps, streaming, last);
  });
  return blocks;
}

type LiveActivity = {
  type: "runtime" | "reasoning" | "tool";
  textOffset?: number;
  [key: string]: unknown;
};

/**
 * A live Work turn in the persisted record vocabulary, so it projects exactly
 * like the reply it becomes once stored.
 */
export function liveTurnParts(output: {
  text: string;
  activities: readonly LiveActivity[];
  todos?: readonly TodoBlockItem[];
  budgetWarning?: unknown;
  streamRuleTriggers?: readonly StreamRuleTrigger[];
  startedAt?: number;
  runtimeKind?: string;
  modelName?: string;
}): Part[] {
  return [
    ...(output.todos?.length
      ? [{ type: TODO_LIST_PART, data: { todos: output.todos } }]
      : []),
    ...interleaveLiveText(output.activities, output.text).map((part): Part => {
      switch (part.type) {
        case "text":
        case "reasoning":
          return part;
        case "tool":
          return { ...part, type: "work-tool" };
        case "runtime":
          return { ...part, type: "work-runtime" };
        default:
          return assertNever(part);
      }
    }),
    ...(output.budgetWarning
      ? [{ type: "data-budget-warning", data: output.budgetWarning }]
      : []),
    ...(output.streamRuleTriggers ?? []).map((data) => ({
      type: STREAM_RULE_TRIGGER_PART,
      data,
    })),
    ...(output.startedAt
      ? [
          {
            type: "data-work-timing",
            data: {
              startedAt: output.startedAt,
              ...(output.runtimeKind
                ? { runtimeKind: output.runtimeKind }
                : {}),
              ...(output.modelName ? { modelName: output.modelName } : {}),
            },
          },
        ]
      : []),
  ];
}
