import "server-only";
import { createHmac, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { decryptSecretText, encryptSecretText } from "@/lib/security/secrets";
import { writeAudit } from "./audit";
import { getOtlpExporter } from "./otel";

export const ALERT_RULE_KINDS = [
  "budget_exceeded",
  "mcp_consecutive_errors",
  "approval_backlog",
  "runtime_anomaly",
] as const;

export const WORKSPACE_ALERT_RULE_KINDS = [
  "budget_exceeded",
  "mcp_consecutive_errors",
  "approval_backlog",
] as const;

export type AlertRuleKind = (typeof ALERT_RULE_KINDS)[number];
export type WorkspaceAlertRuleKind =
  (typeof WORKSPACE_ALERT_RULE_KINDS)[number];

export const AlertRuleInputSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    kind: z.enum(ALERT_RULE_KINDS),
    enabled: z.boolean().default(true),
    webhookUrl: z.string().trim().url().max(1000),
    secret: z.string().min(8).max(512).optional(),
    threshold: z.number().int().min(1).max(10_000).default(3),
    windowSeconds: z.number().int().min(10).max(86_400).default(300),
    cooldownSeconds: z.number().int().min(0).max(86_400).default(900),
  })
  .strict();

export const WorkspaceAlertRuleInputSchema = AlertRuleInputSchema.extend({
  kind: z.enum(WORKSPACE_ALERT_RULE_KINDS),
}).strict();

export const AlertRuleUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    enabled: z.boolean().optional(),
    webhookUrl: z.string().trim().url().max(1000).optional(),
    secret: z.string().min(8).max(512).nullable().optional(),
    threshold: z.number().int().min(1).max(10_000).optional(),
    windowSeconds: z.number().int().min(10).max(86_400).optional(),
    cooldownSeconds: z.number().int().min(0).max(86_400).optional(),
  })
  .strict();

export type AlertRuleInput = z.infer<typeof AlertRuleInputSchema>;
export type AlertRuleUpdateInput = z.infer<typeof AlertRuleUpdateSchema>;

export type AlertRulePublic = {
  id: string;
  workspaceId: string | null;
  name: string;
  kind: AlertRuleKind;
  enabled: boolean;
  webhookUrl: string;
  hasSecret: boolean;
  threshold: number;
  windowSeconds: number;
  cooldownSeconds: number;
  lastTriggeredAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

const blocked = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  blocked.addSubnet(address, prefix, "ipv6");
}
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

export function isPublicIpAddress(address: string): boolean {
  const family = isIP(address);
  return family === 4
    ? !blocked.check(address, "ipv4")
    : family === 6 &&
        globalV6.check(address, "ipv6") &&
        !blocked.check(address, "ipv6");
}

function isLoopbackAddress(address: string): boolean {
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1"
  );
}

function isLocalhostHostname(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1"
  );
}

export type PinnedAlertTarget = {
  url: URL;
  address: string;
  family: 4 | 6;
};

export async function validateAndPinAlertUrl(
  rawUrl: string,
  options: {
    allowLocalhost?: boolean;
    lookupFn?: (
      host: string,
    ) => Promise<Array<{ address: string; family: number }>>;
  } = {},
): Promise<PinnedAlertTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("ALERT_WEBHOOK_URL_INVALID");
  }
  if (
    rawUrl !== rawUrl.trim() ||
    url.username ||
    url.password ||
    url.port === "0" ||
    url.hash
  ) {
    throw new Error("ALERT_WEBHOOK_URL_INVALID");
  }

  const allowLocalhost =
    options.allowLocalhost ??
    process.env.TOOLPLANE_ALLOW_LOCAL_WEBHOOKS === "1";

  const host = url.hostname.replace(/^\[|\]$/g, "");
  const isLocalHost = isLocalhostHostname(host);

  if (url.protocol !== "https:") {
    if (!(allowLocalhost && url.protocol === "http:" && isLocalHost)) {
      throw new Error("ALERT_WEBHOOK_HTTPS_REQUIRED");
    }
  }

  const resolve =
    options.lookupFn ??
    ((h: string) =>
      isIP(h)
        ? Promise.resolve([{ address: h, family: isIP(h) }])
        : lookup(h, { all: true, verbatim: true }));

  const resolved = await resolve(host);
  if (!resolved.length) {
    throw new Error("ALERT_WEBHOOK_DNS_FAILED");
  }

  for (const item of resolved) {
    const publicIp = isPublicIpAddress(item.address);
    const permittedLoopback =
      allowLocalhost && isLocalHost && isLoopbackAddress(item.address);
    if (!publicIp && !permittedLoopback) {
      throw new Error("ALERT_WEBHOOK_NETWORK_BLOCKED");
    }
  }

  const first = resolved[0];
  return {
    url,
    address: first.address,
    family: first.family === 6 ? 6 : 4,
  };
}

export async function isPublicHttpsOrOptInUrl(
  rawUrl: string,
  options: {
    allowLocalhost?: boolean;
    lookupFn?: (
      host: string,
    ) => Promise<Array<{ address: string; family: number }>>;
  } = {},
): Promise<boolean> {
  try {
    await validateAndPinAlertUrl(rawUrl, options);
    return true;
  } catch {
    return false;
  }
}

export function signAlertPayload(bodyJson: string, secret: string): string {
  const digest = createHmac("sha256", secret).update(bodyJson).digest("hex");
  return `sha256=${digest}`;
}

export type AlertWebhookTransport = (
  target: PinnedAlertTarget,
  headers: Record<string, string>,
  body: string,
) => Promise<{ status: number; error?: string }>;

const defaultWebhookTransport: AlertWebhookTransport = async (
  target,
  headers,
  body,
) => {
  return new Promise<{ status: number; error?: string }>((resolve) => {
    const requester =
      target.url.protocol === "http:" ? httpRequest : httpsRequest;
    const abortSignal = AbortSignal.timeout(5_000);
    const req = requester(
      target.url,
      {
        method: "POST",
        agent: false,
        signal: abortSignal,
        family: target.family,
        lookup: (_host, opts, cb) => {
          if (opts.all) {
            cb(null, [{ address: target.address, family: target.family }]);
          } else {
            cb(null, target.address, target.family);
          }
        },
        headers: {
          ...headers,
          "content-length": String(Buffer.byteLength(body)),
        },
      },
      (res) => {
        res.resume();
        const status = res.statusCode ?? 0;
        resolve({
          status,
          ...(status >= 200 && status < 300 ? {} : { error: `HTTP ${status}` }),
        });
      },
    );
    req.on("error", (err) => {
      resolve({
        status: 0,
        error: err instanceof Error ? err.message : "Webhook delivery failed",
      });
    });
    req.end(body);
  });
};

export function redactAlertWebhookUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname !== "/" || parsed.search ? "/..." : ""}`;
  } catch {
    return "[redacted]";
  }
}

function toPublicRule(row: {
  id: string;
  workspaceId: string | null;
  name: string;
  kind: string;
  enabled: boolean;
  webhookUrl: string;
  encryptedSecret: unknown;
  threshold: number;
  windowSeconds: number;
  cooldownSeconds: number;
  lastTriggeredAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): AlertRulePublic {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    kind: row.kind as AlertRuleKind,
    enabled: row.enabled,
    webhookUrl: redactAlertWebhookUrl(row.webhookUrl),
    hasSecret:
      row.encryptedSecret !== null && row.encryptedSecret !== undefined,
    threshold: row.threshold,
    windowSeconds: row.windowSeconds,
    cooldownSeconds: row.cooldownSeconds,
    lastTriggeredAt: row.lastTriggeredAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function listAlertRules(workspaceId: string) {
  const rows = await db.alertRule.findMany({
    where: { workspaceId },
    orderBy: [{ createdAt: "desc" }],
  });
  return rows.map(toPublicRule);
}

export async function getAlertRule(workspaceId: string, ruleId: string) {
  const row = await db.alertRule.findFirst({
    where: { id: ruleId, workspaceId },
  });
  return row ? toPublicRule(row) : null;
}

export async function listAlertDeliveries(
  workspaceId: string,
  ruleId?: string,
  limit = 50,
) {
  return db.alertDelivery.findMany({
    where: {
      workspaceId,
      ...(ruleId ? { ruleId } : {}),
    },
    orderBy: [{ createdAt: "desc" }],
    take: Math.min(200, Math.max(1, limit)),
  });
}

export async function createAlertRule(
  workspaceId: string,
  actorId: string,
  input: AlertRuleInput,
): Promise<AlertRulePublic> {
  const parsed = AlertRuleInputSchema.parse(input);
  if (parsed.kind === "runtime_anomaly") {
    throw new Error("ALERT_RULE_KIND_SYSTEM_ONLY");
  }
  await validateAndPinAlertUrl(parsed.webhookUrl);
  const encryptedSecret = parsed.secret
    ? (encryptSecretText(parsed.secret) as Prisma.InputJsonValue)
    : undefined;

  const created = await db.$transaction(async (tx) => {
    const row = await tx.alertRule.create({
      data: {
        workspaceId,
        name: parsed.name,
        kind: parsed.kind,
        enabled: parsed.enabled,
        webhookUrl: parsed.webhookUrl,
        ...(encryptedSecret !== undefined ? { encryptedSecret } : {}),
        threshold: parsed.threshold,
        windowSeconds: parsed.windowSeconds,
        cooldownSeconds: parsed.cooldownSeconds,
      },
    });
    await writeAudit(tx, {
      actorId,
      workspaceId,
      action: "alert_rule.created",
      targetType: "alertRule",
      targetId: row.id,
      changes: {
        name: row.name,
        kind: row.kind,
        threshold: row.threshold,
        windowSeconds: row.windowSeconds,
        cooldownSeconds: row.cooldownSeconds,
      },
    });
    return row;
  });

  return toPublicRule(created);
}

export async function updateAlertRule(
  workspaceId: string,
  ruleId: string,
  actorId: string,
  input: AlertRuleUpdateInput,
): Promise<AlertRulePublic | null> {
  const parsed = AlertRuleUpdateSchema.parse(input);
  if (parsed.webhookUrl) {
    await validateAndPinAlertUrl(parsed.webhookUrl);
  }
  const existing = await db.alertRule.findFirst({
    where: { id: ruleId, workspaceId },
  });
  if (!existing) return null;

  const updated = await db.$transaction(async (tx) => {
    const row = await tx.alertRule.update({
      where: { id: existing.id },
      data: {
        ...(parsed.name !== undefined ? { name: parsed.name } : {}),
        ...(parsed.enabled !== undefined ? { enabled: parsed.enabled } : {}),
        ...(parsed.webhookUrl !== undefined
          ? { webhookUrl: parsed.webhookUrl }
          : {}),
        ...(parsed.secret === null
          ? { encryptedSecret: null as unknown as Prisma.InputJsonValue }
          : parsed.secret !== undefined
            ? {
                encryptedSecret: encryptSecretText(
                  parsed.secret,
                ) as Prisma.InputJsonValue,
              }
            : {}),
        ...(parsed.threshold !== undefined
          ? { threshold: parsed.threshold }
          : {}),
        ...(parsed.windowSeconds !== undefined
          ? { windowSeconds: parsed.windowSeconds }
          : {}),
        ...(parsed.cooldownSeconds !== undefined
          ? { cooldownSeconds: parsed.cooldownSeconds }
          : {}),
      },
    });
    await writeAudit(tx, {
      actorId,
      workspaceId,
      action: "alert_rule.updated",
      targetType: "alertRule",
      targetId: row.id,
      changes: {
        name: row.name,
        enabled: row.enabled,
        threshold: row.threshold,
      },
    });
    return row;
  });

  return toPublicRule(updated);
}

export async function deleteAlertRule(
  workspaceId: string,
  ruleId: string,
  actorId: string,
): Promise<boolean> {
  const existing = await db.alertRule.findFirst({
    where: { id: ruleId, workspaceId },
    select: { id: true, name: true },
  });
  if (!existing) return false;
  await db.$transaction(async (tx) => {
    await tx.alertRule.delete({ where: { id: existing.id } });
    await writeAudit(tx, {
      actorId,
      workspaceId,
      action: "alert_rule.deleted",
      targetType: "alertRule",
      targetId: existing.id,
      changes: { name: existing.name },
    });
  });
  return true;
}

async function deliverRuleAlert(input: {
  rule: {
    id: string;
    workspaceId: string | null;
    name: string;
    kind: string;
    webhookUrl: string;
    encryptedSecret: unknown;
    cooldownSeconds: number;
    lastTriggeredAt: Date | null;
  };
  fingerprint: string;
  summary: string;
  details: Record<string, unknown>;
  bypassCooldown?: boolean;
  transport?: AlertWebhookTransport;
  allowLocalhost?: boolean;
}) {
  const { rule } = input;
  const now = new Date();
  if (!input.bypassCooldown) {
    const cooldownCutoff = new Date(
      now.getTime() - rule.cooldownSeconds * 1000,
    );
    const claimed = await db.alertRule.updateMany({
      where: {
        id: rule.id,
        enabled: true,
        OR: [
          { lastTriggeredAt: null },
          { lastTriggeredAt: { lt: cooldownCutoff } },
        ],
      },
      data: { lastTriggeredAt: now },
    });
    if (claimed.count === 0) return null;
  }

  const deliveryId = randomUUID();
  const payload = {
    id: deliveryId,
    event: input.bypassCooldown ? "alert.test" : "alert.triggered",
    kind: rule.kind,
    ruleId: rule.id,
    ruleName: rule.name,
    workspaceId: rule.workspaceId,
    fingerprint: input.fingerprint,
    occurredAt: now.toISOString(),
    summary: input.summary,
    details: input.details,
  };
  const bodyJson = JSON.stringify(payload);

  let status: "sent" | "failed" = "failed";
  let httpStatus: number | null = null;
  let errorText: string | null = null;

  try {
    const target = await validateAndPinAlertUrl(rule.webhookUrl, {
      allowLocalhost: input.allowLocalhost,
    });
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-toolplane-alert-id": deliveryId,
      "x-toolplane-alert-kind": rule.kind,
    };
    if (rule.encryptedSecret) {
      const secret = decryptSecretText(rule.encryptedSecret);
      headers["x-toolplane-signature-256"] = signAlertPayload(bodyJson, secret);
    }
    const transport = input.transport ?? defaultWebhookTransport;
    const result = await transport(target, headers, bodyJson);
    httpStatus = result.status || null;
    if (result.status >= 200 && result.status < 300) {
      status = "sent";
    } else {
      errorText = result.error ?? `HTTP ${result.status}`;
    }
  } catch (err) {
    errorText = err instanceof Error ? err.message : String(err);
  }

  const safeErrorText = errorText
    ? errorText
        .replaceAll(rule.webhookUrl, redactAlertWebhookUrl(rule.webhookUrl))
        .slice(0, 1000)
    : null;

  return db.alertDelivery.create({
    data: {
      ruleId: rule.id,
      workspaceId: rule.workspaceId,
      kind: rule.kind,
      fingerprint: input.fingerprint,
      status,
      httpStatus,
      error: safeErrorText,
      payload: payload as Prisma.InputJsonValue,
    },
  });
}

export async function testFireAlertRule(
  workspaceId: string,
  ruleId: string,
  actorId: string,
  options?: {
    transport?: AlertWebhookTransport;
    allowLocalhost?: boolean;
  },
) {
  const rule = await db.alertRule.findFirst({
    where: { id: ruleId, workspaceId },
  });
  if (!rule) return null;
  return deliverRuleAlert({
    rule,
    fingerprint: `test:${rule.id}:${Date.now()}`,
    summary: `Test alert for rule "${rule.name}" (${rule.kind})`,
    details: { test: true, triggeredByActorId: actorId },
    bypassCooldown: true,
    transport: options?.transport,
    allowLocalhost: options?.allowLocalhost,
  });
}

export type AlertEvaluationEvent = {
  domain: string;
  eventName: string;
  outcome?: string | null;
  workspaceId?: string | null;
  deploymentId?: string | null;
  agentId?: string | null;
  errorCode?: string | null;
  occurredAt?: Date;
};

const RUNTIME_ANOMALY_EVENTS = new Set([
  "runtime.owner.uncertain",
  "runtime.owner.lease_lost",
  "runtime.sandbox.orphan_containers",
  "runtime.node.offline",
]);

export async function evaluateAlertsForEvent(
  event: AlertEvaluationEvent,
  options?: { transport?: AlertWebhookTransport; allowLocalhost?: boolean },
): Promise<number> {
  const candidateKinds: AlertRuleKind[] = [];
  if (event.eventName === "agent.budget.exceeded") {
    candidateKinds.push("budget_exceeded");
  }
  if (
    event.domain === "mcp" &&
    (event.outcome === "error" || event.outcome === "timeout") &&
    event.deploymentId
  ) {
    candidateKinds.push("mcp_consecutive_errors");
  }
  if (RUNTIME_ANOMALY_EVENTS.has(event.eventName)) {
    candidateKinds.push("runtime_anomaly");
  }
  if (candidateKinds.length === 0) return 0;
  if (typeof db?.alertRule?.findMany !== "function") return 0;

  const rules = await db.alertRule.findMany({
    where: {
      enabled: true,
      kind: { in: candidateKinds },
      OR: [
        ...(event.workspaceId ? [{ workspaceId: event.workspaceId }] : []),
        { workspaceId: null },
      ],
    },
  });
  if (rules.length === 0) return 0;

  let fired = 0;
  for (const rule of rules) {
    if (rule.kind === "budget_exceeded") {
      const delivery = await deliverRuleAlert({
        rule,
        fingerprint: `budget:${event.workspaceId ?? "system"}:${event.agentId ?? "unknown"}`,
        summary: `Agent monthly budget exceeded${event.agentId ? ` for agent ${event.agentId}` : ""}`,
        details: {
          agentId: event.agentId ?? null,
          errorCode: event.errorCode ?? "AGENT_BUDGET_EXCEEDED",
        },
        transport: options?.transport,
        allowLocalhost: options?.allowLocalhost,
      });
      if (delivery) fired += 1;
      continue;
    }

    if (rule.kind === "mcp_consecutive_errors" && event.deploymentId) {
      const since = new Date(Date.now() - rule.windowSeconds * 1000);
      const recent = await db.logEvent.findMany({
        where: {
          domain: "mcp",
          deploymentId: event.deploymentId,
          createdAt: { gte: since },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: rule.threshold,
        select: { outcome: true, errorCode: true },
      });
      if (
        recent.length >= rule.threshold &&
        recent.every((r) => r.outcome === "error" || r.outcome === "timeout")
      ) {
        const delivery = await deliverRuleAlert({
          rule,
          fingerprint: `mcp_errors:${event.deploymentId}`,
          summary: `MCP deployment ${event.deploymentId} recorded ${recent.length} consecutive errors`,
          details: {
            deploymentId: event.deploymentId,
            consecutiveErrors: recent.length,
            windowSeconds: rule.windowSeconds,
            lastErrorCode: event.errorCode ?? recent[0]?.errorCode ?? null,
          },
          transport: options?.transport,
          allowLocalhost: options?.allowLocalhost,
        });
        if (delivery) fired += 1;
      }
      continue;
    }

    if (rule.kind === "runtime_anomaly") {
      if (!event.workspaceId && rule.workspaceId !== null) continue;
      const delivery = await deliverRuleAlert({
        rule,
        fingerprint: `runtime_anomaly:${event.eventName}`,
        summary: `Runtime anomaly detected: ${event.eventName}`,
        details: {
          eventName: event.eventName,
          errorCode: event.errorCode ?? null,
        },
        transport: options?.transport,
        allowLocalhost: options?.allowLocalhost,
      });
      if (delivery) fired += 1;
    }
  }
  return fired;
}

export async function sweepPeriodicAlerts(options?: {
  transport?: AlertWebhookTransport;
  allowLocalhost?: boolean;
}): Promise<number> {
  const now = new Date();
  const [agentPending, gatewayPending] = await Promise.all([
    db.agentToolApproval.count({
      where: { status: "pending", expiresAt: { gt: now } },
    }),
    db.mcpGatewayApproval.count({
      where: { status: "pending", expiresAt: { gt: now } },
    }),
  ]);
  getOtlpExporter().setPendingApprovals(agentPending + gatewayPending);

  const rules = await db.alertRule.findMany({
    where: {
      enabled: true,
      kind: { in: ["approval_backlog", "runtime_anomaly"] },
    },
  });
  if (rules.length === 0) return 0;

  let fired = 0;
  for (const rule of rules) {
    if (rule.kind === "approval_backlog") {
      const agentWhere: Prisma.AgentToolApprovalWhereInput = {
        status: "pending",
        expiresAt: { gt: now },
        ...(rule.workspaceId ? { workspaceId: rule.workspaceId } : {}),
      };
      const gwWhere: Prisma.McpGatewayApprovalWhereInput = {
        status: "pending",
        expiresAt: { gt: now },
        ...(rule.workspaceId ? { workspaceId: rule.workspaceId } : {}),
      };
      const [aCount, gCount, oldestAgent, oldestGw] = await Promise.all([
        db.agentToolApproval.count({ where: agentWhere }),
        db.mcpGatewayApproval.count({ where: gwWhere }),
        db.agentToolApproval.findFirst({
          where: agentWhere,
          orderBy: { createdAt: "asc" },
          select: { createdAt: true },
        }),
        db.mcpGatewayApproval.findFirst({
          where: gwWhere,
          orderBy: { createdAt: "asc" },
          select: { createdAt: true },
        }),
      ]);
      const totalPending = aCount + gCount;
      const oldestMs = Math.min(
        oldestAgent
          ? oldestAgent.createdAt.getTime()
          : Number.POSITIVE_INFINITY,
        oldestGw ? oldestGw.createdAt.getTime() : Number.POSITIVE_INFINITY,
      );
      const oldestAgeSeconds = Number.isFinite(oldestMs)
        ? Math.floor((now.getTime() - oldestMs) / 1000)
        : 0;

      if (
        totalPending > 0 &&
        (totalPending >= rule.threshold ||
          oldestAgeSeconds >= rule.windowSeconds)
      ) {
        const delivery = await deliverRuleAlert({
          rule,
          fingerprint: `approval_backlog:${rule.workspaceId ?? "system"}`,
          summary: `Approval backlog alert: ${totalPending} pending approvals (oldest ${oldestAgeSeconds}s)`,
          details: {
            pendingCount: totalPending,
            agentPending: aCount,
            gatewayPending: gCount,
            oldestAgeSeconds,
            threshold: rule.threshold,
          },
          transport: options?.transport,
          allowLocalhost: options?.allowLocalhost,
        });
        if (delivery) fired += 1;
      }
      continue;
    }

    if (rule.kind === "runtime_anomaly") {
      // Cluster-wide RuntimeNode health belongs strictly to system/admin rules.
      if (rule.workspaceId !== null) continue;
      const recentSince = new Date(now.getTime() - rule.windowSeconds * 1000);
      const offlineNodes = await db.runtimeNode.findMany({
        where: {
          status: "offline",
          updatedAt: { gte: recentSince },
        },
        select: {
          nodeId: true,
          domain: true,
          lastHeartbeatAt: true,
          capabilities: true,
        },
      });
      const unexpectedOffline = offlineNodes.filter((n) => {
        const caps =
          n.capabilities &&
          typeof n.capabilities === "object" &&
          !Array.isArray(n.capabilities)
            ? (n.capabilities as Record<string, unknown>)
            : null;
        return caps?.gracefulShutdown !== true;
      });
      if (unexpectedOffline.length > 0) {
        const delivery = await deliverRuleAlert({
          rule,
          fingerprint: `runtime_nodes_offline:${unexpectedOffline
            .map((n) => n.nodeId)
            .sort()
            .join(",")}`,
          summary: `${unexpectedOffline.length} runtime node(s) marked offline`,
          details: {
            offlineNodeCount: unexpectedOffline.length,
            nodeIds: unexpectedOffline.map((n) => n.nodeId).slice(0, 20),
          },
          transport: options?.transport,
          allowLocalhost: options?.allowLocalhost,
        });
        if (delivery) fired += 1;
      }
    }
  }
  return fired;
}
