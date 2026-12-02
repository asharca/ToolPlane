"use server";

import { revalidatePath } from "next/cache";
import { getTranslations } from "next-intl/server";
import { getTransportSettings } from "@/lib/admin/transport-settings";
import type { AdminSettingsActionState } from "@/lib/admin/settings-actions";
import { verifyOidcProviderConnection } from "@/lib/auth/oidc";
import {
  normalizeOidcIssuer,
  resetOidcSettings,
  saveOidcSettings,
} from "@/lib/auth/oidc-settings";
import { logSystemEvent } from "@/lib/observability/system";
import { actionScope } from "@/lib/workspace/action-scope";

const OIDC_ERROR_KEYS = {
  OIDC_INVALID_ISSUER: "oidcErrors.invalidIssuer",
  OIDC_INVALID_SCOPES: "oidcErrors.invalidScopes",
  OIDC_INVALID_DISPLAY_NAME: "oidcErrors.invalidDisplayName",
  OIDC_INVALID_CLIENT_ID: "oidcErrors.invalidClientId",
  OIDC_INVALID_CLIENT_SECRET: "oidcErrors.invalidClientSecret",
  OIDC_CONFIG_INCOMPLETE: "oidcErrors.configIncomplete",
  OIDC_LOCKOUT_PREVENTED: "oidcErrors.lockoutPrevented",
} as const;

type OidcErrorKey = keyof typeof OIDC_ERROR_KEYS;

function mapOidcSaveErrorKey(error: unknown) {
  if (error instanceof Error && Object.hasOwn(OIDC_ERROR_KEYS, error.message)) {
    return OIDC_ERROR_KEYS[error.message as OidcErrorKey];
  }
  return null;
}

export async function updateOidcSettingsAction(
  _prev: AdminSettingsActionState,
  formData: FormData,
): Promise<AdminSettingsActionState> {
  const admin = await actionScope({ admin: true });
  const t = await getTranslations("admin");
  try {
    if (formData.get("intent") === "reset") {
      await resetOidcSettings(admin.id);
    } else {
      const enabled = formData.get("enabled") === "true";
      const allowPasswordLogin = formData.get("allowPasswordLogin") !== "false";
      const displayName = String(formData.get("displayName") ?? "");
      const issuer = String(formData.get("issuer") ?? "");
      const clientId = String(formData.get("clientId") ?? "");
      const clientSecret = String(formData.get("clientSecret") ?? "");
      const clearClientSecret = formData.get("clearClientSecret") === "true";
      const scopes = String(formData.get("scopes") ?? "");

      await saveOidcSettings(
        {
          enabled,
          displayName,
          issuer,
          clientId,
          clientSecret,
          clearClientSecret,
          scopes,
          allowPasswordLogin,
        },
        admin.id,
      );
    }
  } catch (error) {
    const mappedKey = mapOidcSaveErrorKey(error);
    if (mappedKey) {
      return { error: t(mappedKey) };
    }
    logSystemEvent("admin.settings.oidc_failed", {
      error,
      actorId: admin.id,
    });
    return { error: t("errorActionFailed") };
  }

  revalidatePath("/admin/settings");
  revalidatePath("/app/login");
  revalidatePath("/app/signup");
  return { ok: true };
}

export type TestOidcConnectionResult =
  | { ok: true; issuer: string; keyCount: number }
  | { ok: false; error: string };

export async function testOidcConnectionAction(input: {
  issuer: string;
}): Promise<TestOidcConnectionResult> {
  const admin = await actionScope({ admin: true });
  const t = await getTranslations("admin");
  const allowHttp = await getTransportSettings()
    .then((policy) => policy.allowHttp)
    .catch(() => false);

  let normalizedIssuer: string;
  try {
    normalizedIssuer = normalizeOidcIssuer(
      String(input?.issuer ?? ""),
      allowHttp,
    );
  } catch {
    return { ok: false, error: t("oidcErrors.invalidIssuer") };
  }

  try {
    const result = await verifyOidcProviderConnection(
      normalizedIssuer,
      allowHttp,
    );
    return { ok: true, issuer: result.issuer, keyCount: result.keyCount };
  } catch (error) {
    logSystemEvent("admin.settings.oidc_test_failed", {
      error,
      actorId: admin.id,
      attributes: { issuer: normalizedIssuer },
    });
    return { ok: false, error: t("oidcErrors.connectionFailed") };
  }
}
