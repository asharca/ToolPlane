import { NextResponse, type NextRequest } from "next/server";
import { resolveLocale } from "@/i18n/locale";
import { getTransportSettings } from "@/lib/admin/transport-settings";
import { getWidgetFrameAncestors } from "@/lib/external-apps/widget";
import { configuredAppOrigin } from "@/lib/http/origin";
import { securityHeaders } from "@/lib/http/security-headers";

function requiresSessionForPage(request: NextRequest): boolean {
  const { pathname, searchParams } = request.nextUrl;
  if (pathname === "/admin" || pathname.startsWith("/admin/")) return true;
  if (pathname === "/app") return searchParams.get("view") !== "invitation";
  if (pathname.startsWith("/app/")) {
    return !/^\/app\/(?:login|signup|forgot-password|reset-password)(?:\/|$)/.test(
      pathname,
    );
  }
  return false;
}

export async function proxy(request: NextRequest) {
  const locale = resolveLocale(
    request.cookies.get("NEXT_LOCALE")?.value,
    request.headers.get("accept-language"),
  );
  const { allowHttp } = await getTransportSettings();
  const allowSameOriginFrames = /^\/app\/[^/]+\/.+/.test(
    request.nextUrl.pathname,
  );
  const embedMatch = /^\/embed\/apps\/([^/]+)$/.exec(request.nextUrl.pathname);
  const embedFrameAncestors = embedMatch
    ? await getWidgetFrameAncestors(embedMatch[1])
    : null;
  const frameAncestors = embedFrameAncestors
    ? ["'self'", ...embedFrameAncestors]
    : undefined;
  const forwardedProtocol = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  const applyHeaders = (response: NextResponse) => {
    for (const { key, value } of securityHeaders(
      process.env.NODE_ENV,
      allowSameOriginFrames,
      allowHttp,
      frameAncestors,
    ))
      response.headers.set(key, value);
    if (embedMatch) {
      response.headers.set("Cache-Control", "private, no-store");
      response.headers.set("X-Robots-Tag", "noindex, nofollow");
    }
    response.headers.set("Content-Language", locale);
    response.headers.set("Vary", "Accept-Language, Cookie");
    if (
      forwardedProtocol === "https" ||
      request.nextUrl.protocol === "https:"
    ) {
      response.headers.set(
        "Strict-Transport-Security",
        allowHttp ? "max-age=0" : "max-age=31536000",
      );
    }
    return response;
  };
  const pathWithSearch = `${request.nextUrl.pathname}${request.nextUrl.search}`;
  const hasSession = Boolean(request.cookies.get("mcp_session")?.value);
  if (
    !hasSession &&
    (request.method === "GET" || request.method === "HEAD") &&
    !request.headers.has("rsc") &&
    !request.headers.has("next-action") &&
    requiresSessionForPage(request)
  ) {
    const redirectUrl = request.nextUrl.clone();
    const configuredOrigin = configuredAppOrigin();
    const forwardedHost = request.headers
      .get("x-forwarded-host")
      ?.split(",")[0]
      ?.trim();
    if (configuredOrigin && forwardedHost) {
      const configuredUrl = new URL(configuredOrigin);
      if (forwardedHost === configuredUrl.host) {
        redirectUrl.protocol = configuredUrl.protocol;
        redirectUrl.host = configuredUrl.host;
        redirectUrl.port = configuredUrl.port;
      }
    }
    redirectUrl.pathname = "/app/login";
    redirectUrl.search = `?next=${encodeURIComponent(pathWithSearch)}`;
    const response = NextResponse.redirect(redirectUrl, 307);
    response.headers.set("Cache-Control", "no-store");
    return applyHeaders(response);
  }
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-toolplane-next", pathWithSearch);
  return applyHeaders(
    NextResponse.next({ request: { headers: requestHeaders } }),
  );
}

export const config = {
  matcher: [
    "/((?!api(?:/|$)|_next(?:/|$)|embed/widget\\.js$|favicon\\.ico$|icon\\.svg$|opengraph-image(?:/|$)|robots\\.txt$|sitemap\\.xml$).*)",
  ],
};
