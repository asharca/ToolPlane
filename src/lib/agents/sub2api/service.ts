import "server-only";
import { runtimeEnv } from "@/lib/runtime-env";
import type { AccountLinkOption } from "./link-types";

/** The operator-configured Sub2API instance, or null when linking is off. */
export function sub2apiService(): { name: string; origin: string } | null {
  const url = URL.parse(runtimeEnv("TOOLPLANE_SUB2API_URL")?.trim() ?? "");
  if (url?.protocol !== "https:") return null;
  return {
    name: runtimeEnv("TOOLPLANE_SUB2API_NAME")?.trim() || "Sub2API",
    origin: url.origin,
  };
}

export function sub2apiLinkPath(slug: string) {
  return `/api/v1/workspaces/${encodeURIComponent(slug)}/providers/sub2api`;
}

export function accountLinkOption(slug: string): AccountLinkOption | null {
  const service = sub2apiService();
  return service
    ? { name: service.name, startUrl: `${sub2apiLinkPath(slug)}/start` }
    : null;
}
