// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest";
import { GET as getWidgetLoader } from "@/app/embed/widget.js/route";
import {
  generateWidgetPublicId,
  normalizeWidgetOrigins,
  signWidgetVisitorToken,
  verifyWidgetVisitorToken,
  WIDGET_PUBLIC_ID_PATTERN,
} from "@/lib/external-apps/widget";
import { securityHeaders } from "@/lib/http/security-headers";

describe("external app widget primitives", () => {
  beforeEach(() => {
    process.env.AUTH_SECRET = "unit-test-secret-for-widget-tokens";
  });

  it("emits dynamic frame-ancestors and omits X-Frame-Options when configured", () => {
    const custom = securityHeaders("production", false, false, [
      "'self'",
      "https://example.com",
      "https://docs.example.com",
    ]);
    const csp = custom.find(
      (header) => header.key === "Content-Security-Policy",
    )?.value;
    expect(csp).toContain(
      "frame-ancestors 'self' https://example.com https://docs.example.com",
    );
    expect(
      custom.find((header) => header.key === "X-Frame-Options"),
    ).toBeUndefined();

    const defaultHeaders = securityHeaders("production");
    expect(
      defaultHeaders.find((header) => header.key === "Content-Security-Policy")
        ?.value,
    ).toContain("frame-ancestors 'none'");
    expect(
      defaultHeaders.find((header) => header.key === "X-Frame-Options")?.value,
    ).toBe("DENY");

    const sameOriginHeaders = securityHeaders("production", true);
    expect(
      sameOriginHeaders.find(
        (header) => header.key === "Content-Security-Policy",
      )?.value,
    ).toContain("frame-ancestors 'self'");
    expect(
      sameOriginHeaders.find((header) => header.key === "X-Frame-Options")
        ?.value,
    ).toBe("SAMEORIGIN");
  });

  it("signs, verifies, and rejects tampered or mismatched visitor tokens", () => {
    const publicId = generateWidgetPublicId();
    const otherPublicId = generateWidgetPublicId();
    expect(WIDGET_PUBLIC_ID_PATTERN.test(publicId)).toBe(true);

    const visitorId = "visitor_1234567890abcdefghij";
    const now = 1_700_000_000;
    const { token } = signWidgetVisitorToken(publicId, visitorId, now);

    expect(verifyWidgetVisitorToken(token, publicId, now + 60)).toEqual({
      visitorId,
      exp: now + 86_400,
    });
    expect(verifyWidgetVisitorToken(token, otherPublicId, now + 60)).toBeNull();
    expect(verifyWidgetVisitorToken(token, publicId, now + 86_400)).toBeNull();
    expect(
      verifyWidgetVisitorToken(`${token}x`, publicId, now + 60),
    ).toBeNull();
    expect(
      verifyWidgetVisitorToken("tp_app_not_a_widget_token", publicId, now + 60),
    ).toBeNull();
  });

  it("normalizes allowed origins and rejects wildcards or paths", () => {
    expect(
      normalizeWidgetOrigins([
        "https://example.com",
        "https://example.com/",
        "http://localhost:3000",
      ]),
    ).toEqual(["https://example.com", "http://localhost:3000"]);
    expect(normalizeWidgetOrigins(["*"])).toBeNull();
    expect(normalizeWidgetOrigins(["https://*.example.com"])).toBeNull();
    expect(normalizeWidgetOrigins(["https://example.com/chat"])).toBeNull();
    expect(normalizeWidgetOrigins(["ftp://example.com"])).toBeNull();
  });

  it("serves valid cross-origin loader JS", async () => {
    const response = getWidgetLoader();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/javascript; charset=utf-8",
    );
    expect(response.headers.get("cross-origin-resource-policy")).toBe(
      "cross-origin",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    const source = await response.text();
    expect(() => new Function(source)).not.toThrow();
    expect(source).toContain("toolplane:widget:close");
    expect(source).toContain("window.ToolPlaneWidget");
  });
});
