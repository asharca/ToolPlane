// @vitest-environment node
import { createHmac, randomUUID } from "node:crypto";
import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GET as alertsGet,
  POST as alertsPost,
} from "@/app/api/v1/workspaces/[slug]/alerts/route";
import { createApiToken } from "@/lib/auth/tokens";
import { db } from "@/lib/db";
import {
  createAlertRule,
  evaluateAlertsForEvent,
  getAlertRule,
  isPublicHttpsOrOptInUrl,
  listAlertRules,
  redactAlertWebhookUrl,
  signAlertPayload,
  sweepPeriodicAlerts,
  testFireAlertRule,
} from "@/lib/observability/alerts";

let userId = "";
let workspaceId = "";
let agentId = "";
let deploymentId = "";
let serverId = "";
let systemRuleId = "";
let priorAuthSecret: string | undefined;
let webhookServer: http.Server | undefined;
let webhookUrl = "";
const receivedWebhooks: Array<{
  headers: http.IncomingHttpHeaders;
  body: string;
}> = [];

beforeAll(async () => {
  priorAuthSecret = process.env.AUTH_SECRET;
  process.env.AUTH_SECRET = "webhook-alerts-integration-secret";
  process.env.TOOLPLANE_ALLOW_LOCAL_WEBHOOKS = "1";

  const httpServer = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    receivedWebhooks.push({
      headers: req.headers,
      body: Buffer.concat(chunks).toString("utf8"),
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  webhookServer = httpServer;
  await new Promise<void>((resolve) => {
    httpServer.listen(0, "127.0.0.1", () => resolve());
  });
  const address = httpServer.address();
  const port = address && typeof address === "object" ? address.port : 0;
  webhookUrl = `http://127.0.0.1:${port}/webhook`;

  const suffix = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  const user = await db.user.create({
    data: { email: `alerts-${suffix}@test.dev`, passwordHash: "x" },
  });
  userId = user.id;

  const workspace = await db.workspace.create({
    data: {
      slug: `alerts-${suffix}`,
      name: "Alerts Test Workspace",
      ownerId: user.id,
      members: { create: { userId: user.id, role: "owner" } },
    },
  });
  workspaceId = workspace.id;

  const agent = await db.agent.create({
    data: {
      workspaceId,
      name: "Alert Agent",
      slug: `alert-agent-${suffix}`,
      runtimeKind: "pi-sdk",
    },
  });
  agentId = agent.id;

  const server = await db.server.create({
    data: {
      slug: `alert-srv-${suffix}`,
      name: "Alert Server",
    },
  });
  serverId = server.id;

  const dep = await db.deployment.create({
    data: {
      workspaceId,
      serverId,
      name: "Alert MCP",
      source: "remote",
      status: "running",
    },
  });
  deploymentId = dep.id;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    if (webhookServer) webhookServer.close(() => resolve());
    else resolve();
  });
  if (priorAuthSecret === undefined) delete process.env.AUTH_SECRET;
  else process.env.AUTH_SECRET = priorAuthSecret;
  delete process.env.TOOLPLANE_ALLOW_LOCAL_WEBHOOKS;
  if (systemRuleId) {
    await db.alertRule.deleteMany({ where: { id: systemRuleId } });
  }
  await db.runtimeNode.deleteMany({
    where: { nodeId: { startsWith: "alerts-test-" } },
  });
  await db.logEvent.deleteMany({ where: { workspaceId } });
  await db.auditEvent.deleteMany({ where: { workspaceId } });
  await db.workspace.delete({ where: { id: workspaceId } });
  await db.server.delete({ where: { id: serverId } });
  await db.user.delete({ where: { id: userId } });
  await db.$disconnect();
});

describe("Webhook alerting & SSRF/HMAC invariants", () => {
  it("enforces SSRF protection unless explicit opt-in allows localhost", async () => {
    expect(
      await isPublicHttpsOrOptInUrl("https://169.254.169.254/latest", {
        allowLocalhost: true,
      }),
    ).toBe(false);
    expect(
      await isPublicHttpsOrOptInUrl("https://10.0.0.5/hook", {
        allowLocalhost: true,
      }),
    ).toBe(false);
    expect(
      await isPublicHttpsOrOptInUrl("http://127.0.0.1:8080/hook", {
        allowLocalhost: false,
      }),
    ).toBe(false);
    expect(
      await isPublicHttpsOrOptInUrl("http://127.0.0.1:8080/hook", {
        allowLocalhost: true,
      }),
    ).toBe(true);
  });

  it("signs webhook deliveries with X-ToolPlane-Signature-256 and persists AlertDelivery", async () => {
    const secret = "my-webhook-hmac-secret";
    const rule = await createAlertRule(workspaceId, userId, {
      name: "Budget Alert",
      kind: "budget_exceeded",
      enabled: true,
      webhookUrl,
      secret,
      threshold: 1,
      windowSeconds: 300,
      cooldownSeconds: 600,
    });

    receivedWebhooks.length = 0;
    const delivery = await testFireAlertRule(workspaceId, rule.id, userId, {
      allowLocalhost: true,
    });
    expect(delivery?.status).toBe("sent");
    expect(delivery?.httpStatus).toBe(200);
    expect(receivedWebhooks).toHaveLength(1);

    const received = receivedWebhooks[0];
    const expectedSig = `sha256=${createHmac("sha256", secret)
      .update(received.body)
      .digest("hex")}`;
    expect(received.headers["x-toolplane-signature-256"]).toBe(expectedSig);
    expect(signAlertPayload(received.body, secret)).toBe(expectedSig);

    // Event evaluation respects cooldownSeconds
    receivedWebhooks.length = 0;
    const firedFirst = await evaluateAlertsForEvent(
      {
        domain: "agent",
        eventName: "agent.budget.exceeded",
        workspaceId,
        agentId,
        errorCode: "AGENT_BUDGET_EXCEEDED",
      },
      { allowLocalhost: true },
    );
    expect(firedFirst).toBe(1);
    const firedSecond = await evaluateAlertsForEvent(
      {
        domain: "agent",
        eventName: "agent.budget.exceeded",
        workspaceId,
        agentId,
        errorCode: "AGENT_BUDGET_EXCEEDED",
      },
      { allowLocalhost: true },
    );
    expect(firedSecond).toBe(0);
  });

  it("triggers mcp_consecutive_errors, approval_backlog, and runtime_anomaly alerts", async () => {
    const mcpRule = await createAlertRule(workspaceId, userId, {
      name: "MCP Errors",
      kind: "mcp_consecutive_errors",
      enabled: true,
      webhookUrl,
      threshold: 3,
      windowSeconds: 300,
      cooldownSeconds: 300,
    });

    for (let i = 0; i < 3; i++) {
      await db.logEvent.create({
        data: {
          workspaceId,
          deploymentId,
          domain: "mcp",
          eventName: "gateway.request",
          message: "upstream failed",
          level: "error",
          outcome: "error",
          traceId: randomUUID(),
          spanId: randomUUID().slice(0, 16),
          attributes: {},
        },
      });
    }

    const mcpFired = await evaluateAlertsForEvent(
      {
        domain: "mcp",
        eventName: "gateway.request",
        outcome: "error",
        workspaceId,
        deploymentId,
      },
      { allowLocalhost: true },
    );
    expect(mcpFired).toBeGreaterThanOrEqual(1);

    const backlogRule = await createAlertRule(workspaceId, userId, {
      name: "Approval Backlog",
      kind: "approval_backlog",
      enabled: true,
      webhookUrl,
      threshold: 2,
      windowSeconds: 300,
      cooldownSeconds: 300,
    });

    for (let i = 0; i < 2; i++) {
      await db.mcpGatewayApproval.create({
        data: {
          workspaceId,
          deploymentId,
          toolName: `tool_${i}`,
          argumentHash: `hash_${i}`,
          argumentSummary: "{}",
          shortCode: `CODE${i}${randomUUID().slice(0, 4)}`,
          status: "pending",
          expiresAt: new Date(Date.now() + 120_000),
        },
      });
    }

    // Workspace API and createAlertRule must reject system-only runtime_anomaly kind.
    const workspace = await db.workspace.findUniqueOrThrow({
      where: { id: workspaceId },
      select: { slug: true },
    });
    const personal = await createApiToken(userId, "alerts-kind-check");
    const badApiRes = await alertsPost(
      new Request(
        `http://localhost/api/v1/workspaces/${workspace.slug}/alerts`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${personal.token}`,
          },
          body: JSON.stringify({
            name: "Workspace Anomaly Rejected",
            kind: "runtime_anomaly",
            enabled: true,
            webhookUrl,
          }),
        },
      ),
      { params: Promise.resolve({ slug: workspace.slug }) },
    );
    expect(badApiRes.status).toBe(400);
    await expect(
      createAlertRule(workspaceId, userId, {
        name: "Workspace Anomaly Rejected",
        kind: "runtime_anomaly",
        enabled: true,
        webhookUrl,
        threshold: 1,
        windowSeconds: 300,
        cooldownSeconds: 300,
      }),
    ).rejects.toThrow("ALERT_RULE_KIND_SYSTEM_ONLY");

    // Defense-in-depth: legacy/manual workspace-scoped runtime_anomaly rows must NOT receive cluster-wide RuntimeNode alerts.
    const workspaceAnomalyRule = await db.alertRule.create({
      data: {
        workspaceId,
        name: "Workspace Anomaly Isolated",
        kind: "runtime_anomaly",
        enabled: true,
        webhookUrl,
        threshold: 1,
        windowSeconds: 300,
        cooldownSeconds: 300,
      },
    });

    // System/admin rule (workspaceId: null) receives unexpected offline RuntimeNode alerts.
    const anomalyRule = await db.alertRule.create({
      data: {
        workspaceId: null,
        name: "Runtime Offline",
        kind: "runtime_anomaly",
        enabled: true,
        webhookUrl,
        threshold: 1,
        windowSeconds: 300,
        cooldownSeconds: 300,
      },
    });
    systemRuleId = anomalyRule.id;

    // Clean shutdown nodes must not trigger runtime_anomaly.
    await db.runtimeNode.create({
      data: {
        nodeId: `alerts-test-clean-${randomUUID().slice(0, 8)}`,
        role: "runtime",
        status: "offline",
        capabilities: { gracefulShutdown: true },
      },
    });

    const cleanSweep = await sweepPeriodicAlerts({ allowLocalhost: true });
    expect(cleanSweep).toBe(1); // Only backlogRule fires

    await db.runtimeNode.create({
      data: {
        nodeId: `alerts-test-${randomUUID().slice(0, 8)}`,
        role: "runtime",
        status: "offline",
        capabilities: { gracefulShutdown: false },
      },
    });

    const swept = await sweepPeriodicAlerts({ allowLocalhost: true });
    expect(swept).toBeGreaterThanOrEqual(1);

    const workspaceDeliveries = await db.alertDelivery.findMany({
      where: { ruleId: workspaceAnomalyRule.id },
    });
    expect(workspaceDeliveries).toHaveLength(0);

    const deliveries = await db.alertDelivery.findMany({
      where: {
        ruleId: { in: [mcpRule.id, backlogRule.id, anomalyRule.id] },
        status: "sent",
      },
    });
    expect(deliveries.length).toBeGreaterThanOrEqual(3);
  });

  it("redacts webhookUrl path and query secrets in API responses while delivering to the full URL", async () => {
    const secretPath = "secret-hook-path-xyz";
    const secretQuery = "supersecret-token-value";
    const fullUrl = `${webhookUrl}/${secretPath}?token=${secretQuery}`;
    const workspace = await db.workspace.findUniqueOrThrow({
      where: { id: workspaceId },
      select: { slug: true },
    });
    const personal = await createApiToken(userId, "alerts-redact-check");

    const created = await createAlertRule(workspaceId, userId, {
      name: "Redacted Webhook Rule",
      kind: "budget_exceeded",
      enabled: true,
      webhookUrl: fullUrl,
      threshold: 1,
      windowSeconds: 300,
      cooldownSeconds: 300,
    });
    expect(created.webhookUrl).toBe(redactAlertWebhookUrl(fullUrl));
    expect(created.webhookUrl).not.toContain(secretPath);
    expect(created.webhookUrl).not.toContain(secretQuery);

    const fetched = await getAlertRule(workspaceId, created.id);
    expect(fetched?.webhookUrl).not.toContain(secretPath);
    expect(fetched?.webhookUrl).not.toContain(secretQuery);

    const listed = await listAlertRules(workspaceId);
    expect(listed.find((r) => r.id === created.id)?.webhookUrl).not.toContain(
      secretPath,
    );

    const apiRes = await alertsGet(
      new Request(
        `http://localhost/api/v1/workspaces/${workspace.slug}/alerts`,
        {
          headers: { authorization: `Bearer ${personal.token}` },
        },
      ),
      { params: Promise.resolve({ slug: workspace.slug }) },
    );
    expect(apiRes.status).toBe(200);
    const apiBodyText = await apiRes.text();
    expect(apiBodyText).not.toContain(secretPath);
    expect(apiBodyText).not.toContain(secretQuery);

    // Delivery still uses the unredacted DB URL.
    receivedWebhooks.length = 0;
    const delivery = await testFireAlertRule(workspaceId, created.id, userId, {
      allowLocalhost: true,
    });
    expect(delivery?.status).toBe("sent");
    expect(delivery?.httpStatus).toBe(200);
    expect(receivedWebhooks).toHaveLength(1);
  });
});
