import "server-only";
import { resolveRequestUser } from "@/lib/auth/request-user";
import { logSystemEvent } from "@/lib/observability/system";
import { executeControlOperation } from "./registry";
import { ControlError, resolveUserControlCaller } from "./types";

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" } as const;

export function controlJsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE_HEADERS });
}

export async function readControlJsonBody(
  req: Request,
  maxBytes = 512 * 1024,
): Promise<Record<string, unknown>> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ControlError("payload_too_large", "Request body too large.", 413);
  }
  const text = await req.text();
  if (!text.trim()) return {};
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new ControlError("payload_too_large", "Request body too large.", 413);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ControlError(
      "invalid_json",
      "Request body must be valid JSON.",
      400,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ControlError(
      "invalid_json",
      "Request body must be a JSON object.",
      400,
    );
  }
  return parsed as Record<string, unknown>;
}

export function handleControlRouteError(
  error: unknown,
  context: { route: string; workspaceSlug?: string; actorId?: string },
): Response {
  if (error instanceof ControlError) {
    return controlJsonResponse(
      {
        error: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
      error.status,
    );
  }
  logSystemEvent("control.route.failed", {
    domain: "http",
    error,
    actorId: context.actorId,
    attributes: {
      route: context.route,
      workspaceSlug: context.workspaceSlug,
    },
  });
  return controlJsonResponse(
    { error: "internal_error", message: "Control operation failed." },
    500,
  );
}

/**
 * Shared HTTP wrapper for workspace control REST endpoints.
 * Always enforces account-level auth via `resolveRequestUser` (personal Bearer
 * token or same-origin session cookie; never toolkit tokens) and workspace scope.
 */
export async function runWorkspaceControlRoute(
  req: Request,
  slug: string,
  action: string,
  buildInput?: (req: Request) => Promise<unknown> | unknown,
  options: { status?: number; route?: string } = {},
): Promise<Response> {
  const user = await resolveRequestUser(req);
  if (!user) {
    return controlJsonResponse(
      { error: "unauthorized", message: "Authentication required." },
      401,
    );
  }
  const caller = await resolveUserControlCaller(user.id, slug);
  if (!caller) {
    return controlJsonResponse(
      { error: "not_found", message: "Workspace not found." },
      404,
    );
  }
  try {
    const input = buildInput ? await buildInput(req) : {};
    const result = await executeControlOperation(caller, action, input);
    return controlJsonResponse(result, options.status ?? 200);
  } catch (error) {
    return handleControlRouteError(error, {
      route: options.route ?? action,
      workspaceSlug: slug,
      actorId: user.id,
    });
  }
}
