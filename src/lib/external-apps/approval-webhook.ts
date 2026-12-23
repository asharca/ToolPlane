import "server-only";
import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { db } from "@/lib/db";
import { isPublicIpAddress } from "@/lib/observability/alerts";
import { logSystemEvent } from "@/lib/observability/system";
import { runtimeEnv } from "@/lib/runtime-env";
import { decryptSecretText } from "@/lib/security/secrets";
import {
  type ExternalAppApprovalDispatchInput,
  type ExternalAppApprovalDispatchResult,
  type ExternalAppApprovalWebhookPayload,
  registerExternalAppApprovalHook,
} from "./approval-webhook-contract";

const WEBHOOK_TIMEOUT_MS = 5_000;

function allowPrivateWebhooks(): boolean {
  return (
    process.env.NODE_ENV === "test" ||
    process.env.TOOLPLANE_ALLOW_PRIVATE_WEBHOOKS === "1"
  );
}

type PinnedWebhookTarget = {
  url: URL;
  address: string;
  family: 4 | 6;
};

export function isValidApprovalWebhookUrl(
  rawUrl: string,
  options: { allowPrivate?: boolean } = {},
): boolean {
  if (!rawUrl || rawUrl !== rawUrl.trim() || rawUrl.length > 2_048) {
    return false;
  }
  const allowPrivate = options.allowPrivate ?? allowPrivateWebhooks();
  try {
    const url = new URL(rawUrl);
    if (
      url.username ||
      url.password ||
      url.port === "0" ||
      url.hash ||
      !url.hostname
    ) {
      return false;
    }
    if (allowPrivate) {
      if (url.protocol !== "https:" && url.protocol !== "http:") return false;
      return true;
    }
    if (url.protocol !== "https:") return false;
    const host = url.hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .replace(/\.$/, "");
    if (
      !host ||
      host.includes("%") ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    ) {
      return false;
    }
    const family = isIP(host);
    if (family !== 0) {
      return isPublicIpAddress(host);
    }
    if (host.includes(":")) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function resolveAndPinWebhookTarget(
  rawUrl: string,
): Promise<PinnedWebhookTarget | null> {
  const allowPrivate = allowPrivateWebhooks();
  if (!isValidApprovalWebhookUrl(rawUrl, { allowPrivate })) return null;
  try {
    const url = new URL(rawUrl);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const ipFamily = isIP(host);
    const records =
      ipFamily !== 0
        ? [{ address: host, family: ipFamily }]
        : await lookup(host, { all: true, verbatim: true });
    if (!records.length) return null;
    if (
      !allowPrivate &&
      !records.every((record) => isPublicIpAddress(record.address))
    ) {
      return null;
    }
    const first = records[0];
    return {
      url,
      address: first.address,
      family: first.family === 6 ? 6 : 4,
    };
  } catch {
    return null;
  }
}

function postPinnedWebhook(
  target: PinnedWebhookTarget,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number; networkError?: Error }> {
  return new Promise((resolve) => {
    const requester =
      target.url.protocol === "http:" ? httpRequest : httpsRequest;
    const signal = AbortSignal.timeout(WEBHOOK_TIMEOUT_MS);
    const req = requester(
      target.url,
      {
        method: "POST",
        agent: false,
        signal,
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
        resolve({ status: res.statusCode ?? 0 });
      },
    );
    req.on("error", (err) => {
      resolve({
        status: 0,
        networkError: err instanceof Error ? err : new Error(String(err)),
      });
    });
    req.end(body);
  });
}

export function signExternalAppWebhookPayload(
  secret: string,
  rawBody: string,
): string {
  const digest = createHmac("sha256", secret).update(rawBody).digest("hex");
  return `sha256=${digest}`;
}

export function buildApprovalCallbackUrl(approvalId: string): string {
  const appBase = (
    runtimeEnv("NEXT_PUBLIC_APP_URL")?.trim() || "http://127.0.0.1:3000"
  ).replace(/\/+$/, "");
  return `${appBase}/api/v1/external-apps/approvals/${encodeURIComponent(approvalId)}/decide`;
}

export async function dispatchExternalAppApprovalWebhook(
  input: ExternalAppApprovalDispatchInput,
): Promise<ExternalAppApprovalDispatchResult> {
  const app = await db.externalApp.findFirst({
    where: {
      id: input.appId,
      workspaceId: input.workspaceId,
      status: "active",
    },
    select: {
      id: true,
      approvalWebhookUrl: true,
      approvalWebhookSecret: true,
    },
  });

  if (!app?.approvalWebhookUrl) {
    return { configured: false, dispatched: false };
  }

  const webhookUrl = app.approvalWebhookUrl;
  const pinnedTarget = await resolveAndPinWebhookTarget(webhookUrl);
  if (!pinnedTarget) {
    logSystemEvent("external_app.approval_webhook.blocked", {
      domain: "agent",
      level: "warn",
      outcome: "denied",
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      taskId: input.taskId,
      errorCode: "APPROVAL_WEBHOOK_URL_BLOCKED",
    });
    return {
      configured: true,
      dispatched: false,
      error: "approval_webhook_url_blocked",
    };
  }

  let secret: string | null = null;
  if (app.approvalWebhookSecret) {
    try {
      secret = decryptSecretText(app.approvalWebhookSecret);
    } catch {
      return {
        configured: true,
        dispatched: false,
        error: "approval_webhook_secret_invalid",
      };
    }
  }

  const payload: ExternalAppApprovalWebhookPayload = {
    event: "tool_approval.requested",
    approvalId: input.approvalId,
    appId: input.appId,
    workspaceId: input.workspaceId,
    agentId: input.agentId,
    conversationId: input.conversationId,
    taskId: input.taskId,
    toolName: input.toolName,
    argumentSummary: input.argumentSummary,
    shortCode: input.shortCode,
    expiresAt: input.expiresAt.toISOString(),
    callbackUrl: buildApprovalCallbackUrl(input.approvalId),
  };

  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": "toolplane-approval-webhook/1",
    "x-toolplane-event": payload.event,
  };
  if (secret) {
    headers["x-toolplane-signature-256"] = signExternalAppWebhookPayload(
      secret,
      body,
    );
  }

  const delivery = await postPinnedWebhook(pinnedTarget, headers, body);
  if (delivery.networkError) {
    logSystemEvent("external_app.approval_webhook.failed", {
      domain: "agent",
      level: "warn",
      outcome: "error",
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      taskId: input.taskId,
      errorCode: "APPROVAL_WEBHOOK_DELIVERY_FAILED",
      error: delivery.networkError,
    });
    return {
      configured: true,
      dispatched: false,
      error: "network_error",
    };
  }

  if (delivery.status < 200 || delivery.status >= 300) {
    logSystemEvent("external_app.approval_webhook.failed", {
      domain: "agent",
      level: "warn",
      outcome: "error",
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      taskId: input.taskId,
      httpStatus: delivery.status,
      errorCode: "APPROVAL_WEBHOOK_DELIVERY_FAILED",
    });
    return {
      configured: true,
      dispatched: false,
      httpStatus: delivery.status,
      error: `http_${delivery.status}`,
    };
  }

  return {
    configured: true,
    dispatched: true,
    httpStatus: delivery.status,
  };
}

registerExternalAppApprovalHook(dispatchExternalAppApprovalWebhook);
