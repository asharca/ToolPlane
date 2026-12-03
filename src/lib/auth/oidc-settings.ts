import "server-only";
import type { Prisma } from "@prisma/client";
import { getTransportSettings } from "@/lib/admin/transport-settings";
import { requireAdmin } from "@/lib/auth/admin";
import { db } from "@/lib/db";
import { originFromHeaders, originFromRequest } from "@/lib/http/origin";
import { writeAudit } from "@/lib/observability/audit";
import { runtimeEnv } from "@/lib/runtime-env";
import {
  decryptSecretText,
  encryptSecretText,
  type SecretEnvelope,
} from "@/lib/security/secrets";

export const AUTH_OIDC_SETTING_KEY = "auth.oidc";
export const DEFAULT_OIDC_DISPLAY_NAME = "SSO";
export const DEFAULT_OIDC_SCOPES = "openid profile email";

const MAX_DISPLAY_NAME_LENGTH = 64;
const MAX_CLIENT_ID_LENGTH = 512;
const MAX_CLIENT_SECRET_LENGTH = 16_384;
const MAX_ISSUER_LENGTH = 2048;
const MAX_SCOPES = 32;
const SCOPE_TOKEN_RE = /^[\x21\x23-\x5b\x5d-\x7e]+$/;

export type OidcSettingsSource = "database" | "environment" | "default";

export type OidcSettings = {
  enabled: boolean;
  displayName: string;
  issuer: string;
  clientId: string;
  clientSecret: string | null;
  hasClientSecret: boolean;
  scopes: string;
  allowPasswordLogin: boolean;
  source: OidcSettingsSource;
};

export type PublicOidcAuthState = {
  enabled: boolean;
  displayName: string;
  allowPasswordLogin: boolean;
};

export type OidcAdminOverview = Omit<OidcSettings, "clientSecret"> & {
  configured: boolean;
  redirectUri: string;
  webOrigin: string;
};

export type OidcSettingsInput = {
  enabled: boolean;
  displayName: string;
  issuer: string;
  clientId: string;
  clientSecret?: string;
  clearClientSecret?: boolean;
  scopes: string;
  allowPasswordLogin: boolean;
};

type StoredOidcSettings = {
  v: 1;
  enabled: boolean;
  displayName: string;
  issuer: string;
  clientId: string;
  encryptedClientSecret: SecretEnvelope | null;
  scopes: string;
  allowPasswordLogin: boolean;
};

function parseBooleanEnv(
  value: string | undefined,
  fallback: boolean,
): boolean {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  return fallback;
}

export function normalizeOidcIssuer(raw: string, allowHttp = false): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_ISSUER_LENGTH ||
    /[\s\\]/u.test(trimmed) ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  ) {
    throw new Error("OIDC_INVALID_ISSUER");
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("OIDC_INVALID_ISSUER");
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === "https:" || (allowHttp && url.protocol === "http:"))
  ) {
    throw new Error("OIDC_INVALID_ISSUER");
  }
  const cleanPath = url.pathname.replace(/\/+$/, "");
  return cleanPath ? `${url.origin}${cleanPath}` : url.origin;
}

export function normalizeOidcScopes(raw: string): string {
  const parts = raw.trim().split(/\s+/).filter(Boolean);
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const part of parts) {
    if (!SCOPE_TOKEN_RE.test(part)) {
      throw new Error("OIDC_INVALID_SCOPES");
    }
    if (!seen.has(part)) {
      seen.add(part);
      ordered.push(part);
    }
  }
  if (!seen.has("openid")) {
    ordered.unshift("openid");
  }
  if (ordered.length > MAX_SCOPES) {
    throw new Error("OIDC_INVALID_SCOPES");
  }
  return ordered.join(" ");
}

export function normalizeOidcDisplayName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_OIDC_DISPLAY_NAME;
  if (trimmed.length > MAX_DISPLAY_NAME_LENGTH) {
    throw new Error("OIDC_INVALID_DISPLAY_NAME");
  }
  return trimmed;
}

export function isOidcConfigured(
  settings: Pick<OidcSettings, "enabled" | "issuer" | "clientId">,
): boolean {
  return (
    settings.enabled &&
    settings.issuer.length > 0 &&
    settings.clientId.length > 0 &&
    settings.clientId.length <= MAX_CLIENT_ID_LENGTH
  );
}

/** Anti-lockout invariant: password login stays enabled unless OIDC is active and configured. */
export function effectiveAllowPasswordLogin(
  settings: Pick<
    OidcSettings,
    "enabled" | "issuer" | "clientId" | "allowPasswordLogin"
  >,
): boolean {
  return isOidcConfigured(settings) ? settings.allowPasswordLogin : true;
}

function defaultOidcSettings(source: OidcSettingsSource): OidcSettings {
  return {
    enabled: false,
    displayName: DEFAULT_OIDC_DISPLAY_NAME,
    issuer: "",
    clientId: "",
    clientSecret: null,
    hasClientSecret: false,
    scopes: DEFAULT_OIDC_SCOPES,
    allowPasswordLogin: true,
    source,
  };
}

export function environmentOidcSettings(allowHttp = false): OidcSettings {
  const rawEnabled = runtimeEnv("TOOLPLANE_OIDC_ENABLED");
  const rawDisplayName = runtimeEnv("TOOLPLANE_OIDC_DISPLAY_NAME");
  const rawIssuer = runtimeEnv("TOOLPLANE_OIDC_ISSUER");
  const rawClientId = runtimeEnv("TOOLPLANE_OIDC_CLIENT_ID");
  const rawClientSecret = runtimeEnv("TOOLPLANE_OIDC_CLIENT_SECRET");
  const rawScopes = runtimeEnv("TOOLPLANE_OIDC_SCOPES");
  const rawAllowPassword = runtimeEnv("TOOLPLANE_OIDC_ALLOW_PASSWORD_LOGIN");

  const hasAnyEnv = Boolean(
    rawEnabled?.trim() ||
      rawDisplayName?.trim() ||
      rawIssuer?.trim() ||
      rawClientId?.trim() ||
      rawClientSecret?.trim() ||
      rawScopes?.trim() ||
      rawAllowPassword?.trim(),
  );
  if (!hasAnyEnv) {
    return defaultOidcSettings("default");
  }

  let issuer = "";
  let issuerInvalid = false;
  if (rawIssuer?.trim()) {
    try {
      issuer = normalizeOidcIssuer(rawIssuer, allowHttp);
    } catch {
      issuerInvalid = true;
    }
  }

  let displayName = DEFAULT_OIDC_DISPLAY_NAME;
  if (rawDisplayName?.trim()) {
    try {
      displayName = normalizeOidcDisplayName(rawDisplayName);
    } catch {
      displayName = DEFAULT_OIDC_DISPLAY_NAME;
    }
  }

  let scopes = DEFAULT_OIDC_SCOPES;
  if (rawScopes?.trim()) {
    try {
      scopes = normalizeOidcScopes(rawScopes);
    } catch {
      scopes = DEFAULT_OIDC_SCOPES;
    }
  }

  const clientId = (rawClientId ?? "").trim();
  const clientSecret = rawClientSecret?.trim() || null;
  const enabled =
    !issuerInvalid &&
    parseBooleanEnv(rawEnabled, false) &&
    issuer.length > 0 &&
    clientId.length > 0 &&
    clientId.length <= MAX_CLIENT_ID_LENGTH;
  const rawAllowPasswordBool = parseBooleanEnv(rawAllowPassword, true);

  const settings: OidcSettings = {
    enabled,
    displayName,
    issuer,
    clientId: clientId.slice(0, MAX_CLIENT_ID_LENGTH),
    clientSecret,
    hasClientSecret: Boolean(clientSecret),
    scopes,
    allowPasswordLogin: true,
    source: "environment",
  };
  settings.allowPasswordLogin = effectiveAllowPasswordLogin({
    ...settings,
    allowPasswordLogin: rawAllowPasswordBool,
  });
  return settings;
}

function parseStoredOidcSettings(
  rawValue: string,
  allowHttp: boolean,
): StoredOidcSettings | null {
  try {
    const parsed: unknown = JSON.parse(rawValue);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    if (
      record.v !== 1 ||
      typeof record.enabled !== "boolean" ||
      typeof record.displayName !== "string" ||
      typeof record.issuer !== "string" ||
      typeof record.clientId !== "string" ||
      typeof record.scopes !== "string" ||
      typeof record.allowPasswordLogin !== "boolean"
    ) {
      return null;
    }
    const displayName = normalizeOidcDisplayName(record.displayName);
    const scopes = normalizeOidcScopes(record.scopes);
    const clientId = record.clientId.trim();
    if (clientId.length > MAX_CLIENT_ID_LENGTH) return null;
    const issuer = record.issuer.trim()
      ? normalizeOidcIssuer(record.issuer, allowHttp)
      : "";
    const encryptedClientSecret =
      record.encryptedClientSecret === null ||
      record.encryptedClientSecret === undefined
        ? null
        : (record.encryptedClientSecret as SecretEnvelope);
    if (encryptedClientSecret !== null) {
      decryptSecretText(encryptedClientSecret);
    }
    return {
      v: 1,
      enabled: record.enabled,
      displayName,
      issuer,
      clientId,
      encryptedClientSecret,
      scopes,
      allowPasswordLogin: record.allowPasswordLogin,
    };
  } catch {
    return null;
  }
}

function redactStoredForAudit(
  stored: StoredOidcSettings | null,
): Record<string, unknown> | null {
  if (!stored) return null;
  return {
    enabled: stored.enabled,
    displayName: stored.displayName,
    issuer: stored.issuer,
    clientId: stored.clientId,
    confidentialClient: stored.encryptedClientSecret !== null,
    scopes: stored.scopes,
    localSignInEnabled: stored.allowPasswordLogin,
  };
}

async function resolveAllowHttpSafely(): Promise<boolean> {
  try {
    return (await getTransportSettings()).allowHttp;
  } catch {
    return false;
  }
}

export async function resolveOidcSettings(
  client: Pick<Prisma.TransactionClient, "systemSetting"> = db,
): Promise<OidcSettings> {
  const allowHttp = await resolveAllowHttpSafely();
  let row: { value: string } | null = null;
  try {
    row = await client.systemSetting.findUnique({
      where: { key: AUTH_OIDC_SETTING_KEY },
      select: { value: true },
    });
  } catch {
    return defaultOidcSettings("default");
  }
  if (!row) {
    return environmentOidcSettings(allowHttp);
  }
  const stored = parseStoredOidcSettings(row.value, allowHttp);
  if (!stored) {
    return defaultOidcSettings("database");
  }
  const clientSecret = stored.encryptedClientSecret
    ? decryptSecretText(stored.encryptedClientSecret)
    : null;
  const settings: OidcSettings = {
    enabled: stored.enabled,
    displayName: stored.displayName,
    issuer: stored.issuer,
    clientId: stored.clientId,
    clientSecret,
    hasClientSecret: Boolean(clientSecret),
    scopes: stored.scopes,
    allowPasswordLogin: stored.allowPasswordLogin,
    source: "database",
  };
  settings.allowPasswordLogin = effectiveAllowPasswordLogin(settings);
  return settings;
}

export async function getPublicOidcAuthState(): Promise<PublicOidcAuthState> {
  const settings = await resolveOidcSettings();
  return {
    enabled: isOidcConfigured(settings),
    displayName: settings.displayName,
    allowPasswordLogin: effectiveAllowPasswordLogin(settings),
  };
}

export async function isPasswordLoginAllowed(): Promise<boolean> {
  return (await getPublicOidcAuthState()).allowPasswordLogin;
}

function normalizedPublicUrl(): string | null {
  const raw = runtimeEnv("TOOLPLANE_PUBLIC_URL")?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function oidcBaseOriginFromHeaders(
  headerReader: Pick<Headers, "get"> = new Headers(),
): string {
  return normalizedPublicUrl() ?? originFromHeaders(headerReader);
}

export function oidcBaseOriginFromRequest(req: Request): string {
  return normalizedPublicUrl() ?? originFromRequest(req);
}

export function oidcCallbackUrl(origin: string): string {
  return `${origin}/api/v1/auth/oidc/callback`;
}

export async function getOidcAdminOverview(
  headerReader?: Pick<Headers, "get">,
): Promise<OidcAdminOverview> {
  await requireAdmin();
  const settings = await resolveOidcSettings();
  const webOrigin = oidcBaseOriginFromHeaders(headerReader);
  return {
    enabled: settings.enabled,
    configured: isOidcConfigured(settings),
    displayName: settings.displayName,
    issuer: settings.issuer,
    clientId: settings.clientId,
    hasClientSecret: settings.hasClientSecret,
    scopes: settings.scopes,
    allowPasswordLogin: effectiveAllowPasswordLogin(settings),
    source: settings.source,
    redirectUri: oidcCallbackUrl(webOrigin),
    webOrigin,
  };
}

export async function saveOidcSettings(
  input: OidcSettingsInput,
  actorId: string,
): Promise<OidcSettings> {
  const allowHttp = await resolveAllowHttpSafely();
  const displayName = normalizeOidcDisplayName(input.displayName);
  const scopes = normalizeOidcScopes(input.scopes);
  const clientId = input.clientId.trim();
  if (clientId.length > MAX_CLIENT_ID_LENGTH) {
    throw new Error("OIDC_INVALID_CLIENT_ID");
  }
  const issuer =
    input.enabled || input.issuer.trim().length > 0
      ? normalizeOidcIssuer(input.issuer, allowHttp)
      : "";

  if (input.enabled && (!issuer || !clientId)) {
    throw new Error("OIDC_CONFIG_INCOMPLETE");
  }
  if (!input.allowPasswordLogin && !(input.enabled && issuer && clientId)) {
    throw new Error("OIDC_LOCKOUT_PREVENTED");
  }
  if (
    input.clientSecret !== undefined &&
    input.clientSecret.length > MAX_CLIENT_SECRET_LENGTH
  ) {
    throw new Error("OIDC_INVALID_CLIENT_SECRET");
  }

  const trimmedSecret = input.clientSecret?.trim() ?? "";

  const saved = await db.$transaction(async (tx) => {
    const beforeRow = await tx.systemSetting.findUnique({
      where: { key: AUTH_OIDC_SETTING_KEY },
      select: { value: true },
    });
    const beforeStored = beforeRow
      ? parseStoredOidcSettings(beforeRow.value, allowHttp)
      : null;

    let encryptedClientSecret: SecretEnvelope | null = null;
    if (input.clearClientSecret) {
      encryptedClientSecret = null;
    } else if (trimmedSecret.length > 0) {
      encryptedClientSecret = encryptSecretText(trimmedSecret);
    } else if (beforeRow) {
      if (
        beforeStored?.encryptedClientSecret &&
        beforeStored.issuer === issuer
      ) {
        encryptedClientSecret = beforeStored.encryptedClientSecret;
      }
    } else {
      const env = environmentOidcSettings(allowHttp);
      if (
        env.clientSecret &&
        env.issuer === issuer &&
        env.clientId === clientId
      ) {
        encryptedClientSecret = encryptSecretText(env.clientSecret);
      }
    }

    const nextStored: StoredOidcSettings = {
      v: 1,
      enabled: input.enabled,
      displayName,
      issuer,
      clientId,
      encryptedClientSecret,
      scopes,
      allowPasswordLogin: input.allowPasswordLogin,
    };

    const serialized = JSON.stringify(nextStored);
    await tx.systemSetting.upsert({
      where: { key: AUTH_OIDC_SETTING_KEY },
      create: { key: AUTH_OIDC_SETTING_KEY, value: serialized },
      update: { value: serialized },
    });

    await writeAudit(tx, {
      actorId,
      action: "setting.changed",
      targetType: "systemSetting",
      targetId: AUTH_OIDC_SETTING_KEY,
      changes: {
        before: redactStoredForAudit(beforeStored),
        after: redactStoredForAudit(nextStored),
      },
    });

    return nextStored;
  });

  const clientSecret = saved.encryptedClientSecret
    ? decryptSecretText(saved.encryptedClientSecret)
    : null;

  return {
    enabled: saved.enabled,
    displayName: saved.displayName,
    issuer: saved.issuer,
    clientId: saved.clientId,
    clientSecret,
    hasClientSecret: Boolean(clientSecret),
    scopes: saved.scopes,
    allowPasswordLogin: saved.allowPasswordLogin,
    source: "database",
  };
}

export async function resetOidcSettings(actorId: string): Promise<void> {
  const allowHttp = await resolveAllowHttpSafely();
  await db.$transaction(async (tx) => {
    const beforeRow = await tx.systemSetting.findUnique({
      where: { key: AUTH_OIDC_SETTING_KEY },
      select: { value: true },
    });
    const beforeStored = beforeRow
      ? parseStoredOidcSettings(beforeRow.value, allowHttp)
      : null;

    await tx.systemSetting.deleteMany({
      where: { key: AUTH_OIDC_SETTING_KEY },
    });

    await writeAudit(tx, {
      actorId,
      action: "setting.reset",
      targetType: "systemSetting",
      targetId: AUTH_OIDC_SETTING_KEY,
      changes: {
        before: redactStoredForAudit(beforeStored),
        after: null,
      },
    });
  });
}
