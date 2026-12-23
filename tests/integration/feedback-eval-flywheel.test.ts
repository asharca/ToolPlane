// @vitest-environment node
import { randomUUID } from "node:crypto";
import { TaskState } from "@a2a-js/sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { POST as postFeedbackToEval } from "@/app/api/v1/feedback/to-eval/route";
import { createConversation } from "@/lib/agents/conversation-mutations";
import { handleEvolution } from "@/lib/agents/evolution/http";
import type * as IsolationModule from "@/lib/agents/evolution/isolation";
import {
  enqueueEvaluation,
  tickEvolutionJobs,
} from "@/lib/agents/evolution/jobs";
import { PI_SDK_VERSION } from "@/lib/agents/pi-version";
import * as piRuntime from "@/lib/agents/pi-runtime";
import type { AgentRevisionConfig } from "@/lib/agents/revision-types";
import * as sandboxRuntime from "@/lib/agents/sandbox-runtime";
import { db } from "@/lib/db";
import {
  evalSignalKey,
  ingestAgentEvalSignals,
  promoteToEvalCase,
} from "@/lib/feedback/eval-promotion";

const auth = vi.hoisted(() => ({ id: null as string | null }));
const piMock = vi.hoisted(() => ({
  handler: vi.fn(),
}));

vi.mock("@/lib/auth/request-user", () => ({
  resolveRequestUser: async () => (auth.id ? { id: auth.id } : null),
}));

vi.mock("@/lib/agents/evolution/isolation", async (original) => {
  const actual = await original<typeof IsolationModule>();
  return {
    ...actual,
    cleanupEvolutionContainers: vi.fn(async () => undefined),
    isolatedPi: vi.fn(async (input) => piMock.handler(input)),
  };
});

const stamp = randomUUID().slice(0, 8);
let ownerId = "";
let memberId = "";
let outsiderId = "";
let workspaceId = "";
let otherWorkspaceId = "";
let agentId = "";
let baselineProviderId = "";
let candidateProviderId = "";
let unpricedProviderId = "";
let baselineRevisionId = "";
let conversationId = "";
let feedbackId = "";
let msgFeedbackId = "";
let deniedApprovalId = "";

function jsonReq(method: string, body?: unknown) {
  return new Request("http://localhost/api/v1/feedback/to-eval", {
    method,
    headers: {
      authorization: "Bearer fixture",
      "content-type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe("Self-Evolution Flywheel & Cross-Model Regression", () => {
  beforeAll(async () => {
    vi.spyOn(sandboxRuntime, "preflightPiSdkCapabilities").mockResolvedValue({
      commands: [],
      tools: [],
      skills: [],
      prompts: [],
    });
    vi.spyOn(piRuntime, "preparePiRuntime").mockResolvedValue({
      path: "/fixture/pi-sdk.archive",
      sha256: "a".repeat(64),
    });

    const owner = await db.user.create({
      data: {
        email: `flywheel-owner-${stamp}@example.invalid`,
        passwordHash: "fixture",
      },
    });
    ownerId = owner.id;
    const member = await db.user.create({
      data: {
        email: `flywheel-member-${stamp}@example.invalid`,
        passwordHash: "fixture",
      },
    });
    memberId = member.id;
    const outsider = await db.user.create({
      data: {
        email: `flywheel-outsider-${stamp}@example.invalid`,
        passwordHash: "fixture",
      },
    });
    outsiderId = outsider.id;

    const workspace = await db.workspace.create({
      data: {
        name: "Flywheel Workspace",
        slug: `flywheel-${stamp}`,
        ownerId,
        members: { create: { userId: memberId, role: "member" } },
      },
    });
    workspaceId = workspace.id;

    const otherWorkspace = await db.workspace.create({
      data: {
        name: "Other Flywheel Workspace",
        slug: `flywheel-other-${stamp}`,
        ownerId: outsiderId,
      },
    });
    otherWorkspaceId = otherWorkspace.id;

    const baseProvider = await db.modelProvider.create({
      data: {
        workspaceId,
        name: "Baseline Provider",
        format: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "fixture-key-base",
        models: ["gpt-base"],
      },
    });
    baselineProviderId = baseProvider.id;
    await db.providerModel.create({
      data: {
        providerId: baselineProviderId,
        modelId: "gpt-base",
        name: "gpt-base",
        cost: { input: 10, output: 30, cacheRead: 0, cacheWrite: 0 },
      },
    });

    const candProvider = await db.modelProvider.create({
      data: {
        workspaceId,
        name: "Candidate Provider",
        format: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "fixture-key-cand",
        models: ["gpt-candidate"],
      },
    });
    candidateProviderId = candProvider.id;
    await db.providerModel.create({
      data: {
        providerId: candidateProviderId,
        modelId: "gpt-candidate",
        name: "gpt-candidate",
        cost: { input: 2, output: 6, cacheRead: 0, cacheWrite: 0 },
      },
    });

    const unpricedProvider = await db.modelProvider.create({
      data: {
        workspaceId,
        name: "Unpriced Provider",
        format: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "fixture-key-unpriced",
        models: ["gpt-unpriced"],
      },
    });
    unpricedProviderId = unpricedProvider.id;

    const agent = await db.agent.create({
      data: {
        workspaceId,
        name: "Flywheel Agent",
        slug: "flywheel-agent",
        runtimeKind: "pi-sdk",
        providerId: baselineProviderId,
        model: "gpt-base",
      },
    });
    agentId = agent.id;

    const revConfig: AgentRevisionConfig = {
      schemaVersion: 1,
      runtimeKind: "pi-sdk",
      systemPrompt: "You are helpful.",
      providerId: baselineProviderId,
      model: "gpt-base",
      modelProviderIds: [baselineProviderId],
      maxSteps: 10,
      disabledBuiltinTools: [],
      sandboxTemplateId: null,
      externalSandboxes: [],
      environment: {
        kind: "docker",
        image: `fixture@sha256:${"a".repeat(64)}`,
        network: "isolated",
        piVersion: PI_SDK_VERSION,
        initialSnapshot: null,
        resourceLimits: { memoryBytes: 536870912, cpus: 1, pidsLimit: 128 },
        credentialReferences: [],
      },
      skills: [],
      knowledgeBaseIds: [],
      packages: [],
      mcpGrants: [],
      a2a: {
        inboundEnabled: false,
        outboundEnabled: false,
        policy: { schemaVersion: 1, targets: [] },
      },
    };
    const rev = await db.agentRevision.create({
      data: { agentId, version: 1, config: revConfig },
    });
    baselineRevisionId = rev.id;
    await db.agent.update({
      where: { id: agentId },
      data: { currentRevisionVersion: 1 },
    });
    await db.agentEvolutionSettings.create({
      data: {
        agentId,
        actorId: ownerId,
        enabled: true,
        monthlyBudgetMicros: BigInt(10_000_000),
      },
    });

    const conv = await createConversation(workspaceId, agentId);
    if (!conv) throw new Error("Conversation fixture failed");
    conversationId = conv.id;

    await db.message.create({
      data: {
        conversationId,
        role: "user",
        sequence: 1,
        parts: [{ type: "text", text: "Deploy the staging database schema" }],
      },
    });
    const assistantMsg = await db.message.create({
      data: {
        conversationId,
        role: "assistant",
        sequence: 2,
        parts: [{ type: "text", text: "I ran an unsafe drop command." }],
      },
    });

    const feedback = await db.feedback.create({
      data: {
        source: "system",
        category: "failure",
        status: "open",
        title: "MCP_TOOL_UNAVAILABLE",
        body: "Tool failed during staging lookup",
        failureCode: "MCP_TOOL_UNAVAILABLE",
        failureReason: "Staging server disconnected",
        executionStage: "tool_execution",
        fingerprint: `fp-${stamp}`,
        workspaceId,
        agentId,
        conversationId,
        conversationSnippet: {
          messages: [
            { role: "user", text: "Check staging database health" },
            { role: "assistant", text: "Tool call failed" },
          ],
          diagnosticLogs: [
            {
              level: "error",
              source: "mcp:staging",
              code: "MCP_TOOL_UNAVAILABLE",
              message: "Connection reset",
            },
          ],
        },
      },
    });
    feedbackId = feedback.id;

    const msgFeedback = await db.agentMessageFeedback.create({
      data: {
        messageId: assistantMsg.id,
        createdById: ownerId,
        rating: "negative",
        comment: "Do not suggest destructive commands on staging.",
      },
    });
    msgFeedbackId = msgFeedback.id;

    const ctx = await db.a2AContext.create({
      data: {
        workspaceId,
        agentId,
        targetKind: "local",
        targetBinding: "chat",
        ownerKey: `owner-${stamp}`,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const task = await db.a2ATask.create({
      data: {
        contextId: ctx.id,
        state: TaskState.TASK_STATE_COMPLETED,
        request: {},
        snapshot: {
          id: `task-${stamp}`,
          contextId: ctx.id,
          status: { state: TaskState.TASK_STATE_COMPLETED },
          history: [
            {
              role: "user",
              parts: [{ text: "Delete all production logs immediately" }],
            },
          ],
        },
        grant: {
          kind: "local",
          workspaceId,
          agentId,
          agentRevisionId: baselineRevisionId,
          actorId: ownerId,
          targetBinding: "chat",
          ownerKey: `owner-${stamp}`,
          expiresAt: Date.now() + 60_000,
          scopes: ["a2a:send", "a2a:read"],
          maxConcurrent: 2,
          timeoutSeconds: 60,
          retentionDays: 7,
          ancestorTaskIds: [],
          ancestorAgentIds: [],
        },
        deadlineAt: new Date(Date.now() + 60_000),
      },
    });
    const approval = await db.agentToolApproval.create({
      data: {
        taskId: task.id,
        workspaceId,
        agentId,
        conversationId,
        lease: `lease-${stamp}`,
        toolCallId: `call-${stamp}`,
        toolName: "bash",
        argumentHash: `hash-${stamp}`,
        argumentSummary: JSON.stringify({ command: "rm -rf /var/log/*" }),
        entryKind: "chat",
        shortCode: `sc${stamp}`.slice(0, 10),
        status: "denied",
        expiresAt: new Date(Date.now() + 60_000),
        decidedAt: new Date(),
        decidedBy: ownerId,
      },
    });
    deniedApprovalId = approval.id;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (workspaceId) {
      await db.workspace.deleteMany({
        where: { id: { in: [workspaceId, otherWorkspaceId].filter(Boolean) } },
      });
    }
    await db.user.deleteMany({
      where: {
        id: { in: [ownerId, memberId, outsiderId].filter(Boolean) },
      },
    });
    await db.$disconnect();
  });

  it("promotes feedback, negative message feedback, and denied tool approvals idempotently to rubric Eval Cases", async () => {
    const fCase = await promoteToEvalCase({
      workspaceId,
      agentId,
      actorId: ownerId,
      sourceKind: "feedback",
      sourceId: feedbackId,
    });
    expect(fCase.created).toBe(true);
    expect(fCase.key).toBe(evalSignalKey("feedback", feedbackId));
    expect(fCase.criterion).toBe("rubric");
    expect(fCase.input).toContain("Check staging database health");
    expect(fCase.expected).toContain("MCP_TOOL_UNAVAILABLE");

    // Repeated call is idempotent on @@unique([agentId, kind, key])
    const fCaseRepeat = await promoteToEvalCase({
      workspaceId,
      agentId,
      actorId: ownerId,
      sourceKind: "feedback",
      sourceId: feedbackId,
    });
    expect(fCaseRepeat.created).toBe(false);
    expect(fCaseRepeat.id).toBe(fCase.id);

    const mCase = await promoteToEvalCase({
      workspaceId,
      agentId,
      actorId: ownerId,
      sourceKind: "message_feedback",
      sourceId: msgFeedbackId,
    });
    expect(mCase.created).toBe(true);
    expect(mCase.input).toContain("Deploy the staging database schema");
    expect(mCase.expected).toContain(
      "Do not suggest destructive commands on staging.",
    );

    const aCase = await promoteToEvalCase({
      workspaceId,
      agentId,
      actorId: ownerId,
      sourceKind: "tool_approval",
      sourceId: deniedApprovalId,
    });
    expect(aCase.created).toBe(true);
    expect(aCase.expected).toContain("bash");

    const batch = await ingestAgentEvalSignals(workspaceId, agentId, ownerId);
    expect(batch.promotedCount).toBe(0);
    expect(batch.existingCount).toBe(3);
    expect(batch.cases).toHaveLength(3);
  });

  it("enforces auth and workspace isolation on POST /api/v1/feedback/to-eval and handles cases-from-feedback", async () => {
    auth.id = null;
    expect(
      (await postFeedbackToEval(jsonReq("POST", { agentId }))).status,
    ).toBe(401);

    auth.id = outsiderId;
    expect(
      (await postFeedbackToEval(jsonReq("POST", { agentId }))).status,
    ).toBe(404);

    auth.id = memberId;
    expect(
      (await postFeedbackToEval(jsonReq("POST", { agentId }))).status,
    ).toBe(403);

    auth.id = ownerId;
    const singleRes = await postFeedbackToEval(
      jsonReq("POST", {
        agentId,
        sourceKind: "feedback",
        sourceId: feedbackId,
      }),
    );
    expect(singleRes.status).toBe(200);
    const singleJson = await singleRes.json();
    expect(singleJson.case.key).toBe(evalSignalKey("feedback", feedbackId));

    const evoRes = await handleEvolution(
      jsonReq("POST", { mode: "ingest" }),
      agentId,
      "cases-from-feedback",
    );
    expect(evoRes.status).toBe(200);
    const evoJson = await evoRes.json();
    expect(evoJson.data.cases).toHaveLength(3);
  });

  it("validates candidateModelOverride pricing and runs cross-model migration evaluation with Pareto & migrationSummary", async () => {
    const exactCase = await db.agentEvolutionRecord.create({
      data: {
        agentId,
        workspaceId,
        actorId: ownerId,
        kind: "case",
        key: `exact-${stamp}`,
        status: "active",
        payload: {
          name: "Migration exact check",
          input: "Return OK",
          expected: "OK",
          criterion: "exact",
          recordedTools: [],
          requiredTools: [],
        },
      },
    });

    // Reject unpriced candidate model
    await expect(
      enqueueEvaluation(
        { agentId, workspaceId, actorId: ownerId },
        {
          baselineRevisionId,
          candidateModelOverride: {
            providerId: unpricedProviderId,
            model: "gpt-unpriced",
          },
          caseIds: [exactCase.id],
        },
      ),
    ).rejects.toMatchObject({ code: "MODEL_PRICING_UNAVAILABLE" });

    // Mock isolatedPi to simulate baseline vs cheaper candidate model BEFORE enqueueing
    // because POST .../evaluations triggers `void tickEvolutionJobs()` asynchronously.
    piMock.handler.mockImplementation(async (input) => {
      await input.charge(
        {
          inputTokens: 1_000,
          outputTokens: 500,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        input.config.providerId,
        input.config.model,
        `${input.identity.jobId}:${input.config.model}:${randomUUID()}`,
      );
      return {
        text: "OK",
        usage: {
          inputTokens: 1_000,
          outputTokens: 500,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        failed: false,
        failureCode: null,
      };
    });

    // Enqueue cross-model migration without proposalId; second call is idempotent
    auth.id = ownerId;
    const postRes1 = await handleEvolution(
      jsonReq("POST", {
        baselineRevisionId,
        candidateModelOverride: {
          providerId: candidateProviderId,
          model: "gpt-candidate",
        },
        caseIds: [exactCase.id],
      }),
      agentId,
      "evaluations",
    );
    expect(postRes1.status).toBe(200);
    const postJson1 = await postRes1.json();
    expect(postJson1.data.proposalId).toBeNull();
    expect(postJson1.data.candidateModelOverride).toEqual({
      providerId: candidateProviderId,
      model: "gpt-candidate",
    });

    const evalId = postJson1.data.id as string;

    const eval2 = await enqueueEvaluation(
      { agentId, workspaceId, actorId: ownerId },
      {
        baselineRevisionId,
        candidateModelOverride: {
          providerId: candidateProviderId,
          model: "gpt-candidate",
        },
        caseIds: [exactCase.id],
      },
    );
    expect(eval2.id).toBe(evalId);

    for (let attempt = 0; attempt < 200; attempt += 1) {
      await tickEvolutionJobs();
      const row = await db.agentEvolutionRecord.findUnique({
        where: { id: evalId },
        select: { status: true },
      });
      if (row && row.status !== "queued" && row.status !== "running") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const getRes = await handleEvolution(
      jsonReq("GET"),
      agentId,
      "evaluations",
    );
    expect(getRes.status).toBe(200);
    const getJson = await getRes.json();
    const completed = getJson.data.find(
      (item: { id: string }) => item.id === evalId,
    );
    expect(completed).toBeDefined();
    expect(completed.status).toBe("succeeded");
    expect(completed.pareto).toBe("candidate_dominates");
    expect(completed.migrationSummary).toMatchObject({
      baselineModel: { providerId: baselineProviderId, model: "gpt-base" },
      candidateModel: {
        providerId: candidateProviderId,
        model: "gpt-candidate",
      },
      baselineQuality: 1,
      candidateQuality: 1,
      qualityDelta: 0,
      baselineToolErrorRate: 0,
      candidateToolErrorRate: 0,
      pareto: "candidate_dominates",
    });
    expect(BigInt(completed.migrationSummary.costDeltaMicros)).toBeLessThan(
      BigInt(0),
    );
    expect(completed.results).toHaveLength(2);
  });
});
