import "server-only";
import { z } from "zod";
import { parseJson } from "@/lib/agents/public-api/body";
import {
  AGENT_API_SSE_HEADERS,
  encodeSseEvent,
  encodeSseHeartbeat,
} from "@/lib/agents/public-api/sse";
import { withRequestLogging } from "@/lib/observability/http";
import { logSystemEvent } from "@/lib/observability/system";
import { RuntimeUnavailableError } from "@/lib/runtime/ownership-state";
import type { ExternalUserPrincipal } from "./auth";
import { externalAccessIsLive } from "./conversations";
import { ExternalAppError, externalAppErrorResponse } from "./errors";
import { requestError } from "./input";
import { EXTERNAL_API_PATH, isTerminal } from "./protocol";
import {
  cancelResponse,
  currentResponse,
  responseEvents,
  type StoredResponse,
} from "./responses";

const HEARTBEAT_MS = 15_000;
const ACCESS_CHECK_MS = 5_000;
/** Room for one inline file as base64; larger ones go through the Files API. */
const MAX_BODY_BYTES = 28 * 1024 * 1024;

export async function readExternalBody<T>(
  request: Request,
  schema: z.ZodType<T>,
): Promise<T> {
  const parsed = await parseJson(request, z.unknown(), MAX_BODY_BYTES);
  if (!parsed.ok)
    throw new ExternalAppError(
      parsed.reason === "too_large" ? "request_too_large" : "invalid_request",
    );
  const body = schema.safeParse(parsed.value);
  if (!body.success) throw requestError(body.error);
  return body.data;
}

/** One boundary for every external route: fixed codes out, details to the log. */
export function withExternalAppErrors<C>(
  routeLabel: string,
  handler: (request: Request, context: C) => Promise<Response>,
) {
  return withRequestLogging(
    routeLabel,
    async (request: Request, context: C) => {
      try {
        return await handler(request, context);
      } catch (error) {
        if (error instanceof ExternalAppError)
          return externalAppErrorResponse(error);
        if (error instanceof RuntimeUnavailableError)
          return externalAppErrorResponse(
            new ExternalAppError("runtime_not_ready", {}, 5),
          );
        logSystemEvent("external_app.request_failed", {
          domain: "agent",
          error,
        });
        return externalAppErrorResponse(new ExternalAppError("internal_error"));
      }
    },
  );
}

export function externalRoute<C>(
  path: string,
  handler: (request: Request, context: C) => Promise<Response>,
) {
  return withExternalAppErrors(`${EXTERNAL_API_PATH}${path}`, handler);
}

export function externalJson(body: unknown): Response {
  return Response.json(body, {
    headers: { "cache-control": "private, no-store" },
  });
}

const PageSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  order: z.enum(["asc", "desc"]).default("desc"),
  after: z.string().max(200).optional(),
});

/** Cursor pages as the SDKs iterate them; `items` is oldest first. */
export function externalPage<T extends { id?: string | null }>(
  request: Request,
  items: readonly T[],
): Response {
  const page = PageSchema.safeParse(
    Object.fromEntries(new URL(request.url).searchParams),
  );
  if (!page.success) throw requestError(page.error);
  const { limit, order, after } = page.data;
  const ordered = order === "asc" ? items : items.toReversed();
  const start = after ? ordered.findIndex((item) => item.id === after) + 1 : 0;
  if (after && !start)
    throw new ExternalAppError("invalid_request", { param: "after" });
  const data = ordered.slice(start, start + limit);
  return externalJson({
    object: "list",
    data,
    first_id: data[0]?.id ?? null,
    last_id: data.at(-1)?.id ?? null,
    has_more: start + limit < ordered.length,
  });
}

/**
 * Follows a response to its end. As the protocol defines it, a client that goes
 * away stops a foreground response and only stops watching a background one.
 */
export async function awaitResponse(
  principal: ExternalUserPrincipal,
  row: StoredResponse & { turnId: string },
  signal: AbortSignal,
): Promise<Response> {
  for await (const event of responseEvents(principal, row, -1, signal))
    if (isTerminal(event)) return externalJson(event.response);
  if (signal.aborted) await cancelResponse(principal, row);
  return externalJson(await currentResponse(row));
}

export function streamResponse(
  principal: ExternalUserPrincipal,
  row: StoredResponse & { turnId: string },
  after = -1,
): Response {
  const observer = new AbortController();
  const events = responseEvents(principal, row, after, observer.signal);
  let timers: NodeJS.Timeout[] = [];
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    for (const timer of timers) clearInterval(timer);
    observer.abort();
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const heartbeat = setInterval(() => {
        if (!closed && (controller.desiredSize ?? 0) > 0)
          controller.enqueue(encodeSseHeartbeat());
      }, HEARTBEAT_MS);
      const access = setInterval(() => {
        void externalAccessIsLive(principal, row.conversationId)
          .catch(() => false)
          .then((live) => {
            if (live || closed) return;
            close();
            controller.close();
          });
      }, ACCESS_CHECK_MS);
      timers = [heartbeat, access];
      for (const timer of timers) timer.unref();
    },
    async pull(controller) {
      try {
        const next = await events.next();
        if (closed) return;
        if (next.done) {
          close();
          controller.close();
          return;
        }
        controller.enqueue(encodeSseEvent(next.value.type, next.value));
      } catch (error) {
        if (closed) return;
        close();
        logSystemEvent("external_app.stream_failed", {
          domain: "agent",
          error,
        });
        // Without a final event the client retrieves the same response.
        controller.close();
      }
    },
    async cancel() {
      close();
      if (row.background) return;
      await cancelResponse(principal, row).catch((error: unknown) =>
        logSystemEvent("external_app.cancel_failed", {
          domain: "agent",
          error,
        }),
      );
    },
  });
  return new Response(body, { headers: AGENT_API_SSE_HEADERS });
}
