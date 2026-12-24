"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { logSystemEvent } from "@/lib/observability/system";
import { actionScope } from "@/lib/workspace/action-scope";
import type { WorkspaceScope } from "@/lib/workspace/scope";
import { ExternalAppError } from "./errors";
import {
  createExternalApp,
  createExternalAppKey,
  deleteExternalApp,
  ExternalAppInput,
  ExternalAppSettings,
  ExternalAppWidgetSettings,
  revokeExternalAppKey,
  rotateExternalAppWidgetId,
  setExternalAppActive,
  updateExternalApp,
  updateExternalAppWidget,
} from "./service";

/** Reasons the console can translate; details stay in the log. */
export type ExternalAppActionError =
  | "invalid"
  | "invalidOrigins"
  | "invalidAccentColor"
  | "invalidStarterPrompts"
  | "notFound"
  | "busy"
  | "failed";
export type ExternalAppActionResult<T = undefined> =
  | { ok: true; value: T }
  | { ok: false; error: ExternalAppActionError };

/** Free-text widget fields have no input constraint, so name the rejected one. */
function invalidReason(
  path: ReadonlyArray<PropertyKey | undefined>,
): ExternalAppActionError {
  if (path.includes("allowedOrigins")) return "invalidOrigins";
  if (path.includes("accentColor")) return "invalidAccentColor";
  if (path.includes("starterPrompts")) return "invalidStarterPrompts";
  return "invalid";
}

async function manage<T>(
  slug: string,
  operation: (scope: WorkspaceScope<"agents">) => Promise<T | null | false>,
): Promise<ExternalAppActionResult<T>> {
  const context = await actionScope({ slug, capability: "agents" });
  if (!context) return { ok: false, error: "notFound" };
  try {
    const value = await operation(context.ws);
    if (value === null || value === false)
      return { ok: false, error: "notFound" };
    revalidatePath(`/app/${slug}/external-apps`, "layout");
    revalidatePath(`/app/${slug}/settings/tokens`);
    return { ok: true, value };
  } catch (error) {
    if (error instanceof z.ZodError)
      return { ok: false, error: invalidReason(error.issues[0]?.path ?? []) };
    if (error instanceof ExternalAppError)
      return {
        ok: false,
        error:
          error.code === "conversation_busy"
            ? "busy"
            : error.code === "invalid_request" ||
                error.code === "origin_not_allowed"
              ? invalidReason([error.details.param])
              : "notFound",
      };
    logSystemEvent("external_app.management_failed", {
      domain: "agent",
      error,
    });
    return { ok: false, error: "failed" };
  }
}

export async function createExternalAppAction(slug: string, input: unknown) {
  return manage(slug, (scope) =>
    createExternalApp(scope, ExternalAppInput.parse(input)),
  );
}

export async function updateExternalAppAction(
  slug: string,
  id: string,
  input: unknown,
) {
  return manage(slug, (scope) =>
    updateExternalApp(scope, id, ExternalAppSettings.parse(input)),
  );
}

export async function setExternalAppActiveAction(
  slug: string,
  id: string,
  active: boolean,
) {
  return manage(slug, (scope) => setExternalAppActive(scope, id, active));
}

export async function deleteExternalAppAction(slug: string, id: string) {
  return manage(slug, (scope) => deleteExternalApp(scope, id));
}

export async function createExternalAppKeyAction(
  slug: string,
  id: string,
  name: string,
) {
  return manage(slug, (scope) =>
    createExternalAppKey(
      scope,
      id,
      z.string().trim().min(1).max(80).parse(name),
    ),
  );
}

export async function revokeExternalAppKeyAction(
  slug: string,
  id: string,
  keyId: string,
) {
  return manage(slug, (scope) => revokeExternalAppKey(scope, id, keyId));
}

export async function updateExternalAppWidgetAction(
  slug: string,
  id: string,
  input: unknown,
) {
  return manage(slug, (scope) =>
    updateExternalAppWidget(scope, id, ExternalAppWidgetSettings.parse(input)),
  );
}

export async function rotateExternalAppWidgetIdAction(
  slug: string,
  id: string,
) {
  return manage(slug, (scope) => rotateExternalAppWidgetId(scope, id));
}
