import "server-only";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { logSystemEvent } from "@/lib/observability/system";
import type { ExternalToolCall, ExternalTurnEvent } from "./events";
import {
  createResponseProjection,
  type ResponseHead,
  type WireResponse,
  type WireStreamEvent,
} from "./protocol";

/** Long enough to reconnect after the end; later readers use the stored reply. */
const RETENTION_MS = 5 * 60_000;

type Run = {
  projection: ReturnType<typeof createResponseProjection>;
  /** Event N has sequence number N, so any reader can resume from its last one. */
  events: WireStreamEvent[];
  done: boolean;
  changed: PromiseWithResolvers<void>;
};
const global = globalThis as typeof globalThis & {
  __externalAppRuns?: Map<string, Run>;
};
global.__externalAppRuns ??= new Map();
const runs = global.__externalAppRuns;

/** Records a run's events once, whether or not anyone reads them. */
export function recordRun(
  head: ResponseHead,
  events: AsyncGenerator<ExternalTurnEvent>,
) {
  const projection = createResponseProjection(head);
  const run: Run = {
    projection,
    events: [...projection.start()],
    done: false,
    changed: Promise.withResolvers<void>(),
  };
  runs.set(head.id, run);
  void consume(head.id, run, events)
    .catch((error: unknown) => {
      logSystemEvent("external_app.run_log_failed", {
        domain: "agent",
        error,
      });
      return false;
    })
    .then((finished) => {
      run.done = true;
      run.changed.resolve();
      // Without its last event the log is useless; readers go to the source.
      if (!finished) runs.delete(head.id);
      else setTimeout(() => runs.delete(head.id), RETENTION_MS).unref();
    });
}

async function consume(
  id: string,
  run: Run,
  events: AsyncGenerator<ExternalTurnEvent>,
): Promise<boolean> {
  const calls = new Map<string, ExternalToolCall>();
  for await (const event of events) {
    if (event.type === "tool") calls.set(event.call.id, event.call);
    if (event.type === "completed" && calls.size)
      // The conversation may be gone by now, and the response with it.
      await db.externalAppResponse.updateMany({
        where: { id },
        data: {
          toolCalls: [...calls.values()] as unknown as Prisma.InputJsonValue,
        },
      });
    const count = run.events.length;
    run.events.push(...run.projection.push(event));
    if (run.events.length > count) {
      run.changed.resolve();
      run.changed = Promise.withResolvers<void>();
    }
    if (event.type === "completed") return true;
  }
  return false;
}

export const isRecorded = (id: string) => runs.has(id);

export async function* recordedEvents(
  id: string,
  after: number,
  signal: AbortSignal,
): AsyncGenerator<WireStreamEvent> {
  const run = runs.get(id);
  if (!run) return;
  const aborted = Promise.withResolvers<void>();
  signal.addEventListener("abort", () => aborted.resolve(), { once: true });
  let next = after + 1;
  while (!signal.aborted) {
    const { changed } = run;
    while (next < run.events.length) yield run.events[next++];
    if (run.done) return;
    await Promise.race([changed.promise, aborted.promise]);
  }
}

export function runningResponse(head: ResponseHead): WireResponse {
  return (
    runs.get(head.id)?.projection ?? createResponseProjection(head)
  ).current();
}
