// @vitest-environment node
import { describe, expect, it } from "vitest";
import { addresses } from "@/lib/a2a/remote-network";
import { parseOidcError } from "@/lib/auth/oidc";
import { buildOidcPrivateHostsPolicy } from "@/lib/auth/oidc-http";
import {
  effectiveAllowPasswordLogin,
  isOidcConfigured,
  normalizeOidcDisplayName,
  normalizeOidcIssuer,
  normalizeOidcScopes,
} from "@/lib/auth/oidc-settings";
import { verifyPassword } from "@/lib/auth/password";

describe("OIDC settings normalization and policies", () => {
  it("normalizes HTTPS issuer URLs and strips trailing slashes", () => {
    expect(normalizeOidcIssuer(" https://sso.rhdata.cn/realms/main/ ")).toBe(
      "https://sso.rhdata.cn/realms/main",
    );
    expect(normalizeOidcIssuer("https://sso.example.com/")).toBe(
      "https://sso.example.com",
    );
  });

  it("rejects HTTP issuers unless allowHttp is enabled, and rejects credentials or queries", () => {
    expect(() =>
      normalizeOidcIssuer("http://sso.example.com/realms/main"),
    ).toThrow("OIDC_INVALID_ISSUER");
    expect(
      normalizeOidcIssuer("http://sso.example.com/realms/main/", true),
    ).toBe("http://sso.example.com/realms/main");
    expect(() =>
      normalizeOidcIssuer("https://user:pass@sso.example.com/realms/main"),
    ).toThrow("OIDC_INVALID_ISSUER");
    expect(() =>
      normalizeOidcIssuer("https://sso.example.com/realms/main?x=1"),
    ).toThrow("OIDC_INVALID_ISSUER");
    expect(() =>
      normalizeOidcIssuer("https://sso.example.com/realms/main#frag"),
    ).toThrow("OIDC_INVALID_ISSUER");
  });

  it("normalizes scopes, enforces openid inclusion, and rejects malformed tokens", () => {
    expect(normalizeOidcScopes("profile email profile")).toBe(
      "openid profile email",
    );
    expect(normalizeOidcScopes("")).toBe("openid");
    expect(() => normalizeOidcScopes('openid "bad')).toThrow(
      "OIDC_INVALID_SCOPES",
    );
    expect(() =>
      normalizeOidcScopes(
        Array.from({ length: 33 }, (_, i) => `s${i}`).join(" "),
      ),
    ).toThrow("OIDC_INVALID_SCOPES");
  });

  it("normalizes display name with SSO fallback and bounds", () => {
    expect(normalizeOidcDisplayName("   ")).toBe("SSO");
    expect(normalizeOidcDisplayName("  Keycloak  ")).toBe("Keycloak");
    expect(() => normalizeOidcDisplayName("x".repeat(65))).toThrow(
      "OIDC_INVALID_DISPLAY_NAME",
    );
  });

  it("enforces anti-lockout invariant on allowPasswordLogin", () => {
    expect(
      isOidcConfigured({
        enabled: true,
        issuer: "https://sso.rhdata.cn/realms/main",
        clientId: "toolplane",
      }),
    ).toBe(true);
    expect(
      effectiveAllowPasswordLogin({
        enabled: false,
        issuer: "https://sso.rhdata.cn/realms/main",
        clientId: "toolplane",
        allowPasswordLogin: false,
      }),
    ).toBe(true);
    expect(
      effectiveAllowPasswordLogin({
        enabled: true,
        issuer: "",
        clientId: "toolplane",
        allowPasswordLogin: false,
      }),
    ).toBe(true);
    expect(
      effectiveAllowPasswordLogin({
        enabled: true,
        issuer: "https://sso.rhdata.cn/realms/main",
        clientId: "toolplane",
        allowPasswordLogin: false,
      }),
    ).toBe(false);
  });

  it("parses only allowlisted OIDC error codes", () => {
    expect(parseOidcError("cancelled")).toBe("cancelled");
    expect(parseOidcError(["email_unverified", "other"])).toBe(
      "email_unverified",
    );
    expect(parseOidcError("arbitrary_text")).toBeNull();
    expect(parseOidcError(undefined)).toBeNull();
  });

  it("returns false for null or undefined stored password hashes", async () => {
    expect(await verifyPassword("anything", null)).toBe(false);
    expect(await verifyPassword("anything", undefined)).toBe(false);
  });
});

describe("OIDC private hosts policy", () => {
  it("allows configured DNS issuer hostnames while excluding localhost, .local, and IP literals", () => {
    const policy = buildOidcPrivateHostsPolicy("sso.rhdata.cn");
    expect(policy.hosts.has("sso.rhdata.cn")).toBe(true);

    expect(buildOidcPrivateHostsPolicy("localhost").hosts.size).toBe(0);
    expect(buildOidcPrivateHostsPolicy("auth.localhost").hosts.size).toBe(0);
    expect(buildOidcPrivateHostsPolicy("sso.local").hosts.size).toBe(0);
    expect(buildOidcPrivateHostsPolicy("10.0.10.253").ips.size).toBe(0);
  });

  it("blocks loopback, link-local metadata, and unapproved private IPs", async () => {
    const signal = AbortSignal.timeout(2000);
    await expect(
      addresses("127.0.0.1", signal, buildOidcPrivateHostsPolicy("localhost")),
    ).rejects.toMatchObject({ code: "NETWORK_BLOCKED" });
    await expect(
      addresses(
        "169.254.169.254",
        signal,
        buildOidcPrivateHostsPolicy("169.254.169.254"),
      ),
    ).rejects.toMatchObject({ code: "NETWORK_BLOCKED" });
    await expect(
      addresses(
        "10.0.10.253",
        signal,
        buildOidcPrivateHostsPolicy("sso.rhdata.cn"),
      ),
    ).rejects.toMatchObject({ code: "NETWORK_BLOCKED" });
  });
});
