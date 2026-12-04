import type { StreamRuleTrigger } from "@/lib/agents/stream-rules";
import type { ContextMaintenance } from "@/lib/agents/context-maintenance";
import type { AdvisorSuggestions } from "@/lib/agents/advisor";

export const TODO_LIST_PART = "data-todo-list" as const;

export type TodoBlockStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "abandoned"
  | "blocked";

export type TodoBlockSource = {
  subagentId: string;
  subagentVersionId?: string;
  subagentName?: string;
  parentToolCallId?: string;
  depth?: number;
};

export type TodoBlockItem = {
  id: number;
  text: string;
  done: boolean;
  status?: TodoBlockStatus;
  phase?: string;
  blocker?: string;
  source?: TodoBlockSource;
};

const VALID_TODO_BLOCK_STATUSES: ReadonlySet<string> = new Set<TodoBlockStatus>(
  ["pending", "in_progress", "completed", "abandoned", "blocked"],
);

function parseTodoSource(value: unknown): TodoBlockSource | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.subagentId !== "string" || !record.subagentId)
    return undefined;
  return {
    subagentId: record.subagentId,
    ...(typeof record.subagentVersionId === "string" && record.subagentVersionId
      ? { subagentVersionId: record.subagentVersionId }
      : {}),
    ...(typeof record.subagentName === "string" && record.subagentName
      ? { subagentName: record.subagentName }
      : {}),
    ...(typeof record.parentToolCallId === "string" && record.parentToolCallId
      ? { parentToolCallId: record.parentToolCallId }
      : {}),
    ...(typeof record.depth === "number" && Number.isInteger(record.depth)
      ? { depth: record.depth }
      : {}),
  };
}

export function parseTodoBlockItems(value: unknown): TodoBlockItem[] | null {
  const rawList = Array.isArray(value)
    ? value
    : value &&
        typeof value === "object" &&
        Array.isArray((value as { todos?: unknown }).todos)
      ? (value as { todos: unknown[] }).todos
      : null;
  if (!rawList) return null;
  const items: TodoBlockItem[] = [];
  for (const [index, entry] of rawList.entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const text = typeof item.text === "string" ? item.text.trim() : "";
    if (!text) continue;
    const id =
      typeof item.id === "number" && Number.isInteger(item.id)
        ? item.id
        : index + 1;
    const status =
      typeof item.status === "string" &&
      VALID_TODO_BLOCK_STATUSES.has(item.status)
        ? (item.status as TodoBlockStatus)
        : undefined;
    const done =
      typeof item.done === "boolean" ? item.done : status === "completed";
    const phase =
      typeof item.phase === "string" && item.phase.trim()
        ? item.phase.trim()
        : undefined;
    const blocker =
      typeof item.blocker === "string" && item.blocker.trim()
        ? item.blocker.trim()
        : undefined;
    const source = parseTodoSource(item.source);
    items.push({
      id,
      text,
      done,
      ...(status ? { status } : {}),
      ...(phase ? { phase } : {}),
      ...(blocker ? { blocker } : {}),
      ...(source ? { source } : {}),
    });
  }
  return items;
}

/** A `todo` tool call; the turn's checklist block shows what it changed. */
export function isTodoStep(
  step: ContentStep,
): step is Extract<ContentStep, { kind: "tool" }> {
  return step.kind === "tool" && displayToolName(step.toolName) === "todo";
}

/**
 * Fallback reconstruction from in-turn `todo` tool calls when an execution ran
 * without a separate `data-todo-list` snapshot (e.g. JSON mode or in-flight `plan`).
 */
export function extractTodoItemsFromSteps(
  steps: readonly ContentStep[],
): TodoBlockItem[] {
  let current: TodoBlockItem[] = [];
  let nextId = 1;
  const parseObj = (raw: unknown): Record<string, unknown> | null => {
    if (typeof raw === "string") {
      try {
        const parsed: unknown = JSON.parse(raw);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    }
    return raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  };
  for (const step of steps) {
    if (!isTodoStep(step)) continue;
    const outputObj = parseObj(step.output);
    const details =
      outputObj && typeof outputObj.details === "object" && outputObj.details
        ? (outputObj.details as Record<string, unknown>)
        : null;
    const fromDetails = details ? parseTodoBlockItems(details.todos) : null;
    if (fromDetails !== null) {
      current = fromDetails;
      nextId = current.reduce((max, item) => Math.max(max, item.id), 0) + 1;
      continue;
    }
    const inputObj = parseObj(step.input);
    if (!inputObj) continue;
    const action = inputObj.action;
    if (action === "clear") {
      current = [];
      nextId = 1;
    } else if (action === "plan") {
      const planned = parseTodoBlockItems(inputObj.steps ?? inputObj.todos);
      if (planned?.length) {
        current = planned;
        nextId = current.reduce((max, item) => Math.max(max, item.id), 0) + 1;
      }
    } else if (
      action === "add" &&
      typeof inputObj.text === "string" &&
      inputObj.text.trim()
    ) {
      const status =
        typeof inputObj.status === "string" &&
        VALID_TODO_BLOCK_STATUSES.has(inputObj.status)
          ? (inputObj.status as TodoBlockStatus)
          : undefined;
      current = [
        ...current,
        {
          id: nextId++,
          text: inputObj.text.trim(),
          done: status === "completed",
          ...(status ? { status } : {}),
        },
      ];
    } else if (action === "toggle" && typeof inputObj.id === "number") {
      current = current.map((item) =>
        item.id === inputObj.id
          ? {
              ...item,
              done: !item.done,
              ...(item.status
                ? { status: !item.done ? "completed" : "pending" }
                : {}),
            }
          : item,
      );
    } else if (action === "update") {
      const patches = Array.isArray(inputObj.updates)
        ? inputObj.updates
        : typeof inputObj.id === "number"
          ? [inputObj]
          : [];
      const patchById = new Map<number, Record<string, unknown>>();
      for (const patch of patches) {
        if (
          patch &&
          typeof patch === "object" &&
          typeof (patch as { id?: unknown }).id === "number"
        ) {
          patchById.set(
            (patch as { id: number }).id,
            patch as Record<string, unknown>,
          );
        }
      }
      if (patchById.size) {
        current = current.map((item) => {
          const patch = patchById.get(item.id);
          if (!patch) return item;
          const status =
            typeof patch.status === "string" &&
            VALID_TODO_BLOCK_STATUSES.has(patch.status)
              ? (patch.status as TodoBlockStatus)
              : item.status;
          const text =
            typeof patch.text === "string" && patch.text.trim()
              ? patch.text.trim()
              : item.text;
          const blocker =
            typeof patch.blocker === "string"
              ? patch.blocker.trim() || undefined
              : status && status !== "blocked"
                ? undefined
                : item.blocker;
          return {
            ...item,
            text,
            done: status ? status === "completed" : item.done,
            ...(status ? { status } : {}),
            ...(blocker ? { blocker } : {}),
          };
        });
      }
    }
  }
  return current;
}

/**
 * The conversation content model. `projectContent` in `./content-projection`
 * is its only producer; every consumer (console renderer, Markdown export)
 * switches exhaustively over `ContentBlock`, `ContentStep` and
 * `ProcessDataType`, so a new variant fails the type check until each surface
 * handles it.
 */
export const PROCESS_DATA_TYPES = [
  "data-subagent-activity",
  "data-hook-activity",
  "data-work-runtime",
] as const;
export type ProcessDataType = (typeof PROCESS_DATA_TYPES)[number];

export function isProcessDataType(type: string): type is ProcessDataType {
  return (PROCESS_DATA_TYPES as readonly string[]).includes(type);
}

export function assertNever(value: never): never {
  throw new Error(`Unhandled conversation content: ${JSON.stringify(value)}`);
}

export type ToolBlockStatus =
  | "running"
  | "awaiting"
  | "succeeded"
  | "failed"
  | "cancelled";

export type ContentStep =
  | {
      kind: "thinking";
      id: string;
      text: string;
      streaming: boolean;
      durationMs?: number;
    }
  | {
      kind: "tool";
      id: string;
      toolCallId: string;
      toolName: string;
      status: ToolBlockStatus;
      input?: unknown;
      output?: unknown;
      patch?: string;
      truncated?: boolean;
      firstChangedLine?: number;
      errorText?: string;
      durationMs?: number;
      /** Failed outside the model's view (e.g. a confirmed execution receipt). */
      platformFailure?: boolean;
    }
  /** A short remark the agent made between two process segments. */
  | { kind: "note"; id: string; text: string }
  | {
      kind: "data";
      id: string;
      partIndex: number;
      type: ProcessDataType;
      data: unknown;
    };

/** Display-only receipt state laid over a stored tool step (e.g. a confirmation). */
export type ContentToolOverride = {
  status?: ToolBlockStatus;
  input?: unknown;
  output?: unknown;
  errorText?: string;
  platformFailure?: boolean;
};

export type ContentBlock =
  | { kind: "todo-list"; id: string; todos: TodoBlockItem[] }
  | { kind: "text"; id: string; text: string; streaming: boolean }
  | { kind: "stream-rule"; id: string; trigger: StreamRuleTrigger }
  | { kind: "context-maintenance"; id: string; data: ContextMaintenance }
  | { kind: "advisor"; id: string; advisory: AdvisorSuggestions }
  | {
      kind: "process";
      id: string;
      status: "working" | "complete" | "failed" | "cancelled";
      steps: ContentStep[];
    }
  | {
      kind: "file";
      id: string;
      partIndex: number;
      url: string;
      textContent?: string;
      filename?: string;
      mediaType: string;
      producer?: string;
      size?: number;
    };

type ProcessStatus = Extract<ContentBlock, { kind: "process" }>["status"];

function dataStatus(data: unknown): ToolBlockStatus | undefined {
  if (!data || typeof data !== "object") return;
  const value = data as Record<string, unknown>;
  if (
    value.isError === true ||
    value.status === "failed" ||
    value.status === "timed_out"
  )
    return "failed";
  if (value.status === "cancelled" || value.result === "cancelled")
    return "cancelled";
  if (value.status === "running" || value.status === "working")
    return "running";
  return;
}

/** Recalculate after display-only receipt overrides or appended process steps. */
export function contentProcessStatus(
  steps: readonly ContentStep[],
  streaming: boolean,
  current = streaming,
): ProcessStatus {
  let cancelled = false;
  let pending = false;
  let awaiting = false;
  for (const step of steps) {
    const status =
      step.kind === "tool"
        ? step.status
        : step.kind === "data"
          ? dataStatus(step.data)
          : undefined;
    // Tool errors are results the model reads and handles (including a subagent's
    // tool); only runtime or platform-level failures fail the whole process.
    const modelResult =
      (step.kind === "tool" && !step.platformFailure) ||
      (step.kind === "data" &&
        (step.data as { type?: unknown } | null)?.type === "tool");
    if (status === "failed" && !modelResult) return "failed";
    if (status === "cancelled") cancelled = true;
    if (status === "running" || status === "awaiting") pending = true;
    if (status === "awaiting") awaiting = true;
  }
  if (awaiting || (streaming && (pending || (current && !cancelled))))
    return "working";
  if (cancelled || pending) return "cancelled";
  return "complete";
}

export function displayToolName(name: string): string {
  return name.replace(
    /^(?:(?:mcp__)?tp_\d+_[A-Za-z0-9_-]+__|mcp__s\d+_t\d+__)/,
    "",
  );
}

/** A Work tool record's label: the MCP server and its own tool name when known. */
export function workToolName(part: Readonly<Record<string, unknown>>): string {
  if (
    typeof part.deploymentName === "string" &&
    part.deploymentName &&
    typeof part.originalToolName === "string" &&
    part.originalToolName
  )
    return `${part.deploymentName} · ${part.originalToolName}`;
  if (typeof part.originalToolName === "string" && part.originalToolName)
    return part.originalToolName;
  return typeof part.toolName === "string" && part.toolName
    ? part.toolName
    : "Tool";
}

/** Live Work output streams text separately from activities; each activity
 * records the text length when it began, so the reply can be read in order.
 */
export function interleaveLiveText<
  T extends { type: string; textOffset?: number },
>(
  activities: readonly T[],
  text: string,
): Array<T | { type: "text"; text: string }> {
  const parts: Array<T | { type: "text"; text: string }> = [];
  let cursor = 0;
  for (const activity of activities) {
    const offset =
      typeof activity.textOffset === "number" &&
      Number.isFinite(activity.textOffset)
        ? Math.min(Math.max(activity.textOffset, cursor), text.length)
        : cursor;
    const segment = text.slice(cursor, offset);
    if (segment.trim()) parts.push({ type: "text", text: segment });
    cursor = offset;
    parts.push(activity);
  }
  const rest = text.slice(cursor);
  if (rest.trim()) parts.push({ type: "text", text: rest });
  return parts;
}

export type ReasoningOutline = {
  /** Heading above the prose. */
  title?: string;
  /** Newest heading anywhere in the text: what the model is doing now. */
  latestTitle?: string;
  /** Prose and any later sections beneath the heading. */
  body: string;
};

const REASONING_TITLE = /^\*\*(.+?)\*\*[ \t]*$/;
const OPEN_REASONING_TITLE = /^\*\*[^*]*\*?$/;

/**
 * Reasoning summaries (e.g. OpenAI Responses) are `**Title**` lines with optional
 * prose beneath; often the titles are all there is. Bare headings ahead of any
 * prose supersede one another. While streaming, the newest line may be a title
 * whose closing marker has not arrived yet.
 */
export function splitReasoning(
  text: string,
  streaming = false,
): ReasoningOutline {
  const lines = text.trim().split(/\r?\n/);
  const last = lines.length - 1;
  const openTail = streaming && OPEN_REASONING_TITLE.test(lines[last]);
  const titleAt = (index: number): string | undefined =>
    openTail && index === last
      ? lines[index].replace(/^\*\*|\*$/g, "").trim()
      : REASONING_TITLE.exec(lines[index])?.[1].trim();
  let title: string | undefined;
  let start = 0;
  for (; start <= last; start++) {
    if (!lines[start].trim()) continue;
    const found = titleAt(start);
    if (found === undefined) break;
    title = found || title;
  }
  let latestTitle = title;
  for (let index = last; index >= start; index--) {
    const found = titleAt(index);
    if (found) {
      latestTitle = found;
      break;
    }
  }
  return {
    title,
    latestTitle,
    body: lines
      .slice(start, openTail && start <= last ? last : undefined)
      .join("\n")
      .trim(),
  };
}

export function formatContentDuration(
  durationMs: number | undefined,
): string | null {
  if (
    durationMs === undefined ||
    !Number.isFinite(durationMs) ||
    durationMs < 0
  )
    return null;
  if (durationMs < 1_000) return `${Math.round(durationMs)} ms`;
  const seconds = durationMs / 1_000;
  return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} s`;
}

const SUMMARY_KEYS = [
  "command",
  "cmd",
  "query",
  "q",
  "path",
  "file_path",
  "filePath",
  "url",
  "pattern",
  "name",
] as const;

const PATH_KEYS: ReadonlySet<string> = new Set([
  "path",
  "file_path",
  "filePath",
]);
const SUMMARY_LENGTH = 120;
const PATH_SUMMARY_LENGTH = 72;
const SESSION_ROOT =
  /\/workspace\/conversations\/(?:conversation|context)-[0-9a-f]{64}(?:\/(?=\S))?/g;
const RUNTIME_ROOT =
  /\.toolplane\/runtimes\/[^/\s]+\/agents\/[^/\s]+\/(?:revisions\/[^/\s]+\/)?/g;

function summaryText(value: string, path: boolean): string | undefined {
  const text = value
    .replace(/\s+/g, " ")
    .trim()
    .replace(SESSION_ROOT, (root) => (root.endsWith("/") ? "" : "."))
    .replace(RUNTIME_ROOT, "…/");
  if (!path || text.length <= PATH_SUMMARY_LENGTH)
    return text.slice(0, SUMMARY_LENGTH) || undefined;
  return `${text.slice(0, 20)}…${text.slice(21 - PATH_SUMMARY_LENGTH)}`;
}

/** One-line argument hint so consecutive calls of the same tool stay distinguishable. */
export function toolInputSummary(value: unknown): string | undefined {
  let input = value;
  if (typeof value === "string") {
    try {
      input = JSON.parse(value);
    } catch {
      return summaryText(value, false);
    }
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const record = input as Record<string, unknown>;
  const key = SUMMARY_KEYS.find((name) => typeof record[name] === "string");
  const text =
    key !== undefined
      ? record[key]
      : Object.values(record).find((item) => typeof item === "string");
  return typeof text === "string"
    ? summaryText(text, key !== undefined && PATH_KEYS.has(key))
    : undefined;
}

export type ToolActionKind =
  | "read"
  | "list"
  | "search"
  | "edit"
  | "write"
  | "run"
  | "browse"
  | "delegate"
  | "todo"
  | "call"
  | "unknown";

/** Pi native and optional, desktop, sandbox and platform tool names. */
const TOOL_ACTIONS: Readonly<Record<string, ToolActionKind>> = {
  read: "read",
  read_file: "read",
  ls: "list",
  list_dir: "list",
  grep: "search",
  find: "search",
  glob: "search",
  web_search: "search",
  memory_recall: "search",
  edit: "edit",
  write: "write",
  write_file: "write",
  bash: "run",
  shell_exec: "run",
  process_exec: "run",
  eval: "run",
  browser: "browse",
  web_fetch: "browse",
  task: "delegate",
  todo: "todo",
};

/** Pi MCP aliases, ToolPlane MCP aliases and Work's "server · tool" labels. */
const MCP_TOOL = /^(?:mcp__|tp_\d+_)| · /;

export function toolActionKind(toolName: string): ToolActionKind {
  if (MCP_TOOL.test(toolName)) return "call";
  return Object.hasOwn(TOOL_ACTIONS, toolName)
    ? TOOL_ACTIONS[toolName]
    : "unknown";
}

export type ToolStepTarget =
  | {
      type: "file";
      /** Workspace-relative where the session root is known. */
      path: string;
      name: string;
      /** `L1-34` for a read window. */
      lines?: string;
      directory?: boolean;
    }
  | { type: "text"; text: string; code?: boolean };

export type ToolStepDescription = {
  kind: ToolActionKind;
  /** Display name for MCP calls and unknown tools. */
  name: string;
  target?: ToolStepTarget;
  added?: number;
  removed?: number;
};

function inputRecord(value: unknown): Record<string, unknown> | undefined {
  let input = value;
  if (typeof value === "string") {
    try {
      input = JSON.parse(value);
    } catch {
      return;
    }
  }
  return input && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : undefined;
}

function stringField(
  record: Readonly<Record<string, unknown>> | undefined,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = record?.[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

function fileTarget(
  value: string,
  lines?: string,
): Extract<ToolStepTarget, { type: "file" }> {
  const path =
    value
      .trim()
      .replace(SESSION_ROOT, (root) => (root.endsWith("/") ? "" : "."))
      .replace(RUNTIME_ROOT, "…/") || ".";
  const trimmed = path.replace(/\/+$/, "");
  return {
    type: "file",
    path,
    name: trimmed.slice(trimmed.lastIndexOf("/") + 1) || path,
    ...(lines ? { lines } : {}),
  };
}

function textTarget(
  value: string | undefined,
  code = false,
): ToolStepTarget | undefined {
  const text = value === undefined ? undefined : summaryText(value, false);
  return text ? { type: "text", text, ...(code ? { code } : {}) } : undefined;
}

/** Added and removed lines of a unified diff, counted in one pass without slicing. */
function patchLineCounts(patch: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  let inHunk = false;
  for (let start = 0; start < patch.length; ) {
    let end = patch.indexOf("\n", start);
    if (end < 0) end = patch.length;
    switch (patch.charCodeAt(start)) {
      case 64: // @
        if (patch.startsWith("@@", start)) inHunk = true;
        break;
      case 100: // d
        if (patch.startsWith("diff ", start)) inHunk = false;
        break;
      case 43: // +
        if (inHunk) added++;
        break;
      case 45: // -
        if (inHunk) removed++;
        break;
    }
    start = end + 1;
  }
  return { added, removed };
}

/** A tool step as an action, its object and extra facts for one display line. */
export function describeToolStep(step: {
  toolName: string;
  input?: unknown;
  patch?: string;
}): ToolStepDescription {
  const kind = toolActionKind(step.toolName);
  const name = displayToolName(step.toolName);
  const input = inputRecord(step.input);
  const path = stringField(input, "path", "file_path", "filePath");
  const summary = stringField(input, "description", "summary", "title");
  let target: ToolStepTarget | undefined;
  switch (kind) {
    case "read": {
      const offset = positiveInteger(input?.offset);
      const limit = positiveInteger(input?.limit);
      const start = offset ?? 1;
      const lines =
        offset === undefined && limit === undefined
          ? undefined
          : limit === undefined
            ? `L${start}`
            : `L${start}-${start + limit - 1}`;
      if (path) target = fileTarget(path, lines);
      break;
    }
    case "edit":
    case "write":
      if (path) target = fileTarget(path);
      break;
    case "list":
      if (path) target = { ...fileTarget(path), directory: true };
      break;
    case "search": {
      const query = stringField(input, "query", "q");
      target = query
        ? textTarget(query)
        : textTarget(stringField(input, "pattern", "glob"), true);
      break;
    }
    case "run": {
      const args = input?.args;
      const argv = Array.isArray(args)
        ? args.filter((arg) => typeof arg === "string").join(" ")
        : "";
      const runtime = stringField(input, "runtime");
      target = summary
        ? textTarget(summary)
        : textTarget(
            stringField(input, "command", "cmd", "code") ??
              (argv ? (runtime ? `${runtime} ${argv}` : argv) : undefined),
            true,
          );
      break;
    }
    case "delegate": {
      const tasks = input?.tasks;
      target = textTarget(
        summary ??
          (Array.isArray(tasks)
            ? tasks
                .map((task: unknown) =>
                  task && typeof task === "object"
                    ? stringField(
                        task as Record<string, unknown>,
                        "description",
                      )
                    : undefined,
                )
                .filter((task) => task !== undefined)
                .join(", ")
            : undefined),
      );
      break;
    }
    case "browse":
      target = textTarget(stringField(input, "url", "action"));
      break;
    case "call":
      target = textTarget(name);
      break;
    case "todo":
      break;
    case "unknown":
      target = textTarget(toolInputSummary(step.input));
      break;
    default:
      return assertNever(kind);
  }
  return {
    kind,
    name,
    ...(target ? { target } : {}),
    ...((kind === "edit" || kind === "write") && step.patch
      ? patchLineCounts(step.patch)
      : {}),
  };
}

const COMMAND_KEYS = ["command", "cmd"] as const;
/** Input fields a read or list row already shows as its target. */
const LOCATION_KEYS: ReadonlySet<string> = new Set([
  "path",
  "file_path",
  "filePath",
  "offset",
  "limit",
]);

export type ToolInputView =
  | { kind: "hidden" }
  | { kind: "command"; command: string; rest?: Record<string, unknown> }
  | { kind: "payload" };

/**
 * What a tool's details show of its input: nothing the row line already
 * says (a read's path), a command as the shell would show it, else the input.
 */
export function toolInputView(toolName: string, input: unknown): ToolInputView {
  if (input === undefined) return { kind: "hidden" };
  const record = inputRecord(input);
  if (!record) return { kind: "payload" };
  const keys = Object.keys(record);
  if (!keys.length) return { kind: "hidden" };
  const kind = toolActionKind(toolName);
  if (
    (kind === "read" || kind === "list") &&
    stringField(record, "path", "file_path", "filePath") &&
    keys.every((key) => LOCATION_KEYS.has(key))
  )
    return { kind: "hidden" };
  const commandKey =
    kind === "run"
      ? COMMAND_KEYS.find((key) => stringField(record, key))
      : undefined;
  if (!commandKey) return { kind: "payload" };
  const {
    [commandKey]: command,
    description: _description,
    summary: _summary,
    title: _title,
    ...rest
  } = record;
  return {
    kind: "command",
    command: command as string,
    ...(Object.keys(rest).length ? { rest } : {}),
  };
}

export type StepActionKind = ToolActionKind | "subagent" | "hook" | "runtime";

const DATA_ACTIONS: Readonly<Record<ProcessDataType, StepActionKind>> = {
  "data-subagent-activity": "subagent",
  "data-hook-activity": "hook",
  "data-work-runtime": "runtime",
};

/** Distinct action kinds of tool and data steps, in order of first appearance. */
export function stepActionKinds(
  steps: readonly ContentStep[],
): StepActionKind[] {
  const kinds = new Set<StepActionKind>();
  for (const step of steps) {
    if (step.kind === "tool") kinds.add(toolActionKind(step.toolName));
    else if (step.kind === "data") kinds.add(DATA_ACTIONS[step.type]);
  }
  return [...kinds];
}
