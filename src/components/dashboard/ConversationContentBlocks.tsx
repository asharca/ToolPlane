"use client";

import { useAgentUiLabels } from "./agent-ui-labels";
import { useId, useMemo, useState, type ReactNode } from "react";
import {
  AlertCircle,
  Bot,
  Brain,
  ChevronDown,
  FileText,
  Undo2,
  Wrench,
  Zap,
} from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
import { ThinkingShimmer } from "@/components/agents/loading-states/thinking-shimmer";
import { MessageTyping } from "@/components/agents/message";
import { TodoList } from "@/components/agents/todo-list";
import { ToolResult } from "@/components/agents/tool-result";
import { ConversationFilePreview } from "@/components/dashboard/ConversationComposer";
import {
  AssistantMarkdown,
  assistantMarkdownComponents,
  StreamRuleNotice,
  ToolPayload,
  toolResultUnboundedHeight,
} from "@/components/dashboard/ConversationMessage";
import { CopyButton } from "@/components/dashboard/CopyButton";
import { SafeStreamdown } from "@/components/dashboard/SafeStreamdown";
import { ConversationToolDiff } from "./ConversationToolDiff";
import { ConversationToolOutput } from "@/components/dashboard/ConversationToolOutput";
import {
  SubagentActivity,
  SubagentSourceLabel,
  subagentSourceKey,
} from "./agents/SubagentActivity";
import { HookActivity, HookActivitySchema } from "./agents/HookActivity";
import { AdvisorSuggestionsCard } from "./agents/AdvisorSuggestionsCard";
import {
  ADVISOR_SUGGESTIONS_PART,
  AdvisorSuggestionsSchema,
} from "@/lib/agents/advisor";
import {
  assertNever,
  contentProcessStatus,
  displayToolName,
  splitReasoning,
  formatContentDuration,
  toolInputSummary,
  type ContentBlock,
  type ContentStep,
  type ReasoningOutline,
  type ToolBlockStatus,
} from "@/lib/conversation/content-blocks";
import { projectContent } from "@/lib/conversation/content-projection";
import { cn } from "@/lib/utils";

export type ContentToolOverride = {
  status?: ToolBlockStatus;
  input?: unknown;
  output?: unknown;
  errorText?: string;
  platformFailure?: boolean;
};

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
): ReactNode | null {
  switch (step.type) {
    case ADVISOR_SUGGESTIONS_PART: {
      const parsed = AdvisorSuggestionsSchema.safeParse(step.data);
      return parsed.success ? (
        <AdvisorSuggestionsCard advisory={parsed.data} />
      ) : null;
    }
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
      if (typeof data.text === "string" && data.text.trim()) {
        return (
          <p className="text-xs text-muted-foreground">{data.text.trim()}</p>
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

export { toolInputSummary };

type ThinkingStep = Extract<ContentStep, { kind: "thinking" }>;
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

function ConversationThinkingStep({
  reasoning: { title, body },
  streaming,
  durationMs,
}: {
  reasoning: ReasoningOutline;
  streaming: boolean;
  durationMs?: number;
}) {
  const t = useTranslations("console.work");
  const [expanded, setExpanded] = useState(false);
  const duration = formatContentDuration(durationMs);
  const durationLabel = duration ? (
    <span className="shrink-0 font-normal tabular-nums opacity-70">
      {duration}
    </span>
  ) : null;
  if (!body)
    return (
      <div className="flex items-baseline gap-2 py-1 text-xs font-medium leading-relaxed text-muted-foreground">
        <span className="min-w-0">{title}</span>
        {durationLabel}
      </div>
    );
  const heading =
    title ??
    (expanded || duration ? t(streaming ? "thinking" : "thought") : undefined);
  const previewText = body
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
  return (
    <div className="min-w-0 text-xs leading-relaxed text-muted-foreground">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className="group flex w-full items-start justify-between gap-2 rounded-md py-1 text-left outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="min-w-0 flex-1">
          {heading ? (
            <span className="flex items-baseline gap-2 font-medium">
              <span className="min-w-0">{heading}</span>
              {durationLabel}
            </span>
          ) : null}
          {expanded ? null : (
            <span className="line-clamp-2 whitespace-pre-wrap break-words">
              {previewText}
            </span>
          )}
        </span>
        <ChevronDown
          aria-hidden="true"
          className={cn(
            "mt-0.5 size-3.5 shrink-0 opacity-70 transition-transform group-hover:opacity-100 motion-reduce:transition-none",
            expanded && "rotate-180",
          )}
        />
      </button>
      {expanded ? (
        <div className="min-w-0 break-words pb-1 [&_:not(pre)>code]:text-[0.95em] [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_p+p]:mt-2 [&_strong]:font-medium [&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5">
          <SafeStreamdown
            assistant
            mode="static"
            components={assistantMarkdownComponents}
            preserveSoftBreaks
            linkSafety={{ enabled: true }}
          >
            {body}
          </SafeStreamdown>
        </div>
      ) : null}
    </div>
  );
}

function ConversationToolStep({ step }: { step: ToolStep }) {
  const agentUi = useAgentUiLabels();
  const t = useTranslations("console.agents");
  const work = useTranslations("console.work");
  const common = useTranslations("common");
  // Only the reader opens or closes a step; status changes never resize the transcript.
  // Model-visible tool errors are ordinary results, so only approvals and
  // platform-level failures start open.
  const [open, setOpen] = useState(
    step.status === "awaiting" ||
      (step.status === "failed" && step.platformFailure === true),
  );
  const hasPatch = typeof step.patch === "string" && step.patch.length > 0;
  // Collapsed steps skip payload formatting and code highlighting entirely.
  const input =
    !open || step.input === undefined ? undefined : formatPayload(step.input);
  return (
    // ToolResult is controlled without onOpenChange, so its status-driven
    // opens are ignored; only a click on its own header button toggles.
    <div
      onClickCapture={(event) => {
        const trigger = (event.target as Element).closest("button");
        if (trigger?.parentElement?.parentElement === event.currentTarget)
          setOpen((value) => !value);
      }}
    >
      <ToolResult
        tool={toolInputSummary(step.input)}
        title={displayToolName(step.toolName)}
        icon={<Wrench className="size-4" />}
        status={
          step.status === "succeeded"
            ? "success"
            : step.status === "failed"
              ? "error"
              : step.status === "cancelled"
                ? "cancelled"
                : "running"
        }
        meta={
          formatContentDuration(step.durationMs) ??
          (step.status === "awaiting" ? work("toolAwaiting") : undefined)
        }
        open={open}
        collapseOnComplete={false}
        maxHeight={toolResultUnboundedHeight}
        labels={agentUi.toolResult}
      >
        {open ? (
          <div className="space-y-3">
            {input !== undefined ? (
              <ToolPayload
                label={
                  <span className="flex items-center justify-between gap-2">
                    <span>{t("toolInput")}</span>
                    <CopyButton text={input} label={common("copy")} iconOnly />
                  </span>
                }
                language="json"
              >
                {input}
              </ToolPayload>
            ) : null}
            {step.patch ? (
              <ConversationToolDiff
                patch={step.patch}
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
          </div>
        ) : null}
      </ToolResult>
    </div>
  );
}

function ConversationProcessBlock({
  block,
  activeLabel,
  suppressEmptyProcessFailure = false,
}: {
  block: ProcessBlock;
  activeLabel?: string;
  suppressEmptyProcessFailure?: boolean;
}) {
  const t = useTranslations("console.work");
  const id = useId();
  const working = block.status === "working";
  const visibleTimeline = useMemo(
    () =>
      timelineSteps(block.steps).filter(
        ({ step }) => step.kind !== "data" || dataStepContent(step, t) != null,
      ),
    [block.steps, t],
  );
  const [open, setOpen] = useState(
    (block.status === "failed" || block.status === "cancelled") &&
      visibleTimeline.length > 0,
  );
  // Steps mount on first open and then keep their own disclosure state.
  const [visited, setVisited] = useState(open);
  const toolCount = block.steps.filter((step) => step.kind === "tool").length;
  const current = block.steps.at(-1);
  const currentRunning =
    working &&
    ((current?.kind === "tool" &&
      (current.status === "running" || current.status === "awaiting")) ||
      (current?.kind === "thinking" && current.streaming));
  const label =
    current?.kind === "tool" && current.status === "awaiting"
      ? t("toolAwaiting")
      : ((working ? liveReasoningTitle(block.steps) : undefined) ??
        (currentRunning
          ? current?.kind === "tool"
            ? t("usingTool", { tool: displayToolName(current.toolName) })
            : t("thinking")
          : (activeLabel ?? t("processing"))));
  const summary =
    block.status === "failed"
      ? t("processFailed")
      : block.status === "cancelled"
        ? t("processCancelled")
        : toolCount
          ? t("toolsUsed", { count: toolCount })
          : block.steps.every((step) => step.kind === "thinking")
            ? t("thought")
            : t("processed");
  // Advisor-only messages are visible records, not a collapsed execution summary.
  if (
    block.steps.every(
      (step) => step.kind === "data" && step.type === ADVISOR_SUGGESTIONS_PART,
    )
  ) {
    return (
      <div className="space-y-3">
        {block.steps.map((step) =>
          step.kind === "data" ? (
            <div key={step.id}>{dataStepContent(step, t)}</div>
          ) : null,
        )}
      </div>
    );
  }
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
        className="text-xs text-muted-foreground"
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
      <button
        id={`${id}-trigger`}
        type="button"
        aria-expanded={open}
        aria-controls={`${id}-content`}
        onClick={() => {
          setOpen((value) => !value);
          setVisited(true);
        }}
        className={cn(
          "group flex min-h-7 min-w-0 max-w-full items-center gap-1.5 rounded-lg text-left text-sm font-medium outline-none transition-colors focus-visible:ring-1 focus-visible:ring-border",
          block.status === "failed"
            ? "text-destructive/90 hover:text-destructive"
            : "text-muted-foreground hover:text-foreground",
        )}
      >
        {block.status === "failed" && !working ? (
          <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" />
        ) : null}
        <span className="min-w-0 truncate">
          {working ? <ThinkingShimmer>{label}</ThinkingShimmer> : summary}
        </span>
        {visibleTimeline.length > 1 && (working || !toolCount) ? (
          <span className="shrink-0 text-xs font-normal tabular-nums text-muted-foreground/70">
            ({visibleTimeline.length})
          </span>
        ) : null}
        <ChevronDown
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 transition-transform motion-reduce:transition-none",
            open && "rotate-180",
          )}
        />
      </button>
      <AgentDisclosure
        id={`${id}-content`}
        role="region"
        aria-labelledby={`${id}-trigger`}
        open={open}
      >
        {visited ? (
          <ul className="m-0! list-none! space-y-1 p-0! py-2!">
            {visibleTimeline.map((item) => {
              const { step } = item;
              const content =
                step.kind === "data" ? dataStepContent(step, t) : undefined;
              if (step.kind === "data" && content == null) return null;
              return (
                <li
                  key={step.id}
                  className="relative ml-2 min-w-0 list-none! border-l border-border/60 pb-2 pl-4 last:pb-0"
                >
                  {step.kind === "tool" ? (
                    <ConversationToolStep step={step} />
                  ) : (
                    <>
                      <span
                        aria-hidden="true"
                        className="absolute -left-2 top-1.5 grid size-4 place-items-center bg-background text-muted-foreground"
                      >
                        {step.kind === "thinking" ? (
                          <Brain className="size-3.5" />
                        ) : step.type === "data-subagent-activity" ? (
                          <Bot className="size-3.5" />
                        ) : (
                          <Zap className="size-3.5" />
                        )}
                      </span>
                      {"reasoning" in item ? (
                        <ConversationThinkingStep
                          reasoning={item.reasoning}
                          streaming={item.step.streaming}
                          durationMs={item.step.durationMs}
                        />
                      ) : (
                        content
                      )}
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        ) : null}
      </AgentDisclosure>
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

function ConversationTodoBlock({
  block,
}: {
  block: Extract<ContentBlock, { kind: "todo-list" }>;
}) {
  const t = useTranslations("console.work.nativeUi");
  const agentUi = useAgentUiLabels();
  const groups = [
    ...new Map(
      block.todos.map((todo) => {
        const phase = todo.phase ?? "";
        return [
          JSON.stringify([subagentSourceKey(todo.source), phase]),
          { phase, source: todo.source },
        ] as const;
      }),
    ).entries(),
  ];
  return (
    <div data-ui="conversation-todo-list" className="space-y-2">
      {groups.map(([key, { phase, source }]) => (
        <TodoList
          key={key}
          defaultOpen
          collapseOnComplete={false}
          labels={agentUi.todoList}
          title={
            source ? (
              <>
                <SubagentSourceLabel source={source} /> · {phase || t("todos")}
              </>
            ) : (
              phase || t("todos")
            )
          }
          items={block.todos
            .filter(
              (todo) =>
                subagentSourceKey(todo.source) === subagentSourceKey(source) &&
                (todo.phase ?? "") === phase,
            )
            .map((todo) => ({
              id: String(todo.id),
              title: <span title={todo.text}>{todo.text}</span>,
              status:
                todo.status === "in_progress"
                  ? "in-progress"
                  : todo.status === "abandoned"
                    ? "cancelled"
                    : todo.status === "completed" || (!todo.status && todo.done)
                      ? "completed"
                      : "pending",
              detail:
                todo.status || todo.blocker ? (
                  <span className="whitespace-pre-wrap break-words">
                    {todo.status ? t(`todoStatus.${todo.status}`) : null}
                    {todo.blocker ? (
                      <span className="block text-amber-700 dark:text-amber-400">
                        {t("blocker", { reason: todo.blocker })}
                      </span>
                    ) : null}
                  </span>
                ) : undefined,
            }))}
        />
      ))}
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
  const blocks = projectContent(messageId, parts, { streaming });
  for (const block of blocks) {
    if (block.kind !== "process") continue;
    block.steps = block.steps.map((step) => {
      if (step.kind !== "tool") return step;
      const override = toolOverride?.(step.toolCallId);
      return override ? { ...step, ...override } : step;
    });
  }
  if (extraSteps?.length) {
    const process = blocks.findLast((block) => block.kind === "process");
    if (process?.kind === "process") process.steps.push(...extraSteps);
    else
      blocks.push({
        kind: "process",
        id: `${messageId}:process:receipts`,
        status: "complete",
        steps: [...extraSteps],
      });
  }
  blocks.forEach((block, index) => {
    if (block.kind === "text") {
      block.streaming &&= index === blocks.length - 1;
      return;
    }
    if (block.kind !== "process") return;
    block.status = contentProcessStatus(
      block.steps,
      streaming,
      index === blocks.length - 1,
    );
  });
  const hasContent = blocks.some(
    (block) => block.kind !== "text" || block.text.length > 0,
  );
  if (!hasContent && streaming)
    return (
      <div role="status" className="py-1 text-sm text-muted-foreground">
        {activeLabel ? (
          <ThinkingShimmer>{activeLabel}</ThinkingShimmer>
        ) : (
          <MessageTyping label={work("generatingReply")} />
        )}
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
