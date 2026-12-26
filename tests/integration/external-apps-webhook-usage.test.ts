// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { TaskState } from "@a2a-js/sdk";
import type { Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { POST as decideExternalApproval } from "@/app/api/v1/external-apps/approvals/[approvalId]/decide/route";
import { GET as getExternalAppUsage } from "@/app/api/v1/workspaces/[slug]/external-apps/[appId]/usage/route";
import { createLocalEntryGrant } from "@/lib/a2a/local-policy";
import { createEntryPolicy } from "@/lib/agents/execution/entry-policy";
import { createAgent } from "@/lib/agents/mutations";
import * as piRuntime from "@/lib/agents/pi-runtime";
import * as sandboxRuntime from "@/lib/agents/sandbox-runtime";
import { createChatAssistant } from "@/lib/chat/assistants";
import { db } from "@/lib/db";
import { dispatchExternalAppApprovalIfConfigured } from "@/lib/external-apps/approval-webhook-contract";
import {
  dispatchExternalAppApprovalWebhook,
  isValidApprovalWebhookUrl,
} from "@/lib/external-apps/approval-webhook";
import {
  createExternalApp,
  createExternalAppKey,
  getExternalApp,
  updateExternalApp,
} from "@/lib/external-apps/service";
import { testWorkspaceScope } from "../helpers/workspace-scope";
import { workInboxItems } from "@/lib/work/inbox";
import { publishFixtureAgentRevision } from "./agent-revision-fixture";
import { verifyWebhookSignature } from "../../examples/external-app-starter/src/server";

const auth = vi.hoisted(() => ({ id: null as string | null }));
vi.mock("@/lib/auth/request-user", () => ({
  resolveRequestUser: async () => (auth.id ? { id: auth.id } : null),
}));

const stamp = randomUUID().slice(0, 8);
let ownerId = "";
let memberId = "";
let workspaceId = "";
let workspaceSlug = "";
let agentId = "";
let assistantId = "";
let agentAppId = "";
let otherAgentAppId = "";
let assistantAppId = "";
let agentAppKey = "";
let otherAgentAppKey = "";
let approvalId = "";
let webhookUrl = "";
const webhookSecret = `whsec_${randomUUID()}`;
const receivedWebhooks: Array<{
  signature: string | undefined;
  rawBody: string;
  parsed: Record<string, unknown>;
}> = [];
let webhookServer: ReturnType<typeof createServer>;

describe("External Apps Usage Report & Approval Webhook", () => {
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

    webhookServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const sig = req.headers["x-toolplane-signature-256"];
      receivedWebhooks.push({
        signature: Array.isArray(sig) ? sig[0] : sig,
        rawBody,
        parsed: JSON.parse(rawBody),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    webhookServer.listen(0, "127.0.0.1");
    await once(webhookServer, "listening");
    const port = (webhookServer.address() as AddressInfo).port;
    webhookUrl = `http://127.0.0.1:${port}/webhooks/toolplane-approval`;

    const owner = await db.user.create({
      data: {
        email: `extapp-wh-owner-${stamp}@example.invalid`,
        passwordHash: "fixture",
      },
    });
    ownerId = owner.id;
    const member = await db.user.create({
      data: {
        email: `extapp-wh-member-${stamp}@example.invalid`,
        passwordHash: "fixture",
      },
    });
    memberId = member.id;

    workspaceSlug = `extapp-wh-${stamp}`;
    const workspace = await db.workspace.create({
      data: {
        name: "External App Webhook Workspace",
        slug: workspaceSlug,
        ownerId,
        members: { create: { userId: memberId, role: "member" } },
      },
    });
    workspaceId = workspace.id;

    const provider = await db.modelProvider.create({
      data: {
        workspaceId,
        name: "ExtApp Provider",
        format: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "fixture-key",
        models: ["gpt-4o-mini"],
      },
    });

    const scope = await testWorkspaceScope(workspaceId, ownerId, "agents");
    const assistant = await createChatAssistant(scope, {
      name: "Usage Assistant",
      modelProviderId: provider.id,
      model: "gpt-4o-mini",
      systemPrompt: "Assist",
      maxSteps: 5,
    });
    assistantId = assistant.id;

    const agent = await createAgent(workspaceId, "Webhook Agent");
    agentId = agent.id;
    await db.agent.update({
      where: { id: agentId },
      data: {
        providerId: provider.id,
        model: "gpt-4o-mini",
      },
    });
    const rev = await publishFixtureAgentRevision(workspaceId, agentId);

    agentAppId = await createExternalApp(scope, {
      name: "Agent Webhook App",
      target: { kind: "agent", id: agentId },
    });
    otherAgentAppId = await createExternalApp(scope, {
      name: "Other Agent App",
      target: { kind: "agent", id: agentId },
    });
    assistantAppId = await createExternalApp(scope, {
      name: "Assistant Usage App",
      target: { kind: "assistant", id: assistantId },
    });

    const updated = await updateExternalApp(scope, agentAppId, {
      name: "Agent Webhook App",
      sharedMcpIds: [],
      rpmLimit: 60,
      dailyTurnLimit: 1000,
      maxConcurrent: 5,
      approvalWebhookUrl: webhookUrl,
      approvalWebhookSecret: webhookSecret,
    });
    expect(updated).toBe(true);

    const detail = await getExternalApp(scope, agentAppId);
    expect(detail?.approvalWebhook).toEqual({
      url: webhookUrl,
      hasSecret: true,
    });

    const createdKey = await createExternalAppKey(scope, agentAppId, "primary");
    const otherCreatedKey = await createExternalAppKey(
      scope,
      otherAgentAppId,
      "other",
    );
    if (!createdKey || !otherCreatedKey) throw new Error("Failed to mint keys");
    agentAppKey = createdKey;
    otherAgentAppKey = otherCreatedKey;

    // Seed Agent ExternalAppConversation + Responses + Tasks + AgentUsage
    const agentConv = await db.conversation.create({
      data: {
        agentId,
        agentRevisionId: rev.id,
        legacyRevisionUnresolved: false,
        title: "ExtAgentConv",
      },
    });
    const extAgentConv = await db.externalAppConversation.create({
      data: {
        appId: agentAppId,
        subjectHash: "subject_alpha_1234567890",
        conversationId: agentConv.id,
      },
    });
    const entryPolicy = await createEntryPolicy(
      db,
      { workspaceId, agentId, actorId: ownerId },
      {
        kind: "chat",
        sourceId: agentConv.id,
        conversationId: agentConv.id,
        externalAppId: agentAppId,
      },
    );
    const grant = await createLocalEntryGrant(
      db,
      workspaceId,
      agentId,
      ownerId,
      entryPolicy,
    );
    const ctx = await db.a2AContext.create({
      data: {
        workspaceId,
        agentId,
        targetKind: "local",
        targetBinding: grant.targetBinding,
        ownerKey: grant.ownerKey,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const task1 = await db.a2ATask.create({
      data: {
        contextId: ctx.id,
        state: TaskState.TASK_STATE_COMPLETED,
        phase: "settled",
        request: {},
        snapshot: {
          id: `t1-${stamp}`,
          contextId: ctx.id,
          status: { state: TaskState.TASK_STATE_COMPLETED },
        },
        grant: grant as unknown as Prisma.InputJsonValue,
        deadlineAt: new Date(Date.now() + 60_000),
      },
    });
    await db.agentUsage.create({
      data: {
        workspaceId,
        agentId,
        conversationId: agentConv.id,
        taskId: task1.id,
        entryKind: "chat",
        model: "gpt-4o-mini",
        providerId: provider.id,
        inputTokens: 120,
        outputTokens: 40,
        cacheReadTokens: 10,
        cacheWriteTokens: 0,
        costMicros: BigInt(450),
        succeeded: true,
        meteringCompleted: true,
      },
    });
    await db.externalAppResponse.create({
      data: {
        appId: agentAppId,
        subjectHash: "subject_alpha_1234567890",
        conversationId: extAgentConv.id,
        requestHash: createHash("sha256").update("r1").digest("hex"),
        turnId: task1.id,
        background: false,
      },
    });

    // Active working task with pending tool approval for webhook + decide test
    const activeTask = await db.a2ATask.create({
      data: {
        contextId: ctx.id,
        state: TaskState.TASK_STATE_WORKING,
        phase: "executing",
        leaseToken: `lease-${stamp}`,
        request: {},
        snapshot: {
          id: `t2-${stamp}`,
          contextId: ctx.id,
          status: { state: TaskState.TASK_STATE_WORKING },
        },
        grant: grant as unknown as Prisma.InputJsonValue,
        deadlineAt: new Date(Date.now() + 60_000),
      },
    });
    const approval = await db.agentToolApproval.create({
      data: {
        taskId: activeTask.id,
        workspaceId,
        agentId,
        conversationId: agentConv.id,
        lease: `lease-${stamp}`,
        toolCallId: `call-${stamp}`,
        toolName: "write_file",
        argumentHash: `arghash-${stamp}`,
        argumentSummary: JSON.stringify({ path: "README.md" }),
        entryKind: "chat",
        shortCode: `ex${stamp}`.slice(0, 10),
        status: "pending",
        expiresAt: new Date(Date.now() + 120_000),
      },
    });
    approvalId = approval.id;

    // Seed Assistant ExternalAppConversation + ChatTurn
    const thread = await db.chatThread.create({
      data: {
        workspaceId,
        assistantId,
        title: "ExtAsstThread",
      },
    });
    const extAsstConv = await db.externalAppConversation.create({
      data: {
        appId: assistantAppId,
        subjectHash: "subject_beta_1234567890",
        chatThreadId: thread.id,
      },
    });
    const chatTurn = await db.chatTurn.create({
      data: {
        threadId: thread.id,
        status: "completed",
        startedAt: new Date(Date.now() - 250),
        completedAt: new Date(),
      },
    });
    await db.externalAppResponse.create({
      data: {
        appId: assistantAppId,
        subjectHash: "subject_beta_1234567890",
        conversationId: extAsstConv.id,
        requestHash: createHash("sha256").update("r2").digest("hex"),
        turnId: chatTurn.id,
        background: false,
      },
    });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    webhookServer?.close();
    if (workspaceId) {
      const appIds = [agentAppId, otherAgentAppId, assistantAppId].filter(
        Boolean,
      );
      if (appIds.length > 0) {
        await db.externalAppResponse.deleteMany({
          where: { appId: { in: appIds } },
        });
        await db.externalAppConversation.deleteMany({
          where: { appId: { in: appIds } },
        });
      }
      await db.workspace.delete({ where: { id: workspaceId } });
    }
    await db.user.deleteMany({
      where: { id: { in: [ownerId, memberId].filter(Boolean) } },
    });
    await db.$disconnect();
  });

  it("aggregates Agent and Assistant usage reports and enforces auth on GET .../usage", async () => {
    auth.id = null;
    const unauth = await getExternalAppUsage(
      new Request(
        `http://localhost/api/v1/workspaces/${workspaceSlug}/external-apps/${agentAppId}/usage?range=7d`,
      ),
      { params: Promise.resolve({ slug: workspaceSlug, appId: agentAppId }) },
    );
    expect(unauth.status).toBe(401);

    auth.id = memberId;
    const forbidden = await getExternalAppUsage(
      new Request(
        `http://localhost/api/v1/workspaces/${workspaceSlug}/external-apps/${agentAppId}/usage`,
      ),
      { params: Promise.resolve({ slug: workspaceSlug, appId: agentAppId }) },
    );
    expect(forbidden.status).toBe(404);

    auth.id = ownerId;
    const badRange = await getExternalAppUsage(
      new Request(
        `http://localhost/api/v1/workspaces/${workspaceSlug}/external-apps/${agentAppId}/usage?range=90d`,
      ),
      { params: Promise.resolve({ slug: workspaceSlug, appId: agentAppId }) },
    );
    expect(badRange.status).toBe(400);

    const agentRes = await getExternalAppUsage(
      new Request(
        `http://localhost/api/v1/workspaces/${workspaceSlug}/external-apps/${agentAppId}/usage?range=7d`,
      ),
      { params: Promise.resolve({ slug: workspaceSlug, appId: agentAppId }) },
    );
    expect(agentRes.status).toBe(200);
    const agentReport = await agentRes.json();
    expect(agentReport.targetKind).toBe("agent");
    expect(agentReport.turns.completed).toBe(1);
    expect(agentReport.usage).toMatchObject({
      inputTokens: 120,
      outputTokens: 40,
      cacheReadTokens: 10,
      costMicros: "450",
    });
    expect(agentReport.byEndUser).toHaveLength(1);
    expect(agentReport.byEndUser[0].endUser).toBe("subject_alph");

    const asstRes = await getExternalAppUsage(
      new Request(
        `http://localhost/api/v1/workspaces/${workspaceSlug}/external-apps/${assistantAppId}/usage?range=30d`,
      ),
      {
        params: Promise.resolve({ slug: workspaceSlug, appId: assistantAppId }),
      },
    );
    expect(asstRes.status).toBe(200);
    const asstReport = await asstRes.json();
    expect(asstReport.targetKind).toBe("assistant");
    expect(asstReport.turns.completed).toBe(1);
    expect(asstReport.turns.avgLatencyMs).toBeGreaterThanOrEqual(0);
    expect(asstReport.usage.costMicros).toBeNull();
  });

  it("blocks private webhook URLs when allowPrivate is false, dispatches signed webhook, and authorizes decide endpoint strictly by appId", async () => {
    for (const blockedUrl of [
      "http://127.0.0.1:4100/webhook",
      "https://169.254.169.254/latest",
      "https://192.88.99.1/webhook",
      "https://[::127.0.0.1]/webhook",
      "https://[::7f00:1]/webhook",
      "https://[::ffff:0:127.0.0.1]/webhook",
      "https://[64:ff9b::1]/webhook",
      "https://[2002:7f00:1::]/webhook",
      "https://[2001::1]/webhook",
      "https://[fc00::1]/webhook",
      "https://[fe00::1]/webhook",
      "https://[fe80::1]/webhook",
      "https://[ff02::1]/webhook",
    ]) {
      expect(
        isValidApprovalWebhookUrl(blockedUrl, { allowPrivate: false }),
      ).toBe(false);
    }
    expect(
      isValidApprovalWebhookUrl("https://app.example.com/webhooks/approval", {
        allowPrivate: false,
      }),
    ).toBe(true);

    const dispatchRes = await dispatchExternalAppApprovalIfConfigured({
      appId: agentAppId,
      workspaceId,
      agentId,
      approvalId,
      taskId: `t2-${stamp}`,
      conversationId: null,
      toolName: "write_file",
      argumentSummary: '{"path":"README.md"}',
      shortCode: `ex${stamp}`.slice(0, 10),
      expiresAt: new Date(Date.now() + 120_000),
    });
    expect(dispatchRes.configured).toBe(true);
    expect(dispatchRes.dispatched).toBe(true);
    expect(receivedWebhooks).toHaveLength(1);
    const wh = receivedWebhooks[0];
    expect(
      verifyWebhookSignature(webhookSecret, wh.rawBody, wh.signature),
    ).toBe(true);
    expect(wh.parsed).toMatchObject({
      event: "tool_approval.requested",
      approvalId,
      appId: agentAppId,
      toolName: "write_file",
    });

    // Unconfigured app returns configured: false
    const unconfigured = await dispatchExternalAppApprovalWebhook({
      appId: otherAgentAppId,
      workspaceId,
      agentId,
      approvalId,
      taskId: `t2-${stamp}`,
      conversationId: null,
      toolName: "write_file",
      argumentSummary: "{}",
      shortCode: "abc",
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(unconfigured).toEqual({ configured: false, dispatched: false });

    const consoleScope = await testWorkspaceScope(
      workspaceId,
      ownerId,
      "agents",
    );
    expect(
      (await workInboxItems(consoleScope)).some(
        (item) => item.approval?.id === approvalId,
      ),
    ).toBe(false);

    // Cross-app ExternalAppKey is rejected with 404
    const crossAppRes = await decideExternalApproval(
      new Request(
        `http://localhost/api/v1/external-apps/approvals/${approvalId}/decide`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${otherAgentAppKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ decision: "approve" }),
        },
      ),
      { params: Promise.resolve({ approvalId }) },
    );
    expect(crossAppRes.status).toBe(404);

    // Browser Origin is refused
    const originRes = await decideExternalApproval(
      new Request(
        `http://localhost/api/v1/external-apps/approvals/${approvalId}/decide`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${agentAppKey}`,
            origin: "https://evil.example.com",
            "content-type": "application/json",
          },
          body: JSON.stringify({ decision: "approve" }),
        },
      ),
      { params: Promise.resolve({ approvalId }) },
    );
    expect(originRes.status).toBe(401);

    // Owning ExternalAppKey approves the pending tool approval
    const decideRes = await decideExternalApproval(
      new Request(
        `http://localhost/api/v1/external-apps/approvals/${approvalId}/decide`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${agentAppKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ decision: "approve" }),
        },
      ),
      { params: Promise.resolve({ approvalId }) },
    );
    expect(decideRes.status).toBe(200);
    const decided = await db.agentToolApproval.findUniqueOrThrow({
      where: { id: approvalId },
    });
    expect(decided.status).toBe("approved");
    expect(decided.decidedBy).toBe(`external_app:${agentAppId}`);
  });
});
