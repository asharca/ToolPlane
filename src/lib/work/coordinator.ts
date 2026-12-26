import { logSystemEvent } from "@/lib/observability/system";
import "server-only";
import {
  assertLocalRuntimeDaemon,
  runtimeCanOperate,
  trackRuntimeOperation,
} from "@/lib/runtime/ownership-state";
import { isWebOnlyRole } from "@/lib/runtime/role";
import { withLogContext, enrichLogContext } from "@/lib/observability/context";
import { recordEvent } from "@/lib/observability/events";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { A2A_LIMITS } from "@/lib/a2a/model";
import { getAgentConcurrencySettings } from "@/lib/admin/settings";
import { generateWorkSessionTitle } from "@/lib/agents/conversation-naming";
import { workTurnContext } from "@/lib/agents/execution/work-turn-context";
import { persistAgentPromptInvocation } from "@/lib/agents/prompt-invocation";
import type { SandboxRuntimeActivity } from "@/lib/agents/sandbox-runtime";
import type { AgentExecutionStage } from "@/lib/agents/execution-stages";
import { taskRuntimeFailure } from "@/lib/agents/runtime-failure";
import {
  formatWorkFailure,
  workFailures,
  type WorkFailureValue,
} from "./failures";
import { updateWorkSessionStatus } from "./lifecycle";
import { finalizeWorkSessionCancellation } from "./sessions";
import {
  STREAM_RULE_TRIGGER_PART,
  type StreamRuleTrigger,
} from "@/lib/agents/stream-rules";
import {
  COMMAND_RESULT_PART,
  RUNTIME_COMMANDS_PART,
  RUNTIME_USAGE_PART,
  parseRuntimeCommand,
} from "@/lib/agents/runtime-commands";
import type {
  ParsedRuntimeCommand,
  RuntimeCommand,
  RuntimeCommandResult,
  RuntimeUsage,
} from "@/lib/agents/runtime-commands";
import {
  CONTEXT_MAINTENANCE_PART,
  type ContextMaintenance,
} from "@/lib/agents/context-maintenance";
import {
  runAgentEntry,
  agentEntryResult,
  agentEntryRuntimeParts,
} from "@/lib/agents/execution/entries";
import { nativeUiView } from "@/lib/agents/execution/native-ui";
import {
  TODO_LIST_PART,
  type TodoBlockItem,
} from "@/lib/conversation/content-blocks";
import {
  captureReplyArtifacts,
  listReplyArtifacts,
  replyArtifactParts,
  type CapturedArtifact,
} from "@/lib/agents/execution/reply-artifacts";
import type { ContextUsageSnapshot } from "@/lib/context-usage";
import {
  BUDGET_WARNING_PART,
  type BudgetWarning,
} from "@/lib/agents/budget-warning";
import {
  agentMessageModelOverride,
  AGENT_TURN_MODEL_PART,
} from "@/lib/agents/turn-model";
import { deploymentLabel } from "@/lib/workspace/deployment-label";
import {
  finishWorkOutput,
  observeWorkRuntime,
  publishWorkActivity,
  publishWorkBudgetWarning,
  publishWorkExecutionStage,
  publishWorkStreamRule,
  publishWorkOutput,
  publishWorkMessageQueue,
  discardWorkOutput,
  resetWorkMessageOutput,
  registerWorkRun,
  startWorkOutput,
  unregisterWorkRun,
} from "./run-control";

const MAX_REASONING_CHARACTERS = 40_000;

type RuntimeSnapshot = {
  providerId?: string | null;
  model?: string | null;
  deploymentIds?: string[];
  scopedTokenId?: string | null;
};

type RuntimeMessage = {
  id: string;
  role: string;
  parts: Array<{
    type: string;
    text?: string;
    toolName?: string;
    input?: unknown;
    output?: unknown;
    isError?: boolean;
    providerMetadata?: unknown;
    filename?: unknown;
  }>;
};

type WorkToolPart = {
  type: "work-tool";
  toolCallId: string;
  toolName: string;
  deploymentName?: string;
  originalToolName?: string;
  durationMs?: number;
  /** Wall-clock epoch ms observed by the coordinator. */
  startedAt?: number;
  completedAt?: number;
  input: unknown;
  output?: unknown;
  patch?: string;
  truncated?: boolean;
  firstChangedLine?: number;
  isError: boolean;
  status: "running" | "completed" | "failed" | "cancelled";
  source?: SandboxRuntimeActivity["source"];
};

type WorkTracePart =
  | WorkToolPart
  | {
      type: "reasoning";
      text: string;
      state: "done";
      source?: SandboxRuntimeActivity["source"];
      startedAt?: number;
      completedAt?: number;
    }
  | {
      type: "text";
      text: string;
      state: "done";
      startedAt?: number;
      completedAt?: number;
    }
  | {
      type: "work-runtime";
      runtimeKind: string;
      status: "completed" | "failed" | "cancelled";
      /** Why this turn failed; the session only keeps its latest failure. */
      text?: WorkFailureValue;
    };

type WorkProcessPart = Exclude<WorkTracePart, { type: "work-runtime" }>;

/** Bounded so a long turn cannot grow its persisted timing part without limit. */
const MAX_STAGE_MARKS = 2_000;

type WorkTurnTiming = {
  startedAt: number;
  completedAt: number;
  durationMs: number;
  approvalWaitMs?: number;
  runtimeKind: string;
  modelName?: string;
  /** Execution stage transitions; the console derives the turn's waterfall from them. */
  stages?: Array<{ stage: AgentExecutionStage; at: number }>;
};

type CoordinatorState = {
  draining: boolean;
  nextAlertSync?: number;
  syncingAlerts?: boolean;
  stopping?: boolean;
  active: Set<string>;
  /** Work ID → Agent ID for the per-Agent admin limit. */
  activeAgents?: Map<string, string>;
  titleGenerations?: Set<string>;
  timer?: ReturnType<typeof setInterval>;
  reconciled: boolean;
};

const coordinatorGlobal = globalThis as unknown as {
  __workCoordinator?: CoordinatorState;
};
const state = coordinatorGlobal.__workCoordinator ?? {
  draining: false,
  active: new Set<string>(),
  reconciled: false,
};
coordinatorGlobal.__workCoordinator = state;
state.titleGenerations ??= new Set<string>();
const pendingTitles = state.titleGenerations;
state.activeAgents ??= new Map<string, string>();
const activeAgents = state.activeAgents;

export function isWorkSessionTitlePending(workSessionId: string) {
  return pendingTitles.has(workSessionId);
}

function snapshot(value: Prisma.JsonValue | null): RuntimeSnapshot {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as RuntimeSnapshot)
    : {};
}

function abortError(signal: AbortSignal) {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("Work cancelled");
}

async function appendAssistantResult(
  tx: Prisma.TransactionClient,
  conversationId: string,
  trace: WorkTracePart[],
  contextUsage?: ContextUsageSnapshot,
  timing?: WorkTurnTiming,
  metadata: Prisma.InputJsonValue[] = [],
  files: readonly Prisma.InputJsonValue[] = [],
) {
  const parts: Prisma.InputJsonValue[] = [
    ...metadata,
    ...(trace as unknown as Prisma.InputJsonValue[]),
    ...files,
    ...(contextUsage
      ? [
          {
            type: "data-context-usage",
            data: contextUsage,
          } as Prisma.InputJsonValue,
        ]
      : []),
    ...(timing
      ? [{ type: "data-work-timing", data: timing } as Prisma.InputJsonValue]
      : []),
  ];
  if (!parts.length) return;
  const user = await tx.message.findFirst({
    where: { conversationId, role: "user", supersededAt: null },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { piTurnLeafId: true },
  });
  const previous = await tx.message.findFirst({
    where: { conversationId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { createdAt: true },
  });
  await tx.message.create({
    data: {
      conversationId,
      role: "assistant",
      createdAt: new Date(
        Math.max(Date.now(), (previous?.createdAt.getTime() ?? 0) + 1),
      ),
      parts,
      piEntryId: user?.piTurnLeafId,
      textCharacters: trace.reduce(
        (total, part) => total + (part.type === "text" ? part.text.length : 0),
        0,
      ),
    },
  });
}

async function executeWork(workSessionId: string) {
  const work = await db.workSession.findUnique({
    where: { id: workSessionId },
    include: {
      conversation: {
        include: {
          messages: {
            where: { supersededAt: null },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: 1,
            select: { id: true, role: true, parts: true },
          },
        },
      },
    },
  });
  if (!work) {
    finishWorkOutput(workSessionId);
    return;
  }
  enrichLogContext({
    workspaceId: work.workspaceId,
    agentId: work.agentId,
    runId: work.id,
    conversationId: work.conversationId,
  });
  if (work.status === "cancelling") {
    if (await finalizeWorkSessionCancellation(work.workspaceId, work.id))
      finishWorkOutput(work.id);
    return;
  }
  if (work.status !== "running") {
    finishWorkOutput(work.id);
    return;
  }
  const controller = new AbortController();
  registerWorkRun(work.id, controller);
  const runStartedAt = work.turnStartedAt?.getTime() ?? Date.now();
  const initialSnapshot = snapshot(work.runtimeSnapshot);
  // The session keeps its checklist across turns; a turn records it only when it changed.
  const initialTodos = JSON.stringify(nativeUiView(work.uiProjection).todos);
  const latest = work.conversation.messages[0];
  const last = (
    latest?.role === "user"
      ? latest
      : (await workTurnContext(work.conversationId, 1, false)).messages.at(-1)
  ) as RuntimeMessage | undefined;
  const turnOverride = agentMessageModelOverride(last?.parts);
  const initialModelName =
    turnOverride?.model ?? initialSnapshot.model ?? undefined;
  startWorkOutput(work.id, {
    startedAt: runStartedAt,
    runtimeKind: work.runtimeKind,
    ...(initialModelName ? { modelName: initialModelName } : {}),
  });
  publishWorkActivity(work.id, {
    id: "runtime",
    type: "runtime",
    status: "running",
    runtimeKind: work.runtimeKind,
  });
  const toolTrace = new Map<string, WorkToolPart>();
  const toolStartedAt = new Map<string, number>();
  const trace: WorkProcessPart[] = [];
  let reasoningText = "";
  let activeReasoningText = "";
  let activeReasoningId: string | null = null;
  let activeReasoningSource: SandboxRuntimeActivity["source"];
  let reasoningSequence = 0;
  let reasoningActive = false;
  let activeReasoningStartedAt: number | undefined;
  const stageMarks: NonNullable<WorkTurnTiming["stages"]> = [];
  let failureCode: WorkFailureValue = "WORK_EXECUTION_FAILED";
  let replyText: string | undefined;
  let contextUsage: ContextUsageSnapshot | undefined;
  let budgetWarning: BudgetWarning | undefined;
  let commands: RuntimeCommand[] | undefined;
  let usage: RuntimeUsage | undefined;
  let executedCommand: ParsedRuntimeCommand | null = null;
  let commandResult: RuntimeCommandResult | undefined;
  let latestTodos: TodoBlockItem[] = [];
  const streamRuleTriggers = new Map<string, StreamRuleTrigger>();
  const contextMaintenance: ContextMaintenance[] = [];
  const runtimeMetadata = (): Prisma.InputJsonValue[] => [
    ...(latestTodos.length
      ? [
          {
            type: TODO_LIST_PART,
            data: { todos: latestTodos },
          } as Prisma.InputJsonValue,
        ]
      : []),
    ...(budgetWarning
      ? [
          {
            type: BUDGET_WARNING_PART,
            data: budgetWarning,
          } as Prisma.InputJsonValue,
        ]
      : []),
    ...Array.from(
      streamRuleTriggers.values(),
      (data) =>
        ({ type: STREAM_RULE_TRIGGER_PART, data }) as Prisma.InputJsonValue,
    ),
    ...(initialModelName &&
    (turnOverride?.providerId ?? initialSnapshot.providerId)
      ? [
          {
            type: AGENT_TURN_MODEL_PART,
            data: usage?.actualModel ?? {
              providerId:
                turnOverride?.providerId ?? initialSnapshot.providerId,
              model: initialModelName,
            },
          } as Prisma.InputJsonValue,
        ]
      : []),
    ...(commands
      ? [
          {
            type: RUNTIME_COMMANDS_PART,
            data: { runtimeKind: work.runtimeKind, commands },
          } as Prisma.InputJsonValue,
        ]
      : []),
    ...(usage
      ? [{ type: RUNTIME_USAGE_PART, data: usage } as Prisma.InputJsonValue]
      : []),
    ...(commandResult
      ? [
          {
            type: COMMAND_RESULT_PART,
            data: commandResult,
          } as Prisma.InputJsonValue,
        ]
      : []),
    ...contextMaintenance.map((marker) => ({
      type: CONTEXT_MAINTENANCE_PART,
      data: marker,
    })),
  ];
  let deploymentNames = new Map<string, string>();
  let resolvedDeploymentIds: string[] = [];

  const turnTiming = (completedAt = Date.now()): WorkTurnTiming => {
    const modelName =
      usage?.actualModel?.model ?? contextUsage?.modelName ?? initialModelName;
    return {
      startedAt: runStartedAt,
      completedAt,
      durationMs: Math.max(0, completedAt - runStartedAt),
      runtimeKind: work.runtimeKind,
      ...(modelName ? { modelName } : {}),
      ...(stageMarks.length ? { stages: stageMarks } : {}),
    };
  };

  const finishReasoning = () => {
    if (!reasoningActive) return;
    reasoningActive = false;
    const text = activeReasoningText;
    const id = activeReasoningId ?? `reasoning:${++reasoningSequence}`;
    const completedAt = Date.now();
    const startedAt = activeReasoningStartedAt ?? completedAt;
    if (text)
      trace.push({
        type: "reasoning",
        text,
        state: "done",
        ...(activeReasoningSource ? { source: activeReasoningSource } : {}),
        startedAt,
        completedAt,
      });
    activeReasoningText = "";
    activeReasoningId = null;
    activeReasoningStartedAt = undefined;
    publishWorkActivity(work.id, {
      id,
      type: "reasoning",
      status: "completed",
      ...(text ? { text } : {}),
      ...(activeReasoningSource ? { source: activeReasoningSource } : {}),
      startedAt,
      completedAt,
    });
    activeReasoningSource = undefined;
  };
  const onActivity = (activity: SandboxRuntimeActivity) => {
    if (activity.type === "reasoning") {
      if (activeReasoningSource?.subagentId !== activity.source?.subagentId)
        finishReasoning();
      activeReasoningSource = activity.source;
      if (!reasoningActive && activity.status === "running") {
        reasoningActive = true;
        activeReasoningId = `reasoning:${++reasoningSequence}`;
        activeReasoningStartedAt = Date.now();
      }
      if (activity.delta && reasoningText.length < MAX_REASONING_CHARACTERS) {
        const delta = activity.delta.slice(
          0,
          MAX_REASONING_CHARACTERS - reasoningText.length,
        );
        reasoningText += delta;
        activeReasoningText += delta;
      }
      if (activity.status === "running") {
        publishWorkActivity(work.id, {
          id: activeReasoningId ?? `reasoning:${++reasoningSequence}`,
          type: "reasoning",
          status: "running",
          ...(activeReasoningText ? { text: activeReasoningText } : {}),
          ...(activity.source ? { source: activity.source } : {}),
        });
      } else if (reasoningActive || activeReasoningText) {
        reasoningActive = true;
        finishReasoning();
      } else {
        const text = activity.delta?.slice(0, MAX_REASONING_CHARACTERS) ?? "";
        const at = Date.now();
        if (text)
          trace.push({
            type: "reasoning",
            text,
            state: "done",
            ...(activity.source ? { source: activity.source } : {}),
            startedAt: at,
            completedAt: at,
          });
        publishWorkActivity(work.id, {
          id: `reasoning:${++reasoningSequence}`,
          type: "reasoning",
          status: "completed",
          ...(text ? { text } : {}),
          ...(activity.source ? { source: activity.source } : {}),
          startedAt: at,
          completedAt: at,
        });
      }
      return;
    }
    finishReasoning();
    if (!activity.toolCallId) return;
    const previous = toolTrace.get(activity.toolCallId);
    const candidateDeploymentId = activity.deploymentId;
    const deploymentId =
      candidateDeploymentId &&
      resolvedDeploymentIds.includes(candidateDeploymentId)
        ? candidateDeploymentId
        : undefined;
    const deploymentName = deploymentId
      ? (deploymentNames.get(deploymentId) ?? previous?.deploymentName)
      : previous?.deploymentName;
    const originalToolName = deploymentId
      ? (activity.originalToolName ?? previous?.originalToolName)
      : previous?.originalToolName;
    const now = Date.now();
    if (
      activity.status === "running" &&
      !toolStartedAt.has(activity.toolCallId)
    )
      toolStartedAt.set(activity.toolCallId, now);
    const startedAt = toolStartedAt.get(activity.toolCallId);
    const reportedDurationMs =
      typeof activity.durationMs === "number" &&
      Number.isFinite(activity.durationMs) &&
      activity.durationMs >= 0
        ? Math.round(activity.durationMs)
        : undefined;
    const durationMs =
      activity.status === "running"
        ? previous?.durationMs
        : (previous?.durationMs ??
          reportedDurationMs ??
          (startedAt === undefined ? undefined : Math.max(0, now - startedAt)));
    const completedAt =
      activity.status === "running"
        ? previous?.completedAt
        : (previous?.completedAt ?? now);
    const partStartedAt =
      startedAt ??
      previous?.startedAt ??
      (completedAt === undefined ? undefined : completedAt - (durationMs ?? 0));
    const part: WorkToolPart = {
      type: "work-tool",
      toolCallId: activity.toolCallId,
      toolName: activity.toolName ?? previous?.toolName ?? "Tool",
      ...(deploymentName ? { deploymentName } : {}),
      ...(originalToolName ? { originalToolName } : {}),
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(partStartedAt === undefined ? {} : { startedAt: partStartedAt }),
      ...(completedAt === undefined ? {} : { completedAt }),
      input:
        activity.input === undefined
          ? (previous?.input ?? null)
          : activity.input,
      ...(activity.output === undefined ? {} : { output: activity.output }),
      ...(activity.patch === undefined
        ? {}
        : {
            patch: activity.patch,
            truncated: activity.truncated === true,
            firstChangedLine: activity.firstChangedLine,
          }),
      isError: activity.status === "failed" || activity.isError === true,
      status: activity.status,
      ...((activity.source ?? previous?.source)
        ? { source: activity.source ?? previous?.source }
        : {}),
    };
    const next = previous ? Object.assign(previous, part) : part;
    if (!previous) {
      toolTrace.set(activity.toolCallId, next);
      trace.push(next);
    }
    publishWorkActivity(work.id, {
      id: `tool:${activity.toolCallId}`,
      type: "tool",
      status: activity.status,
      toolCallId: activity.toolCallId,
      toolName: next.toolName,
      ...(next.source ? { source: next.source } : {}),
      ...(next.deploymentName ? { deploymentName: next.deploymentName } : {}),
      ...(next.originalToolName
        ? { originalToolName: next.originalToolName }
        : {}),
      ...(next.durationMs === undefined ? {} : { durationMs: next.durationMs }),
      ...(next.startedAt === undefined ? {} : { startedAt: next.startedAt }),
      ...(next.completedAt === undefined
        ? {}
        : { completedAt: next.completedAt }),
      input: next.input,
      ...(next.output === undefined ? {} : { output: next.output }),
      ...(next.patch === undefined
        ? {}
        : {
            patch: next.patch,
            truncated: next.truncated,
            firstChangedLine: next.firstChangedLine,
          }),
      isError: next.isError,
    });
  };
  const settleUnfinishedTools = (status: "failed" | "cancelled") => {
    for (const [toolCallId, part] of toolTrace) {
      if (part.status !== "running") continue;
      const startedAt = toolStartedAt.get(toolCallId);
      const completedAt = Date.now();
      const durationMs =
        part.durationMs ??
        (startedAt === undefined
          ? undefined
          : Math.max(0, completedAt - startedAt));
      const settled = Object.assign(part, {
        status,
        isError: status === "failed",
        completedAt,
        ...(durationMs === undefined ? {} : { durationMs }),
      } as const);
      publishWorkActivity(work.id, {
        id: `tool:${toolCallId}`,
        type: "tool",
        status,
        toolCallId,
        toolName: settled.toolName,
        ...(settled.source ? { source: settled.source } : {}),
        ...(settled.deploymentName
          ? { deploymentName: settled.deploymentName }
          : {}),
        ...(settled.originalToolName
          ? { originalToolName: settled.originalToolName }
          : {}),
        ...(settled.durationMs === undefined
          ? {}
          : { durationMs: settled.durationMs }),
        ...(settled.startedAt === undefined
          ? {}
          : { startedAt: settled.startedAt }),
        completedAt,
        input: settled.input,
        isError: settled.isError,
      });
    }
  };
  /** The final reply text comes from the committed task; streamed segments only
   * place it among the process parts. Without a matching stream, keep it last.
   * An interrupted turn commits no reply, so what was streamed is all there is. */
  const traceParts = (
    replyText?: string,
    runtimeStatus: "completed" | "failed" | "cancelled" = "completed",
  ): WorkTracePart[] => {
    const streamed = trace
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("");
    const compact = (value: string) => value.replace(/\s+/g, "");
    const keepStreamed =
      replyText === undefined ||
      (Boolean(replyText) && compact(streamed) === compact(replyText));
    const parts = trace.flatMap<WorkTracePart>((part) => {
      if (part.type !== "text") return [part];
      const text = part.text.trim();
      return keepStreamed && text ? [{ ...part, text }] : [];
    });
    if (replyText && !keepStreamed)
      parts.push({ type: "text", text: replyText, state: "done" });
    return runtimeStatus === "completed" &&
      parts.some((part) => part.type !== "text")
      ? parts
      : [
          ...parts,
          {
            type: "work-runtime",
            runtimeKind: work.runtimeKind,
            status: runtimeStatus,
            ...(runtimeStatus === "failed" ? { text: failureCode } : {}),
          },
        ];
  };
  try {
    const stillRunning = await db.workSession.count({
      where: { id: work.id, status: "running" },
    });
    if (!stillRunning) return;
    if (
      work.runtimeKind !== "pi-sdk" ||
      work.legacyRevisionUnresolved ||
      !work.agentRevisionId ||
      work.conversation.legacyRevisionUnresolved ||
      work.conversation.agentRevisionId !== work.agentRevisionId
    ) {
      failureCode = "WORK_READ_ONLY";
      throw new Error(workFailures.text(failureCode));
    }
    if (!work.a2aActorId) {
      failureCode = "WORK_IDENTITY_UNAVAILABLE";
      throw new Error(workFailures.text(failureCode));
    }
    // Labels are display metadata, not authority. The admitted worker resolves and
    // intersects the pinned Work resources with current permissions before execution.
    resolvedDeploymentIds = snapshot(work.runtimeSnapshot).deploymentIds ?? [];
    if (resolvedDeploymentIds.length) {
      const deployments = await db.deployment.findMany({
        where: {
          workspaceId: work.workspaceId,
          id: { in: resolvedDeploymentIds },
        },
        select: {
          id: true,
          serverId: true,
          name: true,
          source: true,
          sourceRef: true,
          server: { select: { name: true } },
        },
      });
      deploymentNames = new Map(
        deployments.map((deployment) => [
          deployment.id,
          deploymentLabel(deployment).name,
        ]),
      );
    }

    let replyFiles: CapturedArtifact[];
    {
      const commandText =
        last?.role === "user"
          ? last.parts
              .filter((part) => part.type === "text" && !("reference" in part))
              .map((part) => part.text ?? "")
              .join("\n")
          : "";
      executedCommand = parseRuntimeCommand(commandText, work.runtimeKind);
      if (!last?.id || last.role !== "user") {
        failureCode = "WORK_MESSAGE_UNAVAILABLE";
        throw new Error(workFailures.text(failureCode));
      }
      const stopObserving = observeWorkRuntime(work.id, {
        onTextDelta: (delta) => {
          finishReasoning();
          const last = trace.at(-1);
          const at = Date.now();
          if (last?.type === "text") {
            last.text += delta;
            last.completedAt = at;
          } else
            trace.push({
              type: "text",
              text: delta,
              state: "done",
              startedAt: at,
              completedAt: at,
            });
          publishWorkOutput(work.id, delta);
        },
        onTextDiscarded: (characters) => {
          let remaining = characters;
          for (let index = trace.length - 1; index >= 0 && remaining; index--) {
            const part = trace[index];
            if (part.type !== "text") continue;
            const dropped = Math.min(remaining, part.text.length);
            remaining -= dropped;
            part.text = part.text.slice(0, -dropped);
            if (!part.text) trace.splice(index, 1);
          }
          discardWorkOutput(work.id, characters);
        },
        onActivity,
        onStreamRule: (trigger) => {
          streamRuleTriggers.set(trigger.id, trigger);
          publishWorkStreamRule(work.id, trigger);
        },
        onMessageQueue: (queue) => publishWorkMessageQueue(work.id, queue),
        onTodos: (next) => {
          latestTodos = next;
        },
        queuedReplyParts: (assistantText) => {
          finishReasoning();
          return [
            ...(latestTodos.length
              ? [{ type: TODO_LIST_PART, data: { todos: latestTodos } }]
              : []),
            ...traceParts(assistantText).filter(
              (part) => part.type !== "work-runtime",
            ),
          ] as unknown as Prisma.InputJsonValue[];
        },
        onQueuedMessage: () => {
          trace.length = 0;
          toolTrace.clear();
          toolStartedAt.clear();
          resetWorkMessageOutput(work.id);
        },
        onExecutionStage: (stage) => {
          if (stageMarks.length < MAX_STAGE_MARKS)
            stageMarks.push({ stage, at: Date.now() });
          publishWorkExecutionStage(work.id, stage);
        },
        onContextUsage: (next) => {
          contextUsage = next;
        },
        onCommands: (next) => {
          commands = next;
        },
        onUsage: (next) => {
          usage = next;
        },
        onCommandResult: (next) => {
          commandResult = next;
        },
        onContextMaintenance: (marker) => {
          contextMaintenance.push(marker);
        },
      });
      try {
        const result = await runAgentEntry({
          kind: "work",
          sourceId: work.id,
          workspaceId: work.workspaceId,
          agentId: work.agentId,
          actorId: work.a2aActorId,
          ...(typeof initialSnapshot.scopedTokenId === "string" &&
          initialSnapshot.scopedTokenId
            ? { scopedTokenId: initialSnapshot.scopedTokenId }
            : {}),
          messageId: last.id,
          text:
            commandText.trim() ||
            last.parts
              .flatMap((part) => {
                if (part.type === "text" && part.text?.trim())
                  return [part.text.trim()];
                if (part.type === "file" || part.type === "image") {
                  const filename =
                    (typeof part.filename === "string"
                      ? part.filename.trim()
                      : "") || "attachment";
                  return [`[Attached file: ${filename.slice(0, 240)}]`];
                }
                return [];
              })
              .join("\n")
              .slice(0, A2A_LIMITS.inputCharacters),
          modelOverride: turnOverride,
          signal: controller.signal,
          onBudgetWarning: (warning) => {
            budgetWarning = warning;
            publishWorkBudgetWarning(work.id, warning);
          },
          onActivity: (activity) => {
            // Native activities already stream from the leased executor above.
            if (activity.toolCallId?.startsWith("platform-child:"))
              onActivity(activity);
          },
          onPromptInvocation: (invocation) =>
            persistAgentPromptInvocation({
              conversationId: work.conversationId,
              messageId: last.id,
              invocation,
            }),
        });
        const runtimeFailure = taskRuntimeFailure(result.task);
        if (runtimeFailure && workFailures.is(runtimeFailure.code)) {
          failureCode = formatWorkFailure({
            code: runtimeFailure.code,
            reason: runtimeFailure.reason,
          });
        }
        replyText = agentEntryResult(result.task, result.path).trim();
        replyFiles = await captureReplyArtifacts({
          workspaceId: work.workspaceId,
          conversationId: work.conversationId,
          uploaderId: work.a2aActorId,
          privateEntry: true,
          entryTaskId: result.task.id,
          artifacts: await listReplyArtifacts(result.task.id),
          signal: controller.signal,
        });
        failureCode = "WORK_EXECUTION_FAILED";
        // Durable metadata also covers a task that completed before this observer attached.
        for (const part of agentEntryRuntimeParts(result.task)) {
          if (part.type === RUNTIME_COMMANDS_PART)
            commands = part.data.commands;
          else if (part.type === RUNTIME_USAGE_PART) usage = part.data;
          else if (part.type === COMMAND_RESULT_PART) commandResult = part.data;
          else if (part.type === TODO_LIST_PART && part.data.todos.length)
            latestTodos = part.data.todos;
          else if (part.type === STREAM_RULE_TRIGGER_PART)
            streamRuleTriggers.set(part.data.id, part.data);
          else if (
            part.type === CONTEXT_MAINTENANCE_PART &&
            !contextMaintenance.some(
              (marker) =>
                marker.kind === part.data.kind && marker.at === part.data.at,
            )
          )
            contextMaintenance.push(part.data);
        }
      } finally {
        stopObserving();
      }
    }
    if (controller.signal.aborted) throw abortError(controller.signal);
    finishReasoning();
    settleUnfinishedTools("failed");
    // The reply and the transition must survive a restart together. Claim the
    // row before writing so a concurrent stop cannot acquire a success reply.
    await db.$transaction(async (tx) => {
      const updated = await updateWorkSessionStatus(
        tx,
        { id: work.id, workspaceId: work.workspaceId, status: "running" },
        {
          status: "idle",
          result: null,
          error: null,
          waitingQuestion: null,
          completedAt: new Date(),
        },
      );
      if (!updated.count) throw new Error("Work is no longer running.");
      await appendAssistantResult(
        tx,
        work.conversationId,
        traceParts(replyText),
        contextUsage,
        turnTiming(),
        runtimeMetadata(),
        replyArtifactParts(replyFiles),
      );
    });
    publishWorkActivity(work.id, {
      id: "runtime:final",
      type: "runtime",
      status: "completed",
      runtimeKind: work.runtimeKind,
    });

    if (!executedCommand && !pendingTitles.has(work.id)) {
      pendingTitles.add(work.id);
      void generateWorkSessionTitle(
        work.workspaceId,
        work.agentId,
        work.conversationId,
      )
        .catch((error) =>
          logSystemEvent("work.title.generate_failed", {
            domain: "agent",
            level: "warn",
            runId: work.id,
            error,
          }),
        )
        .finally(() => pendingTitles.delete(work.id));
    }
  } catch (error) {
    finishReasoning();
    // A lost commit acknowledgement must not append a second reply. Only an
    // unsettled row can still accept a trace. The persisted stop wins even if
    // the daemon has not received its abort signal yet.
    if (
      controller.signal.aborted ||
      replyText !== undefined ||
      (failureCode === "WORK_EXECUTION_FAILED" &&
        trace.some(
          (part) => part.type === "work-tool" && part.status === "running",
        ))
    )
      failureCode = "WORK_INTERRUPTED";
    const running = {
      id: work.id,
      workspaceId: work.workspaceId,
      status: "running",
    } as const;
    const failure = {
      status: "failed",
      error: failureCode,
      completedAt: new Date(),
    } as const;
    let runtimeStatus: "failed" | "cancelled" = "failed";
    try {
      const saved = await db.$transaction<"failed" | "cancelled" | null>(
        async (tx) => {
          const [current] = await tx.$queryRaw<
            { status: string; uiProjection: Prisma.JsonValue }[]
          >`SELECT status::text AS status, "uiProjection" FROM "WorkSession"
          WHERE id = ${work.id} AND "workspaceId" = ${work.workspaceId}
          AND status IN ('running', 'cancelling') FOR UPDATE`;
          if (!current) return null;
          const status =
            current.status === "cancelling" ? "cancelled" : "failed";
          if (status === "failed")
            await updateWorkSessionStatus(tx, running, failure);
          settleUnfinishedTools(status);
          if (!latestTodos.length) {
            const projected = nativeUiView(current.uiProjection).todos;
            if (projected.length && JSON.stringify(projected) !== initialTodos)
              latestTodos = projected;
          }
          await appendAssistantResult(
            tx,
            work.conversationId,
            traceParts(status === "cancelled" ? undefined : replyText, status),
            contextUsage,
            turnTiming(),
            runtimeMetadata(),
          );
          return status;
        },
      );
      if (!saved) return;
      runtimeStatus = saved;
    } catch (traceError) {
      logSystemEvent("work.activity.persist_failed", {
        domain: "runtime",
        runId: work.id,
        error: traceError,
      });
      await updateWorkSessionStatus(db, running, failure);
    }
    publishWorkActivity(work.id, {
      id: "runtime:final",
      type: "runtime",
      status: runtimeStatus,
      runtimeKind: work.runtimeKind,
    });
    await recordEvent({
      domain: "agent",
      eventName: "work.run.failed",
      runId: work.id,
      outcome: runtimeStatus === "cancelled" ? "cancelled" : "error",
      error,
      durationMs: Date.now() - runStartedAt,
    });
  } finally {
    unregisterWorkRun(workSessionId, controller);
    const finalized = await finalizeWorkSessionCancellation(
      work.workspaceId,
      work.id,
    );
    if (
      finalized ||
      !(await db.workSession.count({
        where: {
          id: work.id,
          workspaceId: work.workspaceId,
          status: "cancelling",
        },
      }))
    )
      finishWorkOutput(workSessionId);
  }
}

async function runClaimedWork(workSessionId: string) {
  try {
    await trackRuntimeOperation(() =>
      withLogContext(
        { runId: workSessionId },
        () => executeWork(workSessionId),
        true,
      ),
    );
  } catch (error) {
    logSystemEvent("work.run.execution_failed", {
      domain: "runtime",
      runId: workSessionId,
      error,
    });
  } finally {
    state.active.delete(workSessionId);
    activeAgents.delete(workSessionId);
    kickWorkCoordinator();
  }
}

async function claimNextWork(
  saturatedAgentIds: string[],
): Promise<{ id: string; agentId: string } | null> {
  while (true) {
    const work = await db.workSession.findFirst({
      where: {
        status: "queued",
        id: { notIn: [...state.active] },
        runtimeKind: { in: ["pi-sdk"] },
        agentRevisionId: { not: null },
        legacyRevisionUnresolved: false,
        agentId: { notIn: saturatedAgentIds },
        conversation: {
          agentRevisionId: { not: null },
          legacyRevisionUnresolved: false,
        },
      },
      orderBy: { createdAt: "asc" },
      select: { id: true, startedAt: true, agentId: true },
    });
    if (!work) return null;
    const claimed = await updateWorkSessionStatus(
      db,
      { id: work.id, status: "queued" },
      {
        status: "running",
        error: null,
        waitingQuestion: null,
        ...(!work.startedAt ? { startedAt: new Date() } : {}),
        turnStartedAt: new Date(),
      },
    );
    if (claimed.count) return { id: work.id, agentId: work.agentId };
  }
}

async function drainWorkQueue() {
  if (
    isWebOnlyRole() ||
    state.draining ||
    state.stopping ||
    !runtimeCanOperate()
  )
    return;
  state.draining = true;
  if (!state.syncingAlerts && Date.now() >= (state.nextAlertSync ?? 0)) {
    state.syncingAlerts = true;
    state.nextAlertSync = Date.now() + 5000;
    void import("./inbox-channel")
      .then(({ deliverInboxAlerts }) => deliverInboxAlerts())
      .catch((error) =>
        logSystemEvent("work.inbox.delivery_failed", {
          domain: "runtime",
          error,
        }),
      )
      .finally(() => {
        state.syncingAlerts = false;
      });
  }
  try {
    const stopping = await db.workSession.findMany({
      where: { status: "cancelling", id: { notIn: [...state.active] } },
      select: { id: true, workspaceId: true },
    });
    for (const work of stopping) {
      if (await finalizeWorkSessionCancellation(work.workspaceId, work.id))
        finishWorkOutput(work.id);
    }
    // Work obeys the admin Agent concurrency limits; a saturated Agent's Work
    // stays queued without blocking other Agents.
    const limits = await getAgentConcurrencySettings();
    while (
      !state.stopping &&
      runtimeCanOperate() &&
      state.active.size < limits.maxTotal
    ) {
      const perAgent = new Map<string, number>();
      for (const agentId of activeAgents.values())
        perAgent.set(agentId, (perAgent.get(agentId) ?? 0) + 1);
      const work = await claimNextWork(
        [...perAgent]
          .filter(([, count]) => count >= limits.maxPerAgent)
          .map(([agentId]) => agentId),
      );
      if (!work) break;
      state.active.add(work.id);
      activeAgents.set(work.id, work.agentId);
      void runClaimedWork(work.id).catch((error) =>
        logSystemEvent("work.run.finalize_failed", {
          domain: "runtime",
          runId: work.id,
          error,
        }),
      );
    }
  } finally {
    state.draining = false;
  }
}

export function kickWorkCoordinator() {
  if (isWebOnlyRole()) {
    void import("@/lib/runtime/daemon-client")
      .then(({ daemonRpc }) => daemonRpc.workKick())
      .catch((error) =>
        logSystemEvent("work.queue.kick_rpc_failed", {
          domain: "runtime",
          error,
        }),
      );
    return;
  }
  void drainWorkQueue().catch((error) =>
    logSystemEvent("work.queue.drain_failed", { domain: "runtime", error }),
  );
}

export async function startWorkCoordinator() {
  assertLocalRuntimeDaemon();
  if (!state.reconciled) {
    const now = new Date();
    await db.$transaction(async (tx) => {
      await updateWorkSessionStatus(
        tx,
        { status: "running" },
        {
          status: "failed",
          error: "WORK_INTERRUPTED",
          completedAt: now,
          uiLease: null,
        },
      );
      await updateWorkSessionStatus(
        tx,
        { status: "forking" },
        { status: "archived" },
      );
    });
    state.reconciled = true;
  }
  // ponytail: single-node poller; add Postgres leases only when a second runtime worker exists.
  if (!state.timer) {
    state.timer = setInterval(kickWorkCoordinator, 1_000);
    state.timer.unref?.();
  }
  kickWorkCoordinator();
}

export function stopWorkCoordinator() {
  state.stopping = true;
  if (state.timer) clearInterval(state.timer);
  for (const id of state.active) {
    void import("./run-control").then(({ abortWorkRun }) => abortWorkRun(id));
  }
}
