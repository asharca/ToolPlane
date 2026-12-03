import "server-only";
import { defineFailures } from "@/lib/errors/registry";
import { logSystemEvent } from "@/lib/observability/system";
import { db } from "@/lib/db";
import { updateAgentChannelConnectionCredentials } from "@/lib/agents/channel-connections";
import {
  configWithPairing,
  pairingFromConfig,
  type AgentChannelPairingState,
} from "@/lib/agents/channel-pairing-state";
import { getMessagingPlatform } from "@/lib/agents/platforms";
import {
  decryptSecretRecord,
  encryptSecretRecord,
} from "@/lib/security/secrets";

const pairingFailures = defineFailures({
  CHANNEL_PAIRING_REQUEST_FAILED: "Failed to request a pairing QR code.",
  CHANNEL_PAIRING_CHECK_FAILED: "Failed to check the pairing QR code.",
});

const WEIXIN_ILINK_BASE_URL = "https://ilinkai.weixin.qq.com";
const WEIXIN_GET_BOT_QR = "ilink/bot/get_bot_qrcode";
const WEIXIN_GET_QR_STATUS = "ilink/bot/get_qrcode_status";
const WEIXIN_APP_CLIENT_VERSION = (2 << 16) | (2 << 8) | 0;

type ChannelRow = NonNullable<
  Awaited<ReturnType<typeof db.agentChannelConnection.findFirst>>
>;

function expiresIn(seconds: number) {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

async function jsonFetch(url: string, init?: RequestInit) {
  const res = await fetch(url, {
    ...init,
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Pairing provider returned HTTP ${res.status}.`);
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object")
    throw new Error("Invalid JSON response.");
  return parsed as Record<string, unknown>;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" ? value.trim() : "";
}

function numberValue(value: unknown, fallback: number) {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}

function pairingSecrets(row: ChannelRow) {
  try {
    const config = record(row.config);
    return decryptSecretRecord(record(config.pairingSecrets));
  } catch {
    return {};
  }
}

async function updatePairing(
  row: ChannelRow,
  pairing: AgentChannelPairingState,
  secrets?: Record<string, string>,
) {
  const updated = await db.agentChannelConnection.update({
    where: { id: row.id },
    data: {
      config: configWithPairing(
        row.config,
        pairing,
        secrets === undefined ? undefined : encryptSecretRecord(secrets),
      ),
      lastError: pairing.error ?? null,
    },
  });
  return updated;
}

async function requestWeixinPairing(): Promise<AgentChannelPairingState> {
  const url = `${WEIXIN_ILINK_BASE_URL}/${WEIXIN_GET_BOT_QR}?bot_type=3`;
  const raw = await jsonFetch(url, {
    headers: {
      "iLink-App-Id": "bot",
      "iLink-App-ClientVersion": String(WEIXIN_APP_CLIENT_VERSION),
    },
  });
  const qrcode = text(raw.qrcode);
  const qrcodeUrl = text(raw.qrcode_img_content);
  if (!qrcode) throw new Error("Weixin returned an incomplete QR response.");
  return {
    provider: "weixin_ilink_qr",
    status: "waiting",
    qrPayload: qrcodeUrl || qrcode,
    scanUrl: qrcodeUrl || undefined,
    providerSessionId: qrcode,
    requestedAt: new Date().toISOString(),
    expiresAt: expiresIn(480),
    message: "Scan this QR in WeChat and confirm login.",
    extra: { baseUrl: WEIXIN_ILINK_BASE_URL },
  };
}

async function checkWeixinPairing(
  row: ChannelRow,
  pairing: AgentChannelPairingState,
) {
  const qrcode = pairing.providerSessionId;
  if (!qrcode) throw new Error("Weixin pairing session is missing QR id.");
  const baseUrl = pairing.extra?.baseUrl || WEIXIN_ILINK_BASE_URL;
  const raw = await jsonFetch(
    `${baseUrl}/${WEIXIN_GET_QR_STATUS}?qrcode=${encodeURIComponent(qrcode)}`,
    {
      headers: {
        "iLink-App-Id": "bot",
        "iLink-App-ClientVersion": String(WEIXIN_APP_CLIENT_VERSION),
      },
    },
  );
  const status = text(raw.status) || "wait";
  if (status === "confirmed") {
    const accountId = text(raw.ilink_bot_id);
    const token = text(raw.bot_token);
    const nextBaseUrl = text(raw.baseurl) || baseUrl;
    if (!accountId || !token)
      throw new Error(
        "Weixin login confirmed, but account ID or token was missing.",
      );
    await updateAgentChannelConnectionCredentials({
      workspaceId: row.workspaceId,
      connectionId: row.id,
      credentials: {
        WEIXIN_ACCOUNT_ID: accountId,
        WEIXIN_TOKEN: token,
        WEIXIN_BASE_URL: nextBaseUrl,
      },
    });
    const latest = await db.agentChannelConnection.findUniqueOrThrow({
      where: { id: row.id },
    });
    await updatePairing(latest, {
      ...pairing,
      status: "ready",
      qrPayload: undefined,
      lastCheckedAt: new Date().toISOString(),
      message: "Weixin login completed. Account ID and token were saved.",
      error: undefined,
      extra: { baseUrl: nextBaseUrl },
    });
    return;
  }
  if (status === "scaned_but_redirect") {
    const redirectHost = text(raw.redirect_host);
    await updatePairing(row, {
      ...pairing,
      status: "scanned",
      lastCheckedAt: new Date().toISOString(),
      message: "Scanned. Waiting for confirmation in WeChat.",
      extra: redirectHost
        ? { baseUrl: `https://${redirectHost}` }
        : pairing.extra,
    });
    return;
  }
  await updatePairing(row, {
    ...pairing,
    status:
      status === "expired"
        ? "expired"
        : status === "scaned"
          ? "scanned"
          : "waiting",
    lastCheckedAt: new Date().toISOString(),
    message:
      status === "scaned"
        ? "Scanned. Confirm login in WeChat."
        : `Weixin status: ${status}`,
    error: undefined,
  });
}

async function feishuRegistration(
  domain: string,
  params: Record<string, string>,
) {
  const origin =
    domain === "lark"
      ? "https://accounts.larksuite.com"
      : "https://accounts.feishu.cn";
  return jsonFetch(`${origin}/oauth/v1/app/registration`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
}

async function requestFeishuPairing(row: ChannelRow) {
  const domain =
    decryptSecretRecord(row.credentials).FEISHU_DOMAIN === "lark"
      ? "lark"
      : "feishu";
  await feishuRegistration(domain, { action: "init" });
  const raw = await feishuRegistration(domain, {
    action: "begin",
    archetype: "PersonalAgent",
    auth_method: "client_secret",
    request_user_info: "open_id",
  });
  const deviceCode = text(raw.device_code);
  const scanUrl = text(raw.verification_uri_complete);
  if (!deviceCode || !scanUrl)
    throw new Error("Feishu registration returned an incomplete response.");
  return {
    pairing: {
      provider: "feishu_device_qr",
      status: "waiting",
      qrPayload: scanUrl,
      scanUrl,
      requestedAt: new Date().toISOString(),
      expiresAt: expiresIn(numberValue(raw.expires_in, 600)),
      extra: { domain, interval: String(numberValue(raw.interval, 5)) },
    } satisfies AgentChannelPairingState,
    secrets: { deviceCode },
  };
}

async function checkFeishuPairing(
  row: ChannelRow,
  pairing: AgentChannelPairingState,
) {
  const deviceCode = pairingSecrets(row).deviceCode;
  if (!deviceCode) throw new Error("Request a new Feishu QR code.");
  const raw = await feishuRegistration(pairing.extra?.domain ?? "feishu", {
    action: "poll",
    device_code: deviceCode,
  });
  const appId = text(raw.client_id);
  const appSecret = text(raw.client_secret);
  if (appId && appSecret) {
    const updated = await updateAgentChannelConnectionCredentials({
      workspaceId: row.workspaceId,
      connectionId: row.id,
      credentials: {
        FEISHU_APP_ID: appId,
        FEISHU_APP_SECRET: appSecret,
        FEISHU_DOMAIN: pairing.extra?.domain ?? "feishu",
      },
    });
    if (updated.error) throw new Error(updated.error);
    const latest = await db.agentChannelConnection.findUniqueOrThrow({
      where: { id: row.id },
    });
    await updatePairing(
      latest,
      {
        ...pairing,
        status: "ready",
        qrPayload: undefined,
        scanUrl: undefined,
        lastCheckedAt: new Date().toISOString(),
        error: undefined,
      },
      {},
    );
    return;
  }
  const error = text(raw.error);
  if (
    error &&
    !["authorization_pending", "slow_down", "expired_token"].includes(error)
  ) {
    throw new Error(
      error === "access_denied"
        ? "Feishu authorization was denied."
        : "Feishu authorization failed.",
    );
  }
  await updatePairing(row, {
    ...pairing,
    status: error === "expired_token" ? "expired" : "waiting",
    lastCheckedAt: new Date().toISOString(),
    extra: {
      ...pairing.extra,
      interval: String(
        numberValue(pairing.extra?.interval, 5) +
          (error === "slow_down" ? 5 : 0),
      ),
    },
  });
}

type AgentChannelPairingResult = {
  error?: string;
  pairing?: AgentChannelPairingState;
};

export async function requestAgentChannelPairing(
  workspaceId: string,
  connectionId: string,
): Promise<AgentChannelPairingResult> {
  const row = await db.agentChannelConnection.findFirst({
    where: { id: connectionId, workspaceId },
  });
  if (!row) return { error: "Channel connection not found." };
  const platform = getMessagingPlatform(row.platform);
  if (!platform?.pairing)
    return { error: "This platform does not use QR pairing." };

  try {
    const requested =
      platform.pairing.provider === "feishu_device_qr"
        ? await requestFeishuPairing(row)
        : { pairing: await requestWeixinPairing(), secrets: undefined };
    await updatePairing(row, requested.pairing, requested.secrets);
    const pairing = requested.pairing;
    return { pairing };
  } catch (error) {
    logSystemEvent("channel.pairing.request_failed", {
      domain: "channel",
      workspaceId,
      channelId: connectionId,
      error,
    });
    const message = pairingFailures.text("CHANNEL_PAIRING_REQUEST_FAILED");
    const pairing: AgentChannelPairingState = {
      provider: platform.pairing.provider,
      status: "error",
      requestedAt: new Date().toISOString(),
      message,
      error: message,
    };
    await updatePairing(row, pairing);
    return { error: message, pairing };
  }
}

export async function checkAgentChannelPairing(
  workspaceId: string,
  connectionId: string,
): Promise<AgentChannelPairingResult> {
  const row = await db.agentChannelConnection.findFirst({
    where: { id: connectionId, workspaceId },
  });
  if (!row) return { error: "Channel connection not found." };
  const platform = getMessagingPlatform(row.platform);
  if (!platform?.pairing)
    return { error: "This platform does not use QR pairing." };
  const pairing = pairingFromConfig(row.config);
  if (pairing?.provider !== platform.pairing.provider)
    return { error: "Request a QR code first." };
  if (["ready", "expired", "error"].includes(pairing.status)) return {};
  if (pairing.expiresAt && Date.parse(pairing.expiresAt) <= Date.now()) {
    await updatePairing(
      row,
      {
        ...pairing,
        status: "expired",
        qrPayload: undefined,
        scanUrl: undefined,
      },
      {},
    );
    return {};
  }

  try {
    if (pairing.provider === "feishu_device_qr")
      await checkFeishuPairing(row, pairing);
    else await checkWeixinPairing(row, pairing);
    return {};
  } catch (error) {
    logSystemEvent("channel.pairing.check_failed", {
      domain: "channel",
      workspaceId,
      channelId: connectionId,
      error,
    });
    const message = pairingFailures.text("CHANNEL_PAIRING_CHECK_FAILED");
    await updatePairing(row, {
      ...pairing,
      status: "error",
      lastCheckedAt: new Date().toISOString(),
      error: message,
      message,
    });
    return { error: message };
  }
}
