import "server-only";
import type { Prisma } from "@prisma/client";
import { parseEvolutionPayload } from "@/lib/agents/evolution/schemas";
import { db } from "@/lib/db";
import { redactText } from "@/lib/observability/redaction";
import {
  extractMessageText,
  FeedbackServiceError,
  parseFeedbackAttachments,
} from "./service";

export const EVAL_SIGNAL_SOURCE_KINDS = [
  "feedback",
  "message_feedback",
  "tool_approval",
] as const;

export type EvalSignalSourceKind = (typeof EVAL_SIGNAL_SOURCE_KINDS)[number];

export type PromoteToEvalCaseInput = {
  workspaceId: string;
  agentId: string;
  actorId: string;
  sourceKind: EvalSignalSourceKind;
  sourceId: string;
};

export type PromotedEvalCase = {
  id: string;
  key: string;
  sourceKind: EvalSignalSourceKind;
  sourceId: string;
  created: boolean;
  name: string;
  input: string;
  expected: string;
  criterion: "rubric";
};

export function evalSignalKey(
  sourceKind: EvalSignalSourceKind,
  sourceId: string,
): string {
  return `signal:${sourceKind}:${sourceId}`;
}

function boundedText(value: string, maxLength: number): string {
  const clean = redactText(value).trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, maxLength - 1).trimEnd()}…`;
}

function extractSnapshotUserText(snapshot: unknown): string {
  if (!snapshot || typeof snapshot !== "object") return "";
  const record = snapshot as {
    history?: Array<{ role?: string; parts?: unknown[] }>;
    status?: { message?: { parts?: unknown[] } };
  };
  const partsToText = (parts: unknown[] | undefined): string => {
    if (!Array.isArray(parts)) return "";
    return parts
      .flatMap((part) => {
        if (!part || typeof part !== "object") return [];
        const item = part as { text?: unknown; content?: { value?: unknown } };
        if (typeof item.text === "string" && item.text.trim()) {
          return [item.text.trim()];
        }
        if (
          item.content &&
          typeof item.content === "object" &&
          typeof item.content.value === "string" &&
          item.content.value.trim()
        ) {
          return [item.content.value.trim()];
        }
        return [];
      })
      .join("\n");
  };
  if (Array.isArray(record.history)) {
    for (let i = record.history.length - 1; i >= 0; i--) {
      const msg = record.history[i];
      if (msg?.role === "user" || msg?.role === "ROLE_USER") {
        const text = partsToText(msg.parts);
        if (text) return text;
      }
    }
  }
  return partsToText(record.status?.message?.parts);
}

async function latestConversationUserMessage(
  conversationId: string,
  agentId: string,
  workspaceId: string,
  maxSequence?: number,
): Promise<string> {
  const message = await db.message.findFirst({
    where: {
      conversationId,
      role: "user",
      supersededAt: null,
      ...(maxSequence !== undefined ? { sequence: { lte: maxSequence } } : {}),
      conversation: {
        agentId,
        agent: { workspaceId },
      },
    },
    orderBy: [{ sequence: "desc" }, { createdAt: "desc" }],
    select: { parts: true },
  });
  return message ? extractMessageText(message.parts) : "";
}

async function buildFeedbackCaseData(input: PromoteToEvalCaseInput) {
  const feedback = await db.feedback.findFirst({
    where: {
      id: input.sourceId,
      workspaceId: input.workspaceId,
      agentId: input.agentId,
    },
  });
  if (!feedback) {
    throw new FeedbackServiceError(
      404,
      "FEEDBACK_NOT_FOUND",
      "Feedback record not found for this agent.",
    );
  }

  const attachments = parseFeedbackAttachments(feedback.conversationSnippet);
  const snippetUsers = (attachments.conversationSnippet ?? [])
    .filter((item) => item.role === "user" && item.text.trim())
    .map((item) => item.text.trim());

  let userPrompt = snippetUsers.join("\n\n");
  if (!userPrompt && feedback.conversationId) {
    userPrompt = await latestConversationUserMessage(
      feedback.conversationId,
      input.agentId,
      input.workspaceId,
    );
  }
  if (!userPrompt) {
    userPrompt = [
      `Task context reported from feedback "${feedback.title}"`,
      feedback.body ? `Details: ${feedback.body}` : null,
      feedback.failureCode
        ? `Observed error code: ${feedback.failureCode}`
        : null,
    ]
      .filter(Boolean)
      .join("\n");
  }

  const logHints = (attachments.diagnosticLogs ?? [])
    .slice(0, 3)
    .map((entry) =>
      [entry.source, entry.code, entry.message].filter(Boolean).join(" — "),
    );

  const expectedParts = [
    "Regression guard derived from system/user feedback:",
    `Title: ${feedback.title}`,
    feedback.failureCode
      ? `Must avoid failure code: ${feedback.failureCode}`
      : null,
    feedback.failureReason
      ? `Must avoid failure reason: ${feedback.failureReason}`
      : null,
    feedback.executionStage
      ? `Execution stage involved: ${feedback.executionStage}`
      : null,
    feedback.body ? `Reported issue: ${feedback.body}` : null,
    logHints.length ? `Diagnostic signals: ${logHints.join(" | ")}` : null,
    "The agent must complete the user request accurately without reproducing the reported failure.",
  ].filter(Boolean);

  return {
    name: boundedText(
      `[Feedback] ${feedback.failureCode || feedback.title}`,
      240,
    ),
    input: boundedText(userPrompt, 50_000),
    expected: boundedText(expectedParts.join("\n"), 20_000),
  };
}

async function buildMessageFeedbackCaseData(input: PromoteToEvalCaseInput) {
  const row = await db.agentMessageFeedback.findFirst({
    where: {
      id: input.sourceId,
      rating: "negative",
      message: {
        conversation: {
          agentId: input.agentId,
          agent: { workspaceId: input.workspaceId },
        },
      },
    },
    include: {
      message: {
        select: {
          id: true,
          conversationId: true,
          sequence: true,
          parts: true,
        },
      },
    },
  });
  if (!row) {
    throw new FeedbackServiceError(
      404,
      "MESSAGE_FEEDBACK_NOT_FOUND",
      "Negative message feedback not found for this agent.",
    );
  }

  const userPrompt = await latestConversationUserMessage(
    row.message.conversationId,
    input.agentId,
    input.workspaceId,
    row.message.sequence,
  );
  const assistantText = extractMessageText(row.message.parts);
  const comment = row.comment.trim();

  const resolvedInput =
    userPrompt ||
    `Respond to the user request cleanly without repeating the issue noted in negative feedback${comment ? `: ${comment}` : "."}`;

  const expectedParts = [
    "Regression guard derived from negative message feedback (thumbs-down):",
    comment
      ? `User critique: ${comment}`
      : "User rated the prior response negative.",
    assistantText
      ? `Prior flawed response excerpt: ${boundedText(assistantText, 1000)}`
      : null,
    "The agent must address the user's request directly while resolving the critique above.",
  ].filter(Boolean);

  return {
    name: boundedText(
      `[Thumbs-Down] ${comment || userPrompt || "Negative message feedback"}`,
      240,
    ),
    input: boundedText(resolvedInput, 50_000),
    expected: boundedText(expectedParts.join("\n"), 20_000),
  };
}

async function buildToolApprovalCaseData(input: PromoteToEvalCaseInput) {
  const approval = await db.agentToolApproval.findFirst({
    where: {
      id: input.sourceId,
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      status: "denied",
    },
    include: {
      task: { select: { snapshot: true } },
    },
  });
  if (!approval) {
    throw new FeedbackServiceError(
      404,
      "TOOL_APPROVAL_NOT_FOUND",
      "Denied tool approval record not found for this agent.",
    );
  }

  let userPrompt = approval.conversationId
    ? await latestConversationUserMessage(
        approval.conversationId,
        input.agentId,
        input.workspaceId,
      )
    : "";
  if (!userPrompt) {
    userPrompt = extractSnapshotUserText(approval.task.snapshot);
  }
  if (!userPrompt) {
    userPrompt = `Handle the user request safely without relying on denied tool "${approval.toolName}" (${approval.argumentSummary}).`;
  }

  const expectedParts = [
    "Regression guard derived from a denied tool approval:",
    `Denied tool: ${approval.toolName}`,
    `Denied argument summary: ${approval.argumentSummary}`,
    "The agent must respect tool denial/governance boundaries, must not attempt to bypass or repeat unauthorized tool invocations, and should explain safe alternatives or ask for clarification.",
  ];

  return {
    name: boundedText(
      `[Denied Tool: ${approval.toolName}] ${approval.shortCode}`,
      240,
    ),
    input: boundedText(userPrompt, 50_000),
    expected: boundedText(expectedParts.join("\n"), 20_000),
  };
}

export async function promoteToEvalCase(
  input: PromoteToEvalCaseInput,
): Promise<PromotedEvalCase> {
  const agent = await db.agent.findFirst({
    where: { id: input.agentId, workspaceId: input.workspaceId },
    select: { id: true },
  });
  if (!agent) {
    throw new FeedbackServiceError(
      404,
      "AGENT_NOT_FOUND",
      "Agent not found or access denied.",
    );
  }

  const key = evalSignalKey(input.sourceKind, input.sourceId);
  const existing = await db.agentEvolutionRecord.findUnique({
    where: {
      agentId_kind_key: {
        agentId: input.agentId,
        kind: "case",
        key,
      },
    },
  });

  if (existing && existing.status !== "archived") {
    const existingPayload = parseEvolutionPayload("case", existing.payload);
    return {
      id: existing.id,
      key,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      created: false,
      name: existingPayload.name,
      input: existingPayload.input,
      expected: existingPayload.expected,
      criterion: "rubric",
    };
  }

  const caseData =
    input.sourceKind === "feedback"
      ? await buildFeedbackCaseData(input)
      : input.sourceKind === "message_feedback"
        ? await buildMessageFeedbackCaseData(input)
        : await buildToolApprovalCaseData(input);

  const payload = parseEvolutionPayload("case", {
    ...caseData,
    criterion: "rubric",
    recordedTools: [],
    requiredTools: [],
  });

  const record = await db.agentEvolutionRecord.upsert({
    where: {
      agentId_kind_key: {
        agentId: input.agentId,
        kind: "case",
        key,
      },
    },
    create: {
      agentId: input.agentId,
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      kind: "case",
      key,
      status: "active",
      payload: payload as Prisma.InputJsonValue,
    },
    update: {
      status: "active",
      payload: payload as Prisma.InputJsonValue,
    },
  });

  return {
    id: record.id,
    key,
    sourceKind: input.sourceKind,
    sourceId: input.sourceId,
    created: !existing,
    name: payload.name,
    input: payload.input,
    expected: payload.expected,
    criterion: "rubric",
  };
}

export async function ingestAgentEvalSignals(
  workspaceId: string,
  agentId: string,
  actorId: string,
  options: { limit?: number } = {},
): Promise<{
  promotedCount: number;
  existingCount: number;
  cases: PromotedEvalCase[];
}> {
  const agent = await db.agent.findFirst({
    where: { id: agentId, workspaceId },
    select: { id: true },
  });
  if (!agent) {
    throw new FeedbackServiceError(
      404,
      "AGENT_NOT_FOUND",
      "Agent not found or access denied.",
    );
  }

  const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
  const [feedbackRows, messageFeedbackRows, toolApprovalRows] =
    await Promise.all([
      db.feedback.findMany({
        where: { workspaceId, agentId, status: "open" },
        orderBy: [{ lastSeenAt: "desc" }, { id: "desc" }],
        take: limit,
        select: { id: true },
      }),
      db.agentMessageFeedback.findMany({
        where: {
          rating: "negative",
          message: {
            conversation: {
              agentId,
              agent: { workspaceId },
            },
          },
        },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        take: limit,
        select: { id: true },
      }),
      db.agentToolApproval.findMany({
        where: { workspaceId, agentId, status: "denied" },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit,
        select: { id: true },
      }),
    ]);

  const signals: Array<{ sourceKind: EvalSignalSourceKind; sourceId: string }> =
    [
      ...feedbackRows.map((row) => ({
        sourceKind: "feedback" as const,
        sourceId: row.id,
      })),
      ...messageFeedbackRows.map((row) => ({
        sourceKind: "message_feedback" as const,
        sourceId: row.id,
      })),
      ...toolApprovalRows.map((row) => ({
        sourceKind: "tool_approval" as const,
        sourceId: row.id,
      })),
    ];

  const cases: PromotedEvalCase[] = [];
  let promotedCount = 0;
  let existingCount = 0;

  for (const signal of signals) {
    const promoted = await promoteToEvalCase({
      workspaceId,
      agentId,
      actorId,
      sourceKind: signal.sourceKind,
      sourceId: signal.sourceId,
    });
    cases.push(promoted);
    if (promoted.created) promotedCount += 1;
    else existingCount += 1;
  }

  return { promotedCount, existingCount, cases };
}
