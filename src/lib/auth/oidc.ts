import "server-only";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import { cookies } from "next/headers";
import { getTransportSettings } from "@/lib/admin/transport-settings";
import { reconcileAdminRole } from "@/lib/auth/admin";
import { oidcHttpRequest } from "@/lib/auth/oidc-http";
import {
  isOidcConfigured,
  normalizeOidcIssuer,
  oidcBaseOriginFromRequest,
  oidcCallbackUrl,
  resolveOidcSettings,
} from "@/lib/auth/oidc-settings";
import { safeRelativePath } from "@/lib/auth/safe-redirect";
import { createSession } from "@/lib/auth/session";
import { secureSessionCookie } from "@/lib/auth/session-cookie";
import { db } from "@/lib/db";
import { logSystemEvent } from "@/lib/observability/system";
import { decryptSecretText, encryptSecretText } from "@/lib/security/secrets";

export const OIDC_ERROR_CODES = [
  "unavailable",
  "cancelled",
  "failed",
  "suspended",
  "email_unverified",
  "missing_email",
] as const;

export type OidcErrorCode = (typeof OIDC_ERROR_CODES)[number];

export function parseOidcError(value: unknown): OidcErrorCode | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return null;
  return (OIDC_ERROR_CODES as readonly string[]).includes(raw)
    ? (raw as OidcErrorCode)
    : null;
}

const OIDC_TX_COOKIE = "tp_oidc_tx";
const OIDC_TX_COOKIE_PATH = "/api/v1/auth/oidc";
const OIDC_TX_TTL_MS = 10 * 60 * 1000;
const OIDC_CACHE_TTL_MS = 5 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_MAX_LENGTH = 320;
const NAME_MAX_LENGTH = 160;
const ALLOWED_ID_TOKEN_ALGS = [
  "RS256",
  "RS384",
  "RS512",
  "ES256",
  "ES384",
  "ES512",
  "PS256",
  "PS384",
  "PS512",
  "EdDSA",
];

type OidcDiscoveryDocument = {
  issuer: string;
  responseIssuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  userinfoEndpoint: string | null;
  responseIss: boolean;
  tokenAuthMethod: "client_secret_basic" | "client_secret_post";
};

type CachedEntry<T> = {
  value: T;
  expiresAt: number;
};

const discoveryCache = new Map<string, CachedEntry<OidcDiscoveryDocument>>();
const jwksCache = new Map<string, CachedEntry<JSONWebKeySet>>();

export function clearOidcCachesForTests(): void {
  discoveryCache.clear();
  jwksCache.clear();
}

class OidcFlowError extends Error {
  constructor(
    readonly code: OidcErrorCode,
    message?: string,
  ) {
    super(message ?? code);
  }
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sha256Base64Url(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function checkedHttpsOrHttpUrl(raw: unknown, allowHttp: boolean): string {
  if (typeof raw !== "string" || raw.length > 4096 || /[\s\\]/u.test(raw)) {
    throw new OidcFlowError("failed", "OIDC_INVALID_ENDPOINT_URL");
  }
  const url = new URL(raw);
  if (
    url.username ||
    url.password ||
    url.hash ||
    !(url.protocol === "https:" || (allowHttp && url.protocol === "http:"))
  ) {
    throw new OidcFlowError("failed", "OIDC_INVALID_ENDPOINT_URL");
  }
  return url.href;
}

function formEncodeComponent(value: string): string {
  return new URLSearchParams({ v: value }).toString().slice(2);
}

function redirectNoStore(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      location,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function loginErrorRedirect(
  origin: string,
  code: OidcErrorCode,
  nextPath?: string | null,
): Response {
  const url = new URL("/app/login", origin);
  url.searchParams.set("oidc_error", code);
  if (nextPath) url.searchParams.set("next", nextPath);
  return redirectNoStore(url.toString());
}

async function resolveAllowHttp(): Promise<boolean> {
  try {
    return (await getTransportSettings()).allowHttp;
  } catch {
    return false;
  }
}

export async function discoverOidcProvider(
  issuer: string,
  options: { allowHttp?: boolean; bypassCache?: boolean } = {},
): Promise<OidcDiscoveryDocument> {
  const allowHttp = options.allowHttp ?? (await resolveAllowHttp());
  const normalizedIssuer = normalizeOidcIssuer(issuer, allowHttp);
  const now = Date.now();
  if (!options.bypassCache) {
    const cached = discoveryCache.get(normalizedIssuer);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
  }

  const issuerUrl = new URL(normalizedIssuer);
  const issuerHost = issuerUrl.hostname.replace(/^\[|\]$/g, "");
  const discoveryUrl = `${normalizedIssuer}/.well-known/openid-configuration`;
  const { status, data } = await oidcHttpRequest(discoveryUrl, {
    issuerHost,
    allowHttp,
  });
  if (status < 200 || status >= 300) {
    throw new OidcFlowError("unavailable", `OIDC_DISCOVERY_HTTP_${status}`);
  }
  if (typeof data.issuer !== "string") {
    throw new OidcFlowError("failed", "OIDC_DISCOVERY_MISSING_ISSUER");
  }
  if (normalizeOidcIssuer(data.issuer, allowHttp) !== normalizedIssuer) {
    throw new OidcFlowError("failed", "OIDC_DISCOVERY_ISSUER_MISMATCH");
  }
  if (
    data.code_challenge_methods_supported !== undefined &&
    !(
      Array.isArray(data.code_challenge_methods_supported) &&
      data.code_challenge_methods_supported.includes("S256")
    )
  ) {
    throw new OidcFlowError("failed", "OIDC_PKCE_S256_UNSUPPORTED");
  }

  const methods = data.token_endpoint_auth_methods_supported;
  let tokenAuthMethod: "client_secret_basic" | "client_secret_post" =
    "client_secret_basic";
  if (Array.isArray(methods)) {
    if (methods.includes("client_secret_basic")) {
      tokenAuthMethod = "client_secret_basic";
    } else if (methods.includes("client_secret_post")) {
      tokenAuthMethod = "client_secret_post";
    }
  }

  const doc: OidcDiscoveryDocument = {
    issuer: normalizedIssuer,
    responseIssuer: data.issuer,
    authorizationEndpoint: checkedHttpsOrHttpUrl(
      data.authorization_endpoint,
      allowHttp,
    ),
    tokenEndpoint: checkedHttpsOrHttpUrl(data.token_endpoint, allowHttp),
    jwksUri: checkedHttpsOrHttpUrl(data.jwks_uri, allowHttp),
    userinfoEndpoint: data.userinfo_endpoint
      ? checkedHttpsOrHttpUrl(data.userinfo_endpoint, allowHttp)
      : null,
    responseIss: data.authorization_response_iss_parameter_supported === true,
    tokenAuthMethod,
  };

  discoveryCache.set(normalizedIssuer, {
    value: doc,
    expiresAt: now + OIDC_CACHE_TTL_MS,
  });
  return doc;
}

export async function fetchOidcJwks(
  jwksUri: string,
  issuerHost: string,
  options: { allowHttp?: boolean; bypassCache?: boolean } = {},
): Promise<JSONWebKeySet> {
  const allowHttp = options.allowHttp ?? (await resolveAllowHttp());
  const now = Date.now();
  if (!options.bypassCache) {
    const cached = jwksCache.get(jwksUri);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
  }

  const { status, data } = await oidcHttpRequest(jwksUri, {
    issuerHost,
    allowHttp,
  });
  if (status < 200 || status >= 300) {
    throw new OidcFlowError("unavailable", `OIDC_JWKS_HTTP_${status}`);
  }
  if (
    !Array.isArray(data.keys) ||
    data.keys.length === 0 ||
    !data.keys.every(
      (key) => key !== null && typeof key === "object" && !Array.isArray(key),
    )
  ) {
    throw new OidcFlowError("failed", "OIDC_JWKS_INVALID");
  }

  const jwks: JSONWebKeySet = {
    keys: data.keys as JSONWebKeySet["keys"],
  };
  jwksCache.set(jwksUri, {
    value: jwks,
    expiresAt: now + OIDC_CACHE_TTL_MS,
  });
  return jwks;
}

export async function verifyOidcProviderConnection(
  issuer: string,
  allowHttp?: boolean,
): Promise<{ issuer: string; keyCount: number }> {
  const resolvedAllowHttp = allowHttp ?? (await resolveAllowHttp());
  const doc = await discoverOidcProvider(issuer, {
    allowHttp: resolvedAllowHttp,
    bypassCache: true,
  });
  const issuerHost = new URL(doc.issuer).hostname.replace(/^\[|\]$/g, "");
  const jwks = await fetchOidcJwks(doc.jwksUri, issuerHost, {
    allowHttp: resolvedAllowHttp,
    bypassCache: true,
  });
  return { issuer: doc.issuer, keyCount: jwks.keys.length };
}

export async function beginOidcLogin(req: Request): Promise<Response> {
  const origin = oidcBaseOriginFromRequest(req);
  const nextPath = safeRelativePath(new URL(req.url).searchParams.get("next"));
  const settings = await resolveOidcSettings();
  if (!isOidcConfigured(settings)) {
    return loginErrorRedirect(origin, "unavailable", nextPath);
  }

  try {
    const allowHttp = await resolveAllowHttp();
    const doc = await discoverOidcProvider(settings.issuer, { allowHttp });
    const state = randomBytes(32).toString("base64url");
    const nonce = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const browserToken = randomBytes(32).toString("base64url");
    const challenge = sha256Base64Url(verifier);
    const redirectUri = oidcCallbackUrl(origin);
    const expiresAt = new Date(Date.now() + OIDC_TX_TTL_MS);

    await db.$transaction(async (tx) => {
      await tx.oidcAuthPending.deleteMany({
        where: { expiresAt: { lte: new Date() } },
      });
      await tx.oidcAuthPending.create({
        data: {
          stateHash: sha256Hex(state),
          browserTokenHash: sha256Hex(browserToken),
          issuer: settings.issuer,
          clientId: settings.clientId,
          redirectUri,
          encryptedProof: encryptSecretText(
            JSON.stringify({
              verifier,
              nonce,
              responseIss: doc.responseIss ? doc.responseIssuer : null,
            }),
          ),
          nextPath,
          expiresAt,
        },
      });
    });

    const cookieStore = await cookies();
    cookieStore.set(OIDC_TX_COOKIE, browserToken, {
      httpOnly: true,
      secure: secureSessionCookie(origin),
      sameSite: "lax",
      path: OIDC_TX_COOKIE_PATH,
      maxAge: Math.floor(OIDC_TX_TTL_MS / 1000),
    });

    const authUrl = new URL(doc.authorizationEndpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", settings.clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("scope", settings.scopes);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("nonce", nonce);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("code_challenge", challenge);

    return redirectNoStore(authUrl.toString());
  } catch (error) {
    logSystemEvent("auth.oidc.start_failed", { error });
    return loginErrorRedirect(origin, "unavailable", nextPath);
  }
}

type DecryptedOidcProof = {
  verifier: string;
  nonce: string;
  responseIss: string | null;
};

function parseDecryptedProof(raw: unknown): DecryptedOidcProof {
  const parsed: unknown = JSON.parse(decryptSecretText(raw));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new OidcFlowError("failed", "OIDC_INVALID_PROOF");
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.verifier !== "string" ||
    !record.verifier ||
    typeof record.nonce !== "string" ||
    !record.nonce ||
    (record.responseIss !== null && typeof record.responseIss !== "string")
  ) {
    throw new OidcFlowError("failed", "OIDC_INVALID_PROOF");
  }
  return {
    verifier: record.verifier,
    nonce: record.nonce,
    responseIss: record.responseIss,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "P2002"
  );
}

type AuthenticatedOidcUser = {
  id: string;
  email: string;
  name: string | null;
  role: string;
  status: string;
  locale: string;
  sessionVersion: number;
};

async function resolveOrProvisionOidcUser(input: {
  issuer: string;
  subject: string;
  email: string;
  emailVerified: boolean;
  displayName: string | null;
}): Promise<AuthenticatedOidcUser> {
  const resolveInTx = async () =>
    db.$transaction(async (tx) => {
      const existingIdentity = await tx.userOidcIdentity.findUnique({
        where: {
          issuer_subject: {
            issuer: input.issuer,
            subject: input.subject,
          },
        },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              name: true,
              role: true,
              status: true,
              locale: true,
              sessionVersion: true,
            },
          },
        },
      });
      if (existingIdentity) {
        if (existingIdentity.user.status === "suspended") {
          throw new OidcFlowError("suspended");
        }
        if (existingIdentity.email !== input.email) {
          await tx.userOidcIdentity.update({
            where: { id: existingIdentity.id },
            data: { email: input.email },
          });
        }
        if (existingIdentity.user.name === null && input.displayName !== null) {
          await tx.user.update({
            where: { id: existingIdentity.user.id },
            data: { name: input.displayName },
          });
          return { ...existingIdentity.user, name: input.displayName };
        }
        return existingIdentity.user;
      }

      const existingUser = await tx.user.findUnique({
        where: { email: input.email },
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          status: true,
          locale: true,
          sessionVersion: true,
        },
      });
      if (existingUser) {
        if (!input.emailVerified) {
          throw new OidcFlowError("email_unverified");
        }
        if (existingUser.status === "suspended") {
          throw new OidcFlowError("suspended");
        }
        await tx.userOidcIdentity.create({
          data: {
            userId: existingUser.id,
            issuer: input.issuer,
            subject: input.subject,
            email: input.email,
          },
        });
        if (existingUser.name === null && input.displayName !== null) {
          await tx.user.update({
            where: { id: existingUser.id },
            data: { name: input.displayName },
          });
          return { ...existingUser, name: input.displayName };
        }
        return existingUser;
      }

      return tx.user.create({
        data: {
          email: input.email,
          name: input.displayName,
          passwordHash: null,
          oidcIdentities: {
            create: {
              issuer: input.issuer,
              subject: input.subject,
              email: input.email,
            },
          },
        },
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          status: true,
          locale: true,
          sessionVersion: true,
        },
      });
    });

  try {
    return await resolveInTx();
  } catch (error) {
    if (isUniqueViolation(error)) {
      return resolveInTx();
    }
    throw error;
  }
}

export async function completeOidcLogin(req: Request): Promise<Response> {
  const origin = oidcBaseOriginFromRequest(req);
  const params = new URL(req.url).searchParams;
  const cookieStore = await cookies();
  const browserToken = cookieStore.get(OIDC_TX_COOKIE)?.value ?? "";
  cookieStore.set(OIDC_TX_COOKIE, "", {
    httpOnly: true,
    secure: secureSessionCookie(origin),
    sameSite: "lax",
    path: OIDC_TX_COOKIE_PATH,
    maxAge: 0,
  });

  const state = params.get("state") ?? "";
  const errorParam = params.get("error");
  if (errorParam) {
    let nextPath: string | null = null;
    if (state && browserToken) {
      const stateKey = sha256Hex(state);
      const tokenKey = sha256Hex(browserToken);
      const deleted = await db.$transaction(async (tx) => {
        const row = await tx.oidcAuthPending.findUnique({
          where: { stateHash: stateKey },
          select: { browserTokenHash: true, nextPath: true },
        });
        if (!row || !constantTimeHexEqual(row.browserTokenHash, tokenKey)) {
          return null;
        }
        await tx.oidcAuthPending.deleteMany({
          where: { stateHash: stateKey },
        });
        return row;
      });
      nextPath = safeRelativePath(deleted?.nextPath);
    }
    return loginErrorRedirect(
      origin,
      errorParam === "access_denied" ? "cancelled" : "failed",
      nextPath,
    );
  }

  const code = params.get("code") ?? "";
  if (!code || !state || !browserToken) {
    return loginErrorRedirect(origin, "failed");
  }

  const secretsToRedact: string[] = [code, browserToken];
  let savedNextPath: string | null = null;

  try {
    const stateKey = sha256Hex(state);
    const tokenKey = sha256Hex(browserToken);
    const pending = await db.$transaction(async (tx) => {
      const row = await tx.oidcAuthPending.findUnique({
        where: { stateHash: stateKey },
      });
      if (!row || !constantTimeHexEqual(row.browserTokenHash, tokenKey)) {
        return null;
      }
      const deleted = await tx.oidcAuthPending.deleteMany({
        where: { stateHash: stateKey },
      });
      if (deleted.count !== 1 || row.expiresAt <= new Date()) {
        return null;
      }
      return row;
    });
    if (!pending) {
      throw new OidcFlowError("failed", "OIDC_INVALID_OR_EXPIRED_STATE");
    }

    savedNextPath = safeRelativePath(pending.nextPath);
    const proof = parseDecryptedProof(pending.encryptedProof);
    secretsToRedact.push(proof.verifier);

    const settings = await resolveOidcSettings();
    if (settings.clientSecret) {
      secretsToRedact.push(settings.clientSecret);
    }
    if (
      !isOidcConfigured(settings) ||
      settings.issuer !== pending.issuer ||
      settings.clientId !== pending.clientId
    ) {
      throw new OidcFlowError("unavailable", "OIDC_CONFIG_CHANGED");
    }

    const allowHttp = await resolveAllowHttp();
    const doc = await discoverOidcProvider(settings.issuer, { allowHttp });
    const issParam = params.get("iss");
    if (proof.responseIss !== null) {
      if (issParam !== proof.responseIss) {
        throw new OidcFlowError("failed", "OIDC_ISSUER_PARAM_MISMATCH");
      }
    } else if (
      issParam !== null &&
      issParam !== doc.responseIssuer &&
      issParam !== settings.issuer
    ) {
      throw new OidcFlowError("failed", "OIDC_ISSUER_PARAM_MISMATCH");
    }

    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: pending.redirectUri,
      code_verifier: proof.verifier,
    });
    const tokenHeaders: Record<string, string> = {
      "content-type": "application/x-www-form-urlencoded",
    };
    if (settings.clientSecret) {
      if (doc.tokenAuthMethod === "client_secret_basic") {
        const credentials = `${formEncodeComponent(settings.clientId)}:${formEncodeComponent(settings.clientSecret)}`;
        tokenHeaders.authorization = `Basic ${Buffer.from(credentials, "utf8").toString("base64")}`;
      } else {
        tokenBody.set("client_id", settings.clientId);
        tokenBody.set("client_secret", settings.clientSecret);
      }
    } else {
      tokenBody.set("client_id", settings.clientId);
    }

    const issuerHost = new URL(settings.issuer).hostname.replace(
      /^\[|\]$/g,
      "",
    );
    const tokenResponse = await oidcHttpRequest(doc.tokenEndpoint, {
      issuerHost,
      allowHttp,
      method: "POST",
      headers: tokenHeaders,
      body: tokenBody.toString(),
    });
    if (tokenResponse.status < 200 || tokenResponse.status >= 300) {
      throw new OidcFlowError(
        "failed",
        `OIDC_TOKEN_EXCHANGE_HTTP_${tokenResponse.status}`,
      );
    }

    const idToken = tokenResponse.data.id_token;
    if (typeof idToken !== "string" || idToken.length === 0) {
      throw new OidcFlowError("failed", "OIDC_MISSING_ID_TOKEN");
    }
    const accessToken =
      typeof tokenResponse.data.access_token === "string"
        ? tokenResponse.data.access_token
        : null;
    if (accessToken) {
      secretsToRedact.push(accessToken);
    }

    const verifyIdToken = async (bypassCache: boolean) => {
      const jwks = await fetchOidcJwks(doc.jwksUri, issuerHost, {
        allowHttp,
        bypassCache,
      });
      const keySet = createLocalJWKSet(jwks);
      return jwtVerify(idToken, keySet, {
        issuer: doc.responseIssuer,
        audience: settings.clientId,
        algorithms: ALLOWED_ID_TOKEN_ALGS,
        clockTolerance: 60,
      });
    };

    let verified: Awaited<ReturnType<typeof verifyIdToken>>;
    try {
      verified = await verifyIdToken(false);
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ERR_JWKS_NO_MATCHING_KEY"
      ) {
        verified = await verifyIdToken(true);
      } else {
        throw error;
      }
    }

    const payload = verified.payload as Record<string, unknown>;
    if (
      Array.isArray(payload.aud) &&
      payload.aud.length > 1 &&
      payload.azp !== settings.clientId
    ) {
      throw new OidcFlowError("failed", "OIDC_AZP_MISMATCH");
    }
    if (payload.nonce !== proof.nonce) {
      throw new OidcFlowError("failed", "OIDC_NONCE_MISMATCH");
    }
    const subject =
      typeof payload.sub === "string" && payload.sub.length <= 255
        ? payload.sub
        : "";
    if (!subject) {
      throw new OidcFlowError("failed", "OIDC_MISSING_SUB");
    }

    let rawEmail = payload.email;
    let rawEmailVerified = payload.email_verified;
    let rawName =
      typeof payload.name === "string"
        ? payload.name
        : typeof payload.preferred_username === "string"
          ? payload.preferred_username
          : undefined;

    if (
      (typeof rawEmail !== "string" || rawName === undefined) &&
      doc.userinfoEndpoint &&
      accessToken
    ) {
      const userinfoResponse = await oidcHttpRequest(doc.userinfoEndpoint, {
        issuerHost,
        allowHttp,
        method: "GET",
        headers: {
          authorization: `Bearer ${accessToken}`,
        },
      });
      if (userinfoResponse.status >= 200 && userinfoResponse.status < 300) {
        const userinfo = userinfoResponse.data;
        if (userinfo.sub !== subject) {
          throw new OidcFlowError("failed", "OIDC_USERINFO_SUB_MISMATCH");
        }
        if (
          typeof rawEmail !== "string" &&
          typeof userinfo.email === "string"
        ) {
          rawEmail = userinfo.email;
          rawEmailVerified = userinfo.email_verified;
        }
        if (rawName === undefined) {
          if (typeof userinfo.name === "string") rawName = userinfo.name;
          else if (typeof userinfo.preferred_username === "string") {
            rawName = userinfo.preferred_username;
          }
        }
      }
    }

    const email =
      typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";
    if (!email || email.length > EMAIL_MAX_LENGTH || !EMAIL_RE.test(email)) {
      throw new OidcFlowError("missing_email");
    }
    const emailVerified = rawEmailVerified === true;
    const displayName =
      typeof rawName === "string"
        ? rawName.trim().slice(0, NAME_MAX_LENGTH) || null
        : null;

    const user = await resolveOrProvisionOidcUser({
      issuer: settings.issuer,
      subject,
      email,
      emailVerified,
      displayName,
    });

    await createSession(user.id, user.sessionVersion);
    await reconcileAdminRole(user);

    if (user.locale && user.locale !== "en") {
      cookieStore.set("NEXT_LOCALE", user.locale, {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        maxAge: 60 * 60 * 24 * 365,
      });
    }

    logSystemEvent("auth.oidc.login", {
      outcome: "success",
      actorId: user.id,
      attributes: { issuer: settings.issuer },
    });

    return redirectNoStore(`${origin}${savedNextPath ?? "/app"}`);
  } catch (error) {
    const code: OidcErrorCode =
      error instanceof OidcFlowError ? error.code : "failed";
    logSystemEvent("auth.oidc.login_failed", {
      outcome: code === "suspended" ? "denied" : "error",
      errorCode: code.toUpperCase(),
      error,
      secrets: secretsToRedact,
    });
    return loginErrorRedirect(origin, code, savedNextPath);
  }
}
