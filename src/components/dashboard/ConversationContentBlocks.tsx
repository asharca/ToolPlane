"use client";

import { memo, useId, useMemo, useState, type ReactNode } from "react";
import {
  AlertCircle,
  ChevronDown,
  FileText,
  Folder,
  Undo2,
} from "lucide-react";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
import { ProcessStep, useStepOpen } from "@/components/agents/process-step";
import { ThinkingShimmer } from "@/components/agents/loading-states/thinking-shimmer";
import { MessageTyping } from "@/components/agents/message";
import { ConversationFilePreview } from "@/components/dashboard/ConversationComposer";
import {
  AssistantMarkdown,
  assistantMarkdownComponents,
  StreamRuleNotice,
  ToolPayload,
} from "@/components/dashboard/ConversationMessage";
import { CopyButton } from "@/components/dashboard/CopyButton";
import { FileCategoryGlyph } from "@/components/dashboard/FilePreviewDialog";
import { SafeStreamdown } from "@/components/dashboard/SafeStreamdown";
import { ConversationToolDiff } from "./ConversationToolDiff";
import { ConversationToolOutput } from "@/components/dashboard/ConversationToolOutput";
import { useRuntimeErrorText } from "@/components/dashboard/useRuntimeErrorText";
import { SubagentActivity } from "./agents/SubagentActivity";
import { ConversationTodoLists } from "./ConversationTodoLists";
import { HookActivity, HookActivitySchema } from "./agents/HookActivity";
import { AdvisorSuggestionsCard } from "./agents/AdvisorSuggestionsCard";
import {
  assertNever,
  describeToolStep,
  displayToolName,
  splitReasoning,
  stepActionKinds,
  toolInputView,
  type ContentBlock,
  type ContentToolOverride,
  type ContentStep,
  type ReasoningOutline,
  type StepActionKind,
  type ToolStepTarget,
} from "@/lib/conversation/content-blocks";
import { projectContent } from "@/lib/conversation/content-projection";
import { fileVisualMeta } from "@/lib/file-preview";
import { cn } from "@/lib/utils";

type Props = {
  messageId: string;
  parts: readonly { type: string; [key: string]: unknown }[];
  streaming: boolean;
  activeLabel?: string;
  toolOverride?: (toolCallId: string) => ContentToolOverride | undefined;
  extraSteps?: ContentStep[];
  suppressEmptyProcessFailure?: boolean;
};

type ProcessBlock = Extract<ContentBlock, { kind: "process" }>;
type ToolStep = Extract<ContentStep, { kind: "tool" }>;
type DataStep = Extract<ContentStep, { kind: "data" }>;

/** Null when the record does not parse; the step then gets no row. */
function dataStepContent(
  step: DataStep,
  t: ReturnType<typeof useTranslations<"console.work">>,
  runtimeErrorText: ReturnType<typeof useRuntimeErrorText>,
): ReactNode | null {
  switch (step.type) {
    case "data-subagent-activity":
      return <SubagentActivity value={step.data} />;
    case "data-hook-activity": {
      const parsed = HookActivitySchema.safeParse(step.data);
      return parsed.success ? <HookActivity value={parsed.data} /> : null;
    }
    case "data-work-runtime": {
      const data = step.data as {
        runtimeKind?: string;
        status?: string;
        text?: string;
      };
      const runtime =
        data.runtimeKind === "pi-sdk" || data.runtimeKind === "pi"
          ? "Pi"
          : data.runtimeKind === "omp"
            ? "OMP"
            : data.runtimeKind === "claude-code"
              ? "Claude Code"
              : data.runtimeKind === "dsh"
                ? "DeepSeek Harness"
                : "—";
      if (data.status === "cancelled") {
        return (
          <p className="text-xs text-muted-foreground">
            {t("runtimeCancelled", { runtime })}
          </p>
        );
      }
      const text = typeof data.text === "string" ? data.text.trim() : "";
      if (text) {
        return (
          <p className="text-xs text-muted-foreground">
            {runtimeErrorText(text)?.text ??
              (t.has(`failures.${text}`) ? t(`failures.${text}`) : text)}
          </p>
        );
      }
      return null;
    }
    default:
      return assertNever(step.type);
  }
}

/** Tool payloads may already be serialized JSON; pretty-print instead of re-quoting. */
function formatPayload(value: unknown): string {
  if (typeof value !== "string") return JSON.stringify(value, null, 2) ?? "";
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === "object"
      ? JSON.stringify(parsed, null, 2)
      : value;
  } catch {
    return value;
  }
}

type ThinkingStep = Extract<ContentStep, { kind: "thinking" }>;
type NoteStep = Extract<ContentStep, { kind: "note" }>;
type TimelineStep =
  | { step: Exclude<ContentStep, ThinkingStep> }
  | { step: ThinkingStep; reasoning: ReasoningOutline };

/** Empty reasoning slots carry nothing, and a bare heading directly followed by
 * more reasoning was only a passing status; neither gets a row. */
function timelineSteps(steps: readonly ContentStep[]): TimelineStep[] {
  const shown: TimelineStep[] = [];
  let beforeReasoning = false;
  for (let index = steps.length - 1; index >= 0; index--) {
    const step = steps[index];
    if (step.kind !== "thinking") {
      shown.push({ step });
      beforeReasoning = false;
      continue;
    }
    const reasoning = splitReasoning(step.text, step.streaming);
    if (!reasoning.body && (!reasoning.title || beforeReasoning)) continue;
    shown.push({ step, reasoning });
    beforeReasoning = true;
  }
  return shown.reverse();
}

/**
 * A tool or data row; `thought` is the finished reasoning that led to the
 * call and `followUp` the brief reasoning on its result.
 */
type GroupEntry = {
  step: ToolStep | DataStep;
  thought?: string;
  followUp?: string;
};

type ProcessItem =
  | { kind: "thinking"; step: ThinkingStep; reasoning: ReasoningOutline }
  | { kind: "note"; step: NoteStep }
  | { kind: "group"; id: string; entries: GroupEntry[] };

/** Longer reasoning after a tool weighs more than that one result; it keeps a row. */
const BRIEF_THOUGHT_LENGTH = 200;

type ThinkingItem = Extract<ProcessItem, { kind: "thinking" }>;

/** Back-to-back finished reasoning reads as one thought. */
function joinThoughts(thoughts: readonly ThinkingItem[]): ThinkingItem {
  if (thoughts.length === 1) return thoughts[0];
  const text = thoughts.map(({ step }) => step.text.trim()).join("\n\n");
  let durationMs: number | undefined = 0;
  for (const { step } of thoughts)
    durationMs =
      durationMs === undefined || step.durationMs === undefined
        ? undefined
        : durationMs + step.durationMs;
  const step: ThinkingStep = {
    kind: "thinking",
    id: thoughts[0].step.id,
    text,
    streaming: false,
    ...(durationMs === undefined ? {} : { durationMs }),
  };
  return { kind: "thinking", step, reasoning: splitReasoning(text) };
}

/**
 * Finished reasoning right before a tool call explains that call, so it opens
 * with the tool's row instead of taking a row of its own; consecutive calls
 * then stay one group. Brief finished reasoning right after a call reads its
 * result and closes that row. Live and longer reasoning keep a row.
 */
function processItems(timeline: readonly TimelineStep[]): ProcessItem[] {
  const items: ProcessItem[] = [];
  let pending: ThinkingItem[] = [];
  const settle = () => {
    if (!pending.length) return;
    const thought = joinThoughts(pending);
    pending = [];
    const text = thought.step.text.trim();
    const last = items.at(-1);
    const entry = last?.kind === "group" ? last.entries.at(-1) : undefined;
    if (entry?.step.kind === "tool" && text.length <= BRIEF_THOUGHT_LENGTH) {
      entry.followUp = entry.followUp ? `${entry.followUp}\n\n${text}` : text;
      return;
    }
    items.push(thought);
  };
  for (const item of timeline) {
    if ("reasoning" in item) {
      if (item.step.streaming) {
        settle();
        items.push({ kind: "thinking", ...item });
      } else pending.push({ kind: "thinking", ...item });
      continue;
    }
    if (item.step.kind === "note") {
      settle();
      items.push({ kind: "note", step: item.step });
      continue;
    }
    let entry: GroupEntry = { step: item.step };
    if (item.step.kind === "tool" && pending.length) {
      const thought = joinThoughts(pending).step.text.trim();
      entry = { step: item.step, thought };
      pending = [];
    } else settle();
    const last = items.at(-1);
    if (last?.kind === "group") last.entries.push(entry);
    else items.push({ kind: "group", id: item.step.id, entries: [entry] });
  }
  settle();
  return items;
}

const reasoningTextClassName =
  "min-w-0 break-words text-xs leading-relaxed text-muted-foreground [&_:not(pre)>code]:text-[0.95em] [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_p+p]:mt-2 [&_strong]:font-medium [&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5";
const reasoningLinkSafety = { enabled: true };

function ReasoningText({ text }: { text: string }) {
  return (
    <SafeStreamdown
      assistant
      mode="static"
      components={assistantMarkdownComponents}
      preserveSoftBreaks
      linkSafety={reasoningLinkSafety}
    >
      {text}
    </SafeStreamdown>
  );
}

/** The newest reasoning heading stays the status while its tools run. */
function liveReasoningTitle(steps: readonly ContentStep[]): string | undefined {
  for (let index = steps.length - 1; index >= 0; index--) {
    const step = steps[index];
    if (step.kind === "tool") continue;
    if (step.kind !== "thinking") return;
    if (step.text.trim())
      return splitReasoning(step.text, step.streaming).latestTitle;
  }
  return;
}

/** "43 秒" / "3 分钟"; `precise` keeps one decimal below ten seconds. */
function useProcessDuration(): (
  durationMs: number,
  precise?: boolean,
) => string {
  const p = useTranslations("console.work.process");
  return (durationMs, precise = false) => {
    const seconds = Math.max(0, durationMs) / 1_000;
    if (precise && seconds < 9.95)
      return p("seconds", {
        count: Math.max(0.1, Math.round(seconds * 10) / 10),
      });
    const whole = Math.max(1, Math.round(seconds));
    return whole < 60
      ? p("seconds", { count: whole })
      : p("minutes", { count: Math.round(whole / 60) });
  };
}

/**
 * "查看了文件、运行了命令": the locale's list of the distinct action kinds. MCP
 * and unrecognized tools read the same to the user, so they share one label.
 */
function useActionSummary(): (kinds: readonly StepActionKind[]) => string {
  const p = useTranslations("console.work.process");
  const locale = useLocale();
  const list = useMemo(
    () => new Intl.ListFormat(locale, { type: "conjunction" }),
    [locale],
  );
  return (kinds) =>
    list.format(
      [
        ...new Set(kinds.map((kind) => (kind === "unknown" ? "call" : kind))),
      ].map((kind) => p(`group.${kind}`)),
    );
}

function ConversationThinkingStep({
  step,
  reasoning,
}: {
  step: ThinkingStep;
  reasoning: ReasoningOutline;
}) {
  const t = useTranslations("console.work");
  const p = useTranslations("console.work.process");
  const formatDuration = useProcessDuration();
  const [open, toggle] = useStepOpen(false);
  const text = step.text.trim();
  return (
    <ProcessStep
      open={open}
      onToggle={toggle}
      label={
        <span className="min-w-0 truncate">
          {step.streaming ? (
            <ThinkingShimmer className="font-normal">
              {reasoning.latestTitle ?? t("thinking")}
            </ThinkingShimmer>
          ) : step.durationMs !== undefined ? (
            p("thoughtFor", {
              duration: formatDuration(step.durationMs, true),
            })
          ) : (
            t("thought")
          )}
        </span>
      }
      details={text ? () => <ReasoningText text={text} /> : undefined}
      detailsClassName={cn(reasoningTextClassName, "pb-2 pl-4 pt-0.5")}
    />
  );
}

function ToolTarget({ target }: { target: ToolStepTarget }) {
  if (target.type === "text")
    return (
      <span
        title={target.text}
        className={cn(
          "min-w-0 truncate",
          target.code && "font-mono text-[12px]",
        )}
      >
        {target.text}
      </span>
    );
  return (
    <span title={target.path} className="flex min-w-0 items-center gap-1">
      {target.directory ? (
        <Folder aria-hidden="true" className="size-3.5 shrink-0" />
      ) : (
        <FileCategoryGlyph
          category={fileVisualMeta(target.name).category}
          className="size-3.5 shrink-0"
        />
      )}
      <span className="min-w-0 truncate">{target.name}</span>
      {target.lines ? (
        <span className="shrink-0 tabular-nums opacity-70">
          #{target.lines}
        </span>
      ) : null}
    </span>
  );
}

function ConversationToolStep({
  step,
  thought,
  followUp,
}: {
  step: ToolStep;
  thought?: string;
  followUp?: string;
}) {
  const t = useTranslations("console.agents");
  const work = useTranslations("console.work");
  const p = useTranslations("console.work.process");
  const common = useTranslations("common");
  // Model-visible tool errors are ordinary results, so only approvals and
  // platform-level failures start open; a reader's toggle always wins.
  const [open, toggle] = useStepOpen(
    step.status === "awaiting" ||
      (step.status === "failed" && step.platformFailure === true),
  );
  const { toolName, input, patch } = step;
  const description = useMemo(
    () => describeToolStep({ toolName, input, patch }),
    [toolName, input, patch],
  );
  const { kind, target, added, removed } = description;
  const inputView = useMemo(
    () => toolInputView(toolName, input),
    [toolName, input],
  );
  const running = step.status === "running" || step.status === "awaiting";
  const hasPatch = typeof patch === "string" && patch.length > 0;
  const action =
    kind === "unknown"
      ? running
        ? work("usingTool", { tool: description.name })
        : description.name
      : p(running ? `running.${kind}` : `done.${kind}`);
  return (
    <ProcessStep
      open={open}
      onToggle={toggle}
      tone={step.status === "failed" ? "failed" : "muted"}
      label={
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(kind === "unknown" ? "min-w-0 truncate" : "shrink-0")}
          >
            {running ? (
              <ThinkingShimmer className="font-normal">
                {action}
              </ThinkingShimmer>
            ) : (
              action
            )}
          </span>
          {target ? <ToolTarget target={target} /> : null}
          {added !== undefined && removed !== undefined ? (
            <span className="shrink-0 tabular-nums">
              <span className="text-emerald-600 dark:text-emerald-400">
                +{added}
              </span>{" "}
              <span className="text-rose-600 dark:text-rose-400">
                −{removed}
              </span>
            </span>
          ) : null}
          {step.status === "awaiting" || step.status === "cancelled" ? (
            <span className="shrink-0 opacity-70">
              ·{" "}
              {work(
                step.status === "awaiting" ? "toolAwaiting" : "toolCancelled",
              )}
            </span>
          ) : null}
        </span>
      }
      details={
        thought ||
        followUp ||
        inputView.kind !== "hidden" ||
        step.output !== undefined ||
        hasPatch ||
        step.errorText
          ? () => {
              const payload =
                inputView.kind === "command"
                  ? inputView.command
                  : inputView.kind === "payload"
                    ? formatPayload(step.input)
                    : undefined;
              return (
                <>
                  {thought ? (
                    <div className={reasoningTextClassName}>
                      <ReasoningText text={thought} />
                    </div>
                  ) : null}
                  {payload !== undefined ? (
                    <ToolPayload
                      label={
                        <span className="flex items-center justify-between gap-2">
                          <span>{t("toolInput")}</span>
                          <CopyButton
                            text={payload}
                            label={common("copy")}
                            iconOnly
                          />
                        </span>
                      }
                      language={inputView.kind === "command" ? "bash" : "json"}
                    >
                      {payload}
                    </ToolPayload>
                  ) : null}
                  {inputView.kind === "command" && inputView.rest ? (
                    <ToolPayload language="json">
                      {formatPayload(inputView.rest)}
                    </ToolPayload>
                  ) : null}
                  {patch ? (
                    <ConversationToolDiff
                      patch={patch}
                      truncated={step.truncated}
                      firstChangedLine={step.firstChangedLine}
                    />
                  ) : null}
                  {step.output !== undefined &&
                  (!hasPatch || step.status === "failed") ? (
                    <ConversationToolOutput
                      value={step.output}
                      label={t("toolOutput")}
                    />
                  ) : null}
                  {step.errorText ? (
                    <p
                      role="alert"
                      className="whitespace-pre-wrap text-sm text-destructive"
                    >
                      {step.errorText}
                    </p>
                  ) : null}
                  {followUp ? (
                    <div className={reasoningTextClassName}>
                      <ReasoningText text={followUp} />
                    </div>
                  ) : null}
                </>
              );
            }
          : undefined
      }
      detailsClassName="min-w-0 space-y-3 pb-2 pl-4 pt-1"
    />
  );
}

function ConversationStepGroup({
  entries,
  headless = false,
}: {
  entries: readonly GroupEntry[];
  /** The process heading already summarizes a group that is all it holds. */
  headless?: boolean;
}) {
  const t = useTranslations("console.work");
  const runtimeErrorText = useRuntimeErrorText();
  const summarize = useActionSummary();
  const [open, toggle] = useStepOpen(true);
  const rows = entries.map(({ step, thought, followUp }) =>
    step.kind === "tool" ? (
      <ConversationToolStep
        key={step.id}
        step={step}
        thought={thought}
        followUp={followUp}
      />
    ) : (
      <div key={step.id} className="min-w-0 py-0.5 text-[13px]">
        {dataStepContent(step, t, runtimeErrorText)}
      </div>
    ),
  );
  const single = headless || entries.length === 1;
  const running = entries.some(
    ({ step }) =>
      step.kind === "tool" &&
      (step.status === "running" || step.status === "awaiting"),
  );
  const summary = single
    ? ""
    : summarize(stepActionKinds(entries.map(({ step }) => step)));
  // A single step needs no heading; the tree stays put when a second arrives.
  return (
    <ProcessStep
      open={open}
      onToggle={toggle}
      label={
        single ? undefined : (
          <span className="min-w-0 truncate first-letter:uppercase">
            {running ? (
              <ThinkingShimmer className="font-normal">
                {summary}
              </ThinkingShimmer>
            ) : (
              summary
            )}
          </span>
        )
      }
      details={() => rows}
      detailsClassName={single ? "min-w-0" : "min-w-0 pl-4"}
    />
  );
}

function shallowEqual(a: object, b: object): boolean {
  const aKeys = Object.keys(a);
  return (
    aKeys.length === Object.keys(b).length &&
    aKeys.every(
      (key) =>
        (a as Record<string, unknown>)[key] ===
        (b as Record<string, unknown>)[key],
    )
  );
}

/**
 * Streaming re-projects the whole message on every increment, so settled
 * blocks arrive as new objects with the same content. Their motion layout and
 * presence children measure the DOM on each render; skip them unless a field
 * or step changed. Step payloads keep their references from the stored parts.
 */
const ConversationProcessBlock = memo(
  ConversationProcessBlockView,
  (prev, next) =>
    prev.activeLabel === next.activeLabel &&
    prev.suppressEmptyProcessFailure === next.suppressEmptyProcessFailure &&
    shallowEqual(
      { ...prev.block, steps: undefined },
      { ...next.block, steps: undefined },
    ) &&
    prev.block.steps.length === next.block.steps.length &&
    prev.block.steps.every((step, index) =>
      shallowEqual(step, next.block.steps[index]),
    ),
);

function ConversationProcessBlockView({
  block,
  activeLabel,
  suppressEmptyProcessFailure = false,
}: {
  block: ProcessBlock;
  activeLabel?: string;
  suppressEmptyProcessFailure?: boolean;
}) {
  const t = useTranslations("console.work");
  const p = useTranslations("console.work.process");
  const formatDuration = useProcessDuration();
  const summarize = useActionSummary();
  const runtimeErrorText = useRuntimeErrorText();
  const working = block.status === "working";
  const visibleTimeline = useMemo(
    () =>
      timelineSteps(block.steps).filter(
        ({ step }) =>
          step.kind !== "data" ||
          // The attached error card already says why this turn failed.
          (!(
            suppressEmptyProcessFailure && step.type === "data-work-runtime"
          ) &&
            dataStepContent(step, t, runtimeErrorText) != null),
      ),
    [block.steps, runtimeErrorText, suppressEmptyProcessFailure, t],
  );
  const items = useMemo(() => processItems(visibleTimeline), [visibleTimeline]);
  // Running, awaiting, failed and stopped work stays open; finished work folds
  // away. Once the reader toggles it, status changes no longer move it.
  const [open, toggle] = useStepOpen(block.status !== "complete");
  const current = block.steps.at(-1);
  const currentRunning =
    working &&
    ((current?.kind === "tool" &&
      (current.status === "running" || current.status === "awaiting")) ||
      (current?.kind === "thinking" && current.streaming));
  // Open, the steps below already show the current activity; the heading names
  // it only while folded, so the same line never appears twice.
  const label = open
    ? t("processing")
    : current?.kind === "tool" && current.status === "awaiting"
      ? t("toolAwaiting")
      : ((working ? liveReasoningTitle(block.steps) : undefined) ??
        (currentRunning
          ? current?.kind === "tool"
            ? t("usingTool", { tool: displayToolName(current.toolName) })
            : t("thinking")
          : (activeLabel ?? t("processing"))));
  // Finished reasoning on its own needs no nested row: the heading carries its
  // time and opening it shows the text itself.
  const thoughtsOnly =
    !working &&
    items.length > 0 &&
    items.every((item) => item.kind === "thinking");
  // One group needs no heading of its own under the process heading, and a
  // finished stretch that is one tool call is simply that call's row.
  const groups = items.filter(
    (item): item is Extract<ProcessItem, { kind: "group" }> =>
      item.kind === "group",
  );
  const lone =
    block.status === "complete" &&
    items.length === 1 &&
    groups[0]?.entries.length === 1 &&
    groups[0].entries[0].step.kind === "tool";
  const thoughtMs = thoughtsOnly
    ? items.reduce<number | undefined>(
        (sum, item) =>
          sum !== undefined &&
          item.kind === "thinking" &&
          item.step.durationMs !== undefined
            ? sum + item.step.durationMs
            : undefined,
        0,
      )
    : undefined;
  const kinds = stepActionKinds(visibleTimeline.map(({ step }) => step));
  // What was done, not how long: the reply heading carries the turn's time.
  const summary =
    block.status === "failed"
      ? t("processFailed")
      : block.status === "cancelled"
        ? t("processCancelled")
        : kinds.length
          ? summarize(kinds)
          : thoughtMs !== undefined
            ? p("thoughtFor", { duration: formatDuration(thoughtMs, true) })
            : block.steps.every((step) => step.kind === "thinking")
              ? t("thought")
              : t("processed");
  if (!working && visibleTimeline.length === 0) {
    if (block.status === "failed" && suppressEmptyProcessFailure) {
      return null;
    }
    if (block.status === "failed") {
      return (
        <div
          data-ui="conversation-process"
          data-state={block.status}
          className="inline-flex items-center gap-1.5 rounded-md bg-destructive/10 px-2 py-0.5 text-xs font-medium text-destructive"
        >
          <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" />
          <span>{summary}</span>
        </div>
      );
    }
    return (
      <div
        data-ui="conversation-process"
        data-state={block.status}
        className="text-xs text-muted-foreground first-letter:uppercase"
      >
        {summary}
      </div>
    );
  }
  return (
    <div
      data-ui="conversation-process"
      data-state={block.status}
      aria-busy={working}
      className="w-full min-w-0"
    >
      <ProcessStep
        size="header"
        open={open}
        onToggle={toggle}
        tone={block.status === "failed" && !working ? "failed" : "muted"}
        label={
          lone ? undefined : (
            <>
              {block.status === "failed" && !working ? (
                <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" />
              ) : null}
              <span className="min-w-0 truncate first-letter:uppercase">
                {working ? <ThinkingShimmer>{label}</ThinkingShimmer> : summary}
              </span>
            </>
          )
        }
        details={() =>
          items.map((item) => {
            switch (item.kind) {
              case "thinking":
                return thoughtsOnly ? (
                  <div key={item.step.id} className={reasoningTextClassName}>
                    <ReasoningText text={item.step.text.trim()} />
                  </div>
                ) : (
                  <ConversationThinkingStep
                    key={item.step.id}
                    step={item.step}
                    reasoning={item.reasoning}
                  />
                );
              case "note":
                return (
                  <div
                    key={item.step.id}
                    className="min-w-0 break-words py-1 text-[13px] text-muted-foreground"
                  >
                    <ReasoningText text={item.step.text} />
                  </div>
                );
              case "group":
                return (
                  <ConversationStepGroup
                    key={item.id}
                    entries={item.entries}
                    headless={groups.length === 1}
                  />
                );
              default:
                return assertNever(item);
            }
          })
        }
        detailsClassName={
          thoughtsOnly
            ? "min-w-0 space-y-2 pb-1 pl-4 pt-0.5"
            : "min-w-0 pb-1 pl-1 pt-0.5"
        }
      />
    </div>
  );
}

function ContextMaintenanceBlock({
  block,
}: {
  block: Extract<ContentBlock, { kind: "context-maintenance" }>;
}) {
  const t = useTranslations("console.conversationOperations");
  const format = useFormatter();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [visited, setVisited] = useState(false);
  const rewind = block.data.kind === "rewind";
  const Icon = rewind ? Undo2 : FileText;
  return (
    <div
      data-ui="conversation.context-maintenance"
      data-kind={block.data.kind}
      className="min-w-0 border-y border-border py-2 text-xs text-muted-foreground"
    >
      <button
        id={`${id}-trigger`}
        type="button"
        aria-expanded={open}
        aria-controls={`${id}-content`}
        onClick={() => {
          setOpen((value) => !value);
          setVisited(true);
        }}
        className="flex w-full min-w-0 flex-wrap items-center gap-2 rounded-md text-left outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Icon aria-hidden="true" className="size-3.5 shrink-0" />
        <span>{t(rewind ? "contextRewound" : "contextHandedOff")}</span>
        <time dateTime={block.data.at}>
          {format.dateTime(new Date(block.data.at), {
            dateStyle: "medium",
            timeStyle: "short",
          })}
        </time>
        <ChevronDown
          aria-hidden="true"
          className={cn(
            "ml-auto size-3.5 shrink-0 transition-transform motion-reduce:transition-none",
            open && "rotate-180",
          )}
        />
      </button>
      <AgentDisclosure
        id={`${id}-content`}
        role="region"
        aria-labelledby={`${id}-trigger ${id}-label`}
        open={open}
      >
        <span id={`${id}-label`} className="sr-only">
          {t(rewind ? "contextMaintenanceReport" : "contextMaintenanceSummary")}
        </span>
        {visited ? (
          <div className="min-w-0 break-words pt-3 text-foreground">
            <AssistantMarkdown
              text={
                block.data.kind === "rewind"
                  ? block.data.report
                  : block.data.summary
              }
            />
          </div>
        ) : null}
      </AgentDisclosure>
    </div>
  );
}

const ConversationTodoBlock = memo(
  ConversationTodoBlockView,
  (prev, next) =>
    prev.block.id === next.block.id &&
    JSON.stringify(prev.block.todos) === JSON.stringify(next.block.todos),
);

function ConversationTodoBlockView({
  block,
}: {
  block: Extract<ContentBlock, { kind: "todo-list" }>;
}) {
  return (
    <div data-ui="conversation-todo-list" className="space-y-2">
      <ConversationTodoLists todos={block.todos} />
    </div>
  );
}

/** One ordered display path for Assistant, Agent and Work UI-message parts. */
export function ConversationContentBlocks({
  messageId,
  parts,
  streaming,
  activeLabel,
  toolOverride,
  extraSteps,
  suppressEmptyProcessFailure = false,
}: Props): ReactNode {
  const t = useTranslations("console.agents");
  const work = useTranslations("console.work");
  const blocks = projectContent(messageId, parts, {
    streaming,
    toolOverride,
    extraSteps,
  });
  const hasContent = blocks.some(
    (block) => block.kind !== "text" || block.text.length > 0,
  );
  if (!hasContent && streaming)
    return activeLabel ? (
      // Stages such as sandbox preparation can take a while; name them.
      <div role="status" className="py-1 text-sm text-muted-foreground">
        <ThinkingShimmer>{activeLabel}</ThinkingShimmer>
      </div>
    ) : (
      <div
        role="status"
        aria-label={work("generatingReply")}
        className="py-1 text-muted-foreground"
      >
        <MessageTyping label={work("generatingReply")} />
      </div>
    );
  const nonFileBlocks = blocks.filter((block) => block.kind !== "file");
  const fileBlocks = blocks.filter(
    (block): block is Extract<ContentBlock, { kind: "file" }> =>
      block.kind === "file",
  );
  const maintenanceBlocks = nonFileBlocks.filter(
    (block): block is Extract<ContentBlock, { kind: "context-maintenance" }> =>
      block.kind === "context-maintenance",
  );
  const mainBlocks = nonFileBlocks.filter(
    (block) => block.kind !== "context-maintenance",
  );

  return (
    <div className="w-full min-w-0 space-y-3">
      {mainBlocks.map((block) => {
        switch (block.kind) {
          case "todo-list":
            return <ConversationTodoBlock key={block.id} block={block} />;
          case "stream-rule":
            return <StreamRuleNotice key={block.id} trigger={block.trigger} />;
          case "text":
            return block.text ? (
              <AssistantMarkdown
                key={block.id}
                text={block.text}
                streaming={block.streaming}
              />
            ) : null;
          case "advisor":
            return (
              <AdvisorSuggestionsCard
                key={block.id}
                advisory={block.advisory}
              />
            );
          case "process":
            return (
              <ConversationProcessBlock
                key={block.id}
                block={block}
                activeLabel={streaming ? activeLabel : undefined}
                suppressEmptyProcessFailure={
                  suppressEmptyProcessFailure &&
                  mainBlocks.filter((item) => item.kind === "process").at(-1)
                    ?.id === block.id
                }
              />
            );
          default:
            return assertNever(block);
        }
      })}
      {fileBlocks.length > 0 ? (
        <div
          data-ui="conversation-deliverables"
          className={cn(
            "grid gap-2 pt-1",
            fileBlocks.length > 1
              ? "grid-cols-1 sm:grid-cols-2"
              : "max-w-sm grid-cols-1",
          )}
        >
          {fileBlocks.map((block) => (
            <ConversationFilePreview
              key={block.id}
              artifactId={block.id}
              name={block.filename ?? t("attachment")}
              url={block.url || undefined}
              textContent={block.textContent}
              mimeType={block.mediaType}
              producer={block.producer}
              size={block.size}
              display="inline"
            />
          ))}
        </div>
      ) : null}
      {maintenanceBlocks.map((block) => (
        <ContextMaintenanceBlock key={block.id} block={block} />
      ))}
    </div>
  );
}
