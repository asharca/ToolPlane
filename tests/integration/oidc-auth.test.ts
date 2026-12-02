// @vitest-environment node
import "next/dist/server/node-environment-baseline";
import { randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from "jose";
import { createRequestStoreForAPI } from "next/dist/server/async-storage/request-store";
import { createWorkStore } from "next/dist/server/async-storage/work-store";
import { workAsyncStorage } from "next/dist/server/app-render/work-async-storage.external";
import { workUnitAsyncStorage } from "next/dist/server/app-render/work-unit-async-storage.external";
import { NextRequest } from "next/server";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { GET as oidcCallbackRoute } from "@/app/api/v1/auth/oidc/callback/route";
import { GET as oidcStartRoute } from "@/app/api/v1/auth/oidc/start/route";
import {
  changePasswordAction,
  loginAction,
  resetPasswordAction,
  signupAction,
} from "@/lib/auth/actions";
import { clearOidcCachesForTests } from "@/lib/auth/oidc";
import { oidcHttpRequest } from "@/lib/auth/oidc-http";
import {
  AUTH_OIDC_SETTING_KEY,
  resetOidcSettings,
  resolveOidcSettings,
  saveOidcSettings,
} from "@/lib/auth/oidc-settings";
import { hashPassword } from "@/lib/auth/password";
import { requestPasswordReset } from "@/lib/auth/password-reset";
import {
  generatePasswordResetToken,
  hashPasswordResetToken,
  passwordResetExpiry,
} from "@/lib/auth/password-reset-token";
import { db } from "@/lib/db";

vi.mock("@/lib/auth/oidc-http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/oidc-http")>();
  return {
    ...actual,
    oidcHttpRequest: vi.fn(),
  };
});
vi.mock("@/lib/auth/password-reset-mail", () => ({
  passwordResetEmailConfigured: () => true,
  sendPasswordResetEmail: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key,
}));

const runId = randomUUID();
const prefix = `oidc-test-${runId}`;
const appOrigin = "https://tp.test.invalid";
const issuer = `https://sso-${runId}.test.invalid/realms/main`;
const clientId = "toolplane";
const clientSecret = `secret-${runId}`;
const authSecret = `auth-secret-${runId}`;

let adminId = "";
let existingSetting: { key: string; value: string } | null = null;
let signingPrivateKey: CryptoKey;
let publicJwk: Record<string, unknown>;

type MockOidcResponse = {
  code?: string;
  idTokenClaims?: Record<string, unknown>;
  idTokenAlg?: "RS256" | "HS256";
  tokenStatus?: number;
  userinfo?: Record<string, unknown>;
};

let activeExchange: MockOidcResponse = {};
let lastTokenRequest: {
  headers?: Record<string, string>;
  body?: string;
} | null = null;

function form(values: Record<string, string>) {
  const data = new FormData();
  for (const [k, v] of Object.entries(values)) data.set(k, v);
  return data;
}

async function runInRequestContext<T>(
  urlPath: string,
  cookieHeader: string | undefined,
  fn: (
    req: NextRequest,
    unit: ReturnType<typeof createRequestStoreForAPI>,
  ) => Promise<T>,
): Promise<{ result: T; unit: ReturnType<typeof createRequestStoreForAPI> }> {
  const url = new URL(urlPath, appOrigin);
  const headers = new Headers();
  if (cookieHeader) headers.set("cookie", cookieHeader);
  const req = new NextRequest(url, { headers });
  const unit = createRequestStoreForAPI(
    req,
    url,
    { tags: [], expirationsByCacheKind: new Map() },
    undefined,
    undefined,
  );
  const work = createWorkStore({
    page: `${url.pathname}/route`,
    buildId: "test",
    deploymentId: "test",
    previouslyRevalidatedTags: [],
    renderOpts: {
      supportsDynamicResponse: true,
      cacheComponents: false,
      experimental: { authInterrupts: false },
      waitUntil: undefined,
      onClose: () => {},
      onAfterTaskError: undefined,
    },
  });
  const result = await workAsyncStorage.run(work, () =>
    workUnitAsyncStorage.run(unit, () => fn(req, unit)),
  );
  return { result, unit };
}

async function startOidcFlow(next?: string) {
  const query = next ? `?next=${encodeURIComponent(next)}` : "";
  const { result: response, unit } = await runInRequestContext(
    `/api/v1/auth/oidc/start${query}`,
    undefined,
    (req) => oidcStartRoute(req),
  );
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("location") ?? "about:blank");
  const txCookie = unit.mutableCookies.get("tp_oidc_tx")?.value ?? "";
  return {
    location,
    state: location.searchParams.get("state") ?? "",
    nonce: location.searchParams.get("nonce") ?? "",
    txCookie,
  };
}

async function callbackOidcFlow(
  params: Record<string, string>,
  txCookie?: string,
) {
  const query = new URLSearchParams(params).toString();
  const cookieHeader = txCookie ? `tp_oidc_tx=${txCookie}` : undefined;
  const { result: response, unit } = await runInRequestContext(
    `/api/v1/auth/oidc/callback?${query}`,
    cookieHeader,
    (req) => oidcCallbackRoute(req),
  );
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("location") ?? "about:blank");
  const sessionCookie = unit.mutableCookies.get("mcp_session")?.value ?? "";
  return { location, sessionCookie, unit };
}

async function signIdToken(
  claims: Record<string, unknown>,
  alg: "RS256" | "HS256" = "RS256",
): Promise<string> {
  if (alg === "HS256") {
    return new SignJWT(claims)
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(issuer)
      .setAudience(clientId)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode(clientSecret));
  }
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "test-key-1" })
    .setIssuer(issuer)
    .setAudience(clientId)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(signingPrivateKey);
}

describe("OIDC authentication flow and admin configuration", () => {
  beforeAll(async () => {
    const existing = await db.systemSetting.findUnique({
      where: { key: AUTH_OIDC_SETTING_KEY },
      select: { key: true, value: true },
    });
    existingSetting = existing;

    const kp = await generateKeyPair("RS256");
    signingPrivateKey = kp.privateKey;
    publicJwk = {
      ...(await exportJWK(kp.publicKey)),
      kid: "test-key-1",
      use: "sig",
      alg: "RS256",
    };

    const admin = await db.user.create({
      data: {
        email: `${prefix}-admin@test.invalid`,
        passwordHash: await hashPassword("admin-password-123"),
        role: "admin",
      },
    });
    adminId = admin.id;
  });

  beforeEach(async () => {
    clearOidcCachesForTests();
    activeExchange = {};
    lastTokenRequest = null;
    vi.stubEnv("AUTH_SECRET", authSecret);
    vi.stubEnv("NEXT_PUBLIC_APP_URL", appOrigin);
    vi.stubEnv("TOOLPLANE_PUBLIC_URL", appOrigin);
    vi.stubEnv("ADMIN_EMAILS", `${prefix}-promoted@test.invalid`);
    vi.stubEnv("TOOLPLANE_OIDC_ENABLED", "true");
    vi.stubEnv("TOOLPLANE_OIDC_DISPLAY_NAME", "Keycloak");
    vi.stubEnv("TOOLPLANE_OIDC_ISSUER", issuer);
    vi.stubEnv("TOOLPLANE_OIDC_CLIENT_ID", clientId);
    vi.stubEnv("TOOLPLANE_OIDC_CLIENT_SECRET", clientSecret);
    vi.stubEnv("TOOLPLANE_OIDC_SCOPES", "openid profile email");
    vi.stubEnv("TOOLPLANE_OIDC_ALLOW_PASSWORD_LOGIN", "true");

    await db.systemSetting.deleteMany({
      where: { key: AUTH_OIDC_SETTING_KEY },
    });

    vi.mocked(oidcHttpRequest).mockImplementation(async (target, options) => {
      if (target === `${issuer}/.well-known/openid-configuration`) {
        return {
          status: 200,
          data: {
            issuer,
            authorization_endpoint: `${issuer}/protocol/openid-connect/auth`,
            token_endpoint: `${issuer}/protocol/openid-connect/token`,
            userinfo_endpoint: `${issuer}/protocol/openid-connect/userinfo`,
            jwks_uri: `${issuer}/protocol/openid-connect/certs`,
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["client_secret_basic"],
            authorization_response_iss_parameter_supported: true,
          },
        };
      }
      if (target === `${issuer}/protocol/openid-connect/certs`) {
        return {
          status: 200,
          data: { keys: [publicJwk] },
        };
      }
      if (target === `${issuer}/protocol/openid-connect/token`) {
        lastTokenRequest = {
          headers: options?.headers,
          body: options?.body,
        };
        if (activeExchange.tokenStatus && activeExchange.tokenStatus >= 400) {
          return { status: activeExchange.tokenStatus, data: {} };
        }
        const idToken = await signIdToken(
          activeExchange.idTokenClaims ?? {},
          activeExchange.idTokenAlg ?? "RS256",
        );
        return {
          status: 200,
          data: {
            access_token: `access-${runId}`,
            token_type: "Bearer",
            id_token: idToken,
          },
        };
      }
      if (target === `${issuer}/protocol/openid-connect/userinfo`) {
        return {
          status: 200,
          data: {
            sub: activeExchange.idTokenClaims?.sub,
            ...activeExchange.userinfo,
          },
        };
      }
      throw new Error(`Unexpected OIDC HTTP target: ${target}`);
    });
  });

  afterAll(async () => {
    await db.oidcAuthPending.deleteMany({
      where: { issuer },
    });
    await db.user.deleteMany({
      where: { email: { startsWith: prefix } },
    });
    await db.auditEvent.deleteMany({
      where: { actorId: adminId, targetId: AUTH_OIDC_SETTING_KEY },
    });
    if (existingSetting) {
      await db.systemSetting.upsert({
        where: { key: AUTH_OIDC_SETTING_KEY },
        create: existingSetting,
        update: { value: existingSetting.value },
      });
    } else {
      await db.systemSetting.deleteMany({
        where: { key: AUTH_OIDC_SETTING_KEY },
      });
    }
    vi.unstubAllEnvs();
  });

  it("provisions a new JIT OIDC user, promotes ADMIN_EMAILS, creates a session, and rejects replay", async () => {
    const email = `${prefix}-promoted@test.invalid`;
    const started = await startOidcFlow("/app/team");
    expect(started.location.origin).toBe(`https://sso-${runId}.test.invalid`);
    expect(started.location.searchParams.get("code_challenge_method")).toBe(
      "S256",
    );
    expect(started.txCookie).not.toBe("");

    activeExchange = {
      idTokenClaims: {
        sub: `sub-jit-${runId}`,
        nonce: started.nonce,
        email: email.toUpperCase(),
        email_verified: true,
        name: "OIDC Admin",
      },
    };

    const done = await callbackOidcFlow(
      { code: "code-1", state: started.state, iss: issuer },
      started.txCookie,
    );
    expect(done.location.href).toBe(`${appOrigin}/app/team`);
    expect(done.sessionCookie).not.toBe("");

    const verifiedSession = await jwtVerify(
      done.sessionCookie,
      new TextEncoder().encode(authSecret),
    );
    const createdUser = await db.user.findUniqueOrThrow({
      where: { email },
      include: { oidcIdentities: true },
    });
    expect(verifiedSession.payload.sub).toBe(createdUser.id);
    expect(createdUser.passwordHash).toBeNull();
    expect(createdUser.role).toBe("admin");
    expect(createdUser.name).toBe("OIDC Admin");
    expect(createdUser.oidcIdentities).toHaveLength(1);
    expect(createdUser.oidcIdentities[0]?.subject).toBe(`sub-jit-${runId}`);

    // Basic auth header must be sent in RFC 6749 format.
    expect(lastTokenRequest?.headers?.authorization).toMatch(/^Basic /);

    // State cannot be replayed.
    const replay = await callbackOidcFlow(
      { code: "code-1", state: started.state, iss: issuer },
      started.txCookie,
    );
    expect(replay.location.pathname).toBe("/app/login");
    expect(replay.location.searchParams.get("oidc_error")).toBe("failed");
    expect(replay.sessionCookie).toBe("");
  });

  it("logs in returning OIDC identity and rejects suspended users", async () => {
    const email = `${prefix}-returning@test.invalid`;
    const user = await db.user.create({
      data: {
        email,
        name: null,
        passwordHash: null,
        oidcIdentities: {
          create: {
            issuer,
            subject: `sub-return-${runId}`,
            email: "old@test.invalid",
          },
        },
      },
    });

    const started = await startOidcFlow();
    activeExchange = {
      idTokenClaims: {
        sub: `sub-return-${runId}`,
        nonce: started.nonce,
        email,
        email_verified: false,
        name: "Returning User",
      },
    };
    const ok = await callbackOidcFlow(
      { code: "code-ret", state: started.state, iss: issuer },
      started.txCookie,
    );
    expect(ok.location.href).toBe(`${appOrigin}/app`);
    expect(ok.sessionCookie).not.toBe("");

    const refreshed = await db.user.findUniqueOrThrow({
      where: { id: user.id },
      include: { oidcIdentities: true },
    });
    expect(refreshed.name).toBe("Returning User");
    expect(refreshed.oidcIdentities[0]?.email).toBe(email);

    await db.user.update({
      where: { id: user.id },
      data: { status: "suspended" },
    });
    const suspendedStart = await startOidcFlow();
    activeExchange = {
      idTokenClaims: {
        sub: `sub-return-${runId}`,
        nonce: suspendedStart.nonce,
        email,
      },
    };
    const denied = await callbackOidcFlow(
      { code: "code-susp", state: suspendedStart.state, iss: issuer },
      suspendedStart.txCookie,
    );
    expect(denied.location.searchParams.get("oidc_error")).toBe("suspended");
    expect(denied.sessionCookie).toBe("");
  });

  it("auto-links existing user only when email_verified is true", async () => {
    const email = `${prefix}-link@test.invalid`;
    const localUser = await db.user.create({
      data: {
        email,
        passwordHash: await hashPassword("local-pass-123"),
      },
    });

    const unverifiedStart = await startOidcFlow();
    activeExchange = {
      idTokenClaims: {
        sub: `sub-link-${runId}`,
        nonce: unverifiedStart.nonce,
        email,
        email_verified: false,
      },
    };
    const rejected = await callbackOidcFlow(
      { code: "code-unver", state: unverifiedStart.state, iss: issuer },
      unverifiedStart.txCookie,
    );
    expect(rejected.location.searchParams.get("oidc_error")).toBe(
      "email_unverified",
    );
    expect(rejected.sessionCookie).toBe("");

    const verifiedStart = await startOidcFlow();
    activeExchange = {
      idTokenClaims: {
        sub: `sub-link-${runId}`,
        nonce: verifiedStart.nonce,
        email,
        email_verified: true,
        name: "Linked Name",
      },
    };
    const linked = await callbackOidcFlow(
      { code: "code-ver", state: verifiedStart.state, iss: issuer },
      verifiedStart.txCookie,
    );
    expect(linked.location.href).toBe(`${appOrigin}/app`);
    expect(linked.sessionCookie).not.toBe("");
    const links = await db.userOidcIdentity.findMany({
      where: { userId: localUser.id },
    });
    expect(links).toHaveLength(1);
    expect(links[0]?.subject).toBe(`sub-link-${runId}`);
  });

  it("rejects login CSRF, mismatched iss/nonce, HS256 tokens, userinfo sub mismatch, and handles cancellation", async () => {
    // Missing or wrong browser transaction cookie (Login CSRF).
    const csrfStart = await startOidcFlow();
    const missingCookie = await callbackOidcFlow({
      code: "c1",
      state: csrfStart.state,
      iss: issuer,
    });
    expect(missingCookie.location.searchParams.get("oidc_error")).toBe(
      "failed",
    );
    const wrongCookie = await callbackOidcFlow(
      { code: "c1", state: csrfStart.state, iss: issuer },
      "wrong-cookie-value",
    );
    expect(wrongCookie.location.searchParams.get("oidc_error")).toBe("failed");

    // Wrong iss parameter (RFC 9207) does not even exchange code.
    const badIss = await callbackOidcFlow(
      { code: "c1", state: csrfStart.state, iss: "https://evil.invalid" },
      csrfStart.txCookie,
    );
    expect(badIss.location.searchParams.get("oidc_error")).toBe("failed");

    // Wrong nonce.
    const nonceStart = await startOidcFlow();
    activeExchange = {
      idTokenClaims: {
        sub: `sub-nonce-${runId}`,
        nonce: "wrong-nonce",
        email: `${prefix}-nonce@test.invalid`,
        email_verified: true,
      },
    };
    const badNonce = await callbackOidcFlow(
      { code: "c2", state: nonceStart.state, iss: issuer },
      nonceStart.txCookie,
    );
    expect(badNonce.location.searchParams.get("oidc_error")).toBe("failed");

    // HS256 symmetric ID token rejected (algorithms allowlist).
    const algStart = await startOidcFlow();
    activeExchange = {
      idTokenAlg: "HS256",
      idTokenClaims: {
        sub: `sub-hs-${runId}`,
        nonce: algStart.nonce,
        email: `${prefix}-hs@test.invalid`,
        email_verified: true,
      },
    };
    const badAlg = await callbackOidcFlow(
      { code: "c3", state: algStart.state, iss: issuer },
      algStart.txCookie,
    );
    expect(badAlg.location.searchParams.get("oidc_error")).toBe("failed");

    // UserInfo sub mismatch rejected.
    const uiStart = await startOidcFlow();
    activeExchange = {
      idTokenClaims: {
        sub: `sub-ui-${runId}`,
        nonce: uiStart.nonce,
      },
      userinfo: {
        sub: "different-sub",
        email: `${prefix}-ui@test.invalid`,
        email_verified: true,
      },
    };
    const badUi = await callbackOidcFlow(
      { code: "c4", state: uiStart.state, iss: issuer },
      uiStart.txCookie,
    );
    expect(badUi.location.searchParams.get("oidc_error")).toBe("failed");

    // Provider cancellation.
    const cancelStart = await startOidcFlow("/app/ws");
    const cancelled = await callbackOidcFlow(
      { error: "access_denied", state: cancelStart.state },
      cancelStart.txCookie,
    );
    expect(cancelled.location.searchParams.get("oidc_error")).toBe("cancelled");
    expect(cancelled.location.searchParams.get("next")).toBe("/app/ws");
  });

  it("enforces admin anti-lockout, secret preservation, issuer-change wipe, redacted audit logs, and password-login disable", async () => {
    await expect(
      saveOidcSettings(
        {
          enabled: false,
          displayName: "SSO",
          issuer: "",
          clientId: "",
          scopes: "openid",
          allowPasswordLogin: false,
        },
        adminId,
      ),
    ).rejects.toThrow("OIDC_LOCKOUT_PREVENTED");

    // Initial save from matching env copies env clientSecret and redacts audit log.
    const saved = await saveOidcSettings(
      {
        enabled: true,
        displayName: "Corp SSO",
        issuer,
        clientId,
        scopes: "openid profile email",
        allowPasswordLogin: false,
      },
      adminId,
    );
    expect(saved.hasClientSecret).toBe(true);
    expect(saved.allowPasswordLogin).toBe(false);

    const audit = await db.auditEvent.findFirstOrThrow({
      where: { actorId: adminId, targetId: AUTH_OIDC_SETTING_KEY },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    expect(JSON.stringify(audit.changes)).not.toContain(clientSecret);
    expect(JSON.stringify(audit.changes)).toContain(
      '"confidentialClient":true',
    );

    // When password login is disabled, loginAction, signupAction, resetPasswordAction, and requestPasswordReset block.
    const localUser = await db.user.create({
      data: {
        email: `${prefix}-blocked-local@test.invalid`,
        passwordHash: await hashPassword("password-123"),
      },
    });
    const resetToken = generatePasswordResetToken();
    await db.passwordResetToken.create({
      data: {
        userId: localUser.id,
        tokenHash: hashPasswordResetToken(resetToken),
        expiresAt: passwordResetExpiry(),
      },
    });

    await runInRequestContext("/app/login", undefined, async () => {
      expect(
        await loginAction(
          {},
          form({ email: localUser.email, password: "password-123" }),
        ),
      ).toEqual({ error: "passwordLoginDisabled" });
      expect(
        await signupAction(
          {},
          form({
            email: `${prefix}-new-blocked@test.invalid`,
            name: "New",
            password: "password-123",
          }),
        ),
      ).toEqual({ error: "passwordLoginDisabled" });
      expect(
        await resetPasswordAction(
          {},
          form({
            token: resetToken,
            password: "new-password-123",
            passwordConfirmation: "new-password-123",
          }),
        ),
      ).toEqual({ error: "passwordLoginDisabled" });
    });

    await requestPasswordReset(localUser.email);
    expect(
      await db.passwordResetToken.findUnique({
        where: { userId: localUser.id },
      }),
    ).not.toBeNull();

    // Changing issuer without providing a new secret wipes the previous secret.
    const moved = await saveOidcSettings(
      {
        enabled: true,
        displayName: "Corp SSO",
        issuer: "https://other-idp.test.invalid/realms/main",
        clientId,
        scopes: "openid profile email",
        allowPasswordLogin: true,
      },
      adminId,
    );
    expect(moved.hasClientSecret).toBe(false);
    expect(moved.clientSecret).toBeNull();

    // Resetting restores env fallback.
    await resetOidcSettings(adminId);
    const restored = await resolveOidcSettings();
    expect(restored.source).toBe("environment");
    expect(restored.issuer).toBe(issuer);
    expect(restored.hasClientSecret).toBe(true);

    // OIDC-only user (passwordHash: null) cannot log in with password or change local password.
    const oidcOnlyUser = await db.user.create({
      data: {
        email: `${prefix}-oidc-only@test.invalid`,
        passwordHash: null,
      },
    });
    const sessionJwt = await new SignJWT({ sub: oidcOnlyUser.id, sv: 0 })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("5m")
      .sign(new TextEncoder().encode(authSecret));

    await runInRequestContext(
      "/app/settings",
      `mcp_session=${sessionJwt}`,
      async () => {
        expect(
          await loginAction(
            {},
            form({ email: oidcOnlyUser.email, password: "any-password" }),
          ),
        ).toEqual({ error: "invalidCredentials" });
        expect(
          await changePasswordAction(
            {},
            form({
              currentPassword: "any-password",
              newPassword: "replacement-password-123",
              passwordConfirmation: "replacement-password-123",
            }),
          ),
        ).toEqual({ error: "oidcNoLocalPassword" });
      },
    );
  });
});
