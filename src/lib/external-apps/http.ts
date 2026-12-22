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
import type { ExternalTurnEvent, ExternalTurnResult } from "./events";

const HEARTBEAT_MS = 15_000;
const ACCESS_CHECK_MS = 5_000;

export const ExternalTurnSchema = z
  .object({
    input: z.string().trim().min(1).max(20_000),
    idempotency_key: z.string().trim().min(1).max(200),
    /** Bearer tokens for this end user, by MCP connection ID. */
    mcp_tokens: z
      .record(
        z.string().min(1).max(100),
        z
          .string()
          .max(8_000)
          .regex(/^[\x21-\x7e]+$/),
      )
      .default({}),
    stream: z.boolean().default(true),
  })
  .strict();

export async function readExternalBody<T>(
  request: Request,
  schema: z.ZodType<T>,
): Promise<T> {
  const parsed = await parseJson(request, schema);
  if (!parsed.ok)
    throw new ExternalAppError(
      parsed.reason === "too_large" ? "request_too_large" : "invalid_request",
    );
  return parsed.value;
}

/** One boundary for every external route: fixed codes out, details to the log. */
export function externalRoute<C>(
  path: string,
  handler: (request: Request, context: C) => Promise<Response>,
) {
  return withRequestLogging(path, async (request: Request, context: C) => {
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
  });
}

export function externalJson(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "private, no-store" },
  });
}

export async function collectTurn(
  events: AsyncIterable<ExternalTurnEvent>,
): Promise<ExternalTurnResult | null> {
  for await (const event of events) {
    if (event.type !== "completed") continue;
    const { type: _type, ...result } = event;
    return result;
  }
  return null;
}

/** Closing this stream only stops observing; the turn keeps running. */
export function externalTurnStream(
  principal: ExternalUserPrincipal,
  conversationId: string,
  turnId: string,
  events: AsyncGenerator<ExternalTurnEvent>,
  onClose: () => void,
): Response {
  let timers: NodeJS.Timeout[] = [];
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    for (const timer of timers) clearInterval(timer);
    onClose();
    void events.return(undefined).catch(() => undefined);
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encodeSseEvent("started", {
          conversation_id: conversationId,
          turn_id: turnId,
        }),
      );
      const heartbeat = setInterval(() => {
        if (!closed && (controller.desiredSize ?? 0) > 0)
          controller.enqueue(encodeSseHeartbeat());
      }, HEARTBEAT_MS);
      const access = setInterval(() => {
        void externalAccessIsLive(principal, conversationId)
          .catch(() => false)
          .then((live) => {
            if (live || closed) return;
            close();
            controller.close();
          });
      }, ACCESS_CHECK_MS);
      timers = [heartbeat, access];
      for (const timer of timers) timer.unref?.();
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
        const { type, ...data } = next.value;
        controller.enqueue(encodeSseEvent(type, data));
      } catch (error) {
        if (closed) return;
        close();
        logSystemEvent("external_app.stream_failed", {
          domain: "agent",
          error,
        });
        // Without a `completed` event the client resumes the same turn.
        controller.close();
      }
    },
    cancel: close,
  });
  return new Response(body, { headers: AGENT_API_SSE_HEADERS });
}
