import { resolveWorkspaceScope } from "@/lib/workspace/scope";
import { withRequestLogging } from "@/lib/observability/http";
import {
  STREAM_RULE_TRIGGER_PART,
  StreamRuleTriggerSchema,
  type StreamRuleTrigger,
} from "@/lib/agents/stream-rules";
import { resolveRequestPrincipal } from "@/lib/auth/request-user";
import { enforceScopedPrincipal } from "@/lib/auth/scoped-token";
import {
  AGENT_API_SSE_HEADERS,
  encodeSseDone,
  encodeSseEvent,
  encodeSseHeartbeat,
} from "@/lib/agents/public-api/sse";
import {
  subscribeWorkOutput,
  type WorkOutputActivity,
  type WorkOutputSnapshot,
} from "@/lib/work/run-control";
import { getWorkSessionForUser } from "@/lib/work/sessions";
import { workspaceAccessStream } from "@/lib/workspace/access-stream";
import {
  BUDGET_WARNING_PART,
  BudgetWarningSchema,
  type BudgetWarning,
} from "@/lib/agents/budget-warning";
import {
  TODO_LIST_PART,
  parseTodoBlockItems,
  type TodoBlockItem,
} from "@/lib/conversation/content-blocks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const LIVE_STATUSES = new Set(["queued", "running", "cancelling"]);

function completedOutput(
  messages: Array<{ role: string; parts: unknown }>,
): WorkOutputSnapshot {
  let lastUser = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") {
      lastUser = index;
      break;
    }
  }
  const text: string[] = [];
  // Offsets index the joined reply below, so a replayed snapshot keeps its order.
  let textLength = 0;
  const activities: WorkOutputActivity[] = [];
  const streamRuleTriggers: StreamRuleTrigger[] = [];
  const toolIndexes = new Map<string, number>();
  let reasoningSequence = 0;
  let runtimeSequence = 0;
  let budgetWarning: BudgetWarning | undefined;
  let todos: TodoBlockItem[] | undefined;
  let timing: Pick<
    WorkOutputSnapshot,
    "startedAt" | "runtimeKind" | "modelName"
  > = {};
  for (const message of messages.slice(lastUser + 1)) {
    if (message.role !== "assistant" || !Array.isArray(message.parts)) continue;
    for (const [index, part] of message.parts.entries()) {
      if (!part || typeof part !== "object" || !("type" in part)) continue;
      const value = part as Record<string, unknown>;
      if (value.type === BUDGET_WARNING_PART) {
        const parsed = BudgetWarningSchema.safeParse(value.data);
        if (parsed.success) budgetWarning = parsed.data;
      }
      if (value.type === TODO_LIST_PART) {
        const parsed = parseTodoBlockItems(value.data);
        if (parsed?.length) todos = parsed;
      }
      if (value.type === STREAM_RULE_TRIGGER_PART) {
        const trigger = StreamRuleTriggerSchema.safeParse(value.data);
        if (trigger.success) streamRuleTriggers.push(trigger.data);
      }
      if (value.type === "text" && typeof value.text === "string") {
        textLength += (text.length ? 2 : 0) + value.text.length;
        text.push(value.text);
      }
      if (value.type === "reasoning" && typeof value.text === "string") {
        activities.push({
          id: `reasoning:${++reasoningSequence}`,
          type: "reasoning",
          status: "completed",
          text: value.text,
          textOffset: textLength,
        });
      }
      if (
        value.type === "work-runtime" &&
        typeof value.runtimeKind === "string"
      ) {
        activities.push({
          id: `runtime:${++runtimeSequence}`,
          type: "runtime",
          status:
            value.status === "failed"
              ? "failed"
              : value.status === "cancelled"
                ? "cancelled"
                : "completed",
          runtimeKind: value.runtimeKind,
          textOffset: textLength,
        });
      }
      if (value.type === "work-tool") {
        const toolCallId =
          typeof value.toolCallId === "string"
            ? value.toolCallId
            : `history-${index}`;
        const isError = value.isError === true || value.status === "failed";
        const id = `tool:${toolCallId}`;
        const activity: WorkOutputActivity = {
          id,
          type: "tool",
          status: isError
            ? "failed"
            : value.status === "cancelled" || value.status === "running"
              ? "cancelled"
              : "completed",
          toolCallId,
          toolName:
            typeof value.toolName === "string" ? value.toolName : "Tool",
          ...(typeof value.deploymentName === "string"
            ? { deploymentName: value.deploymentName }
            : {}),
          ...(typeof value.originalToolName === "string"
            ? { originalToolName: value.originalToolName }
            : {}),
          ...(typeof value.durationMs === "number"
            ? { durationMs: value.durationMs }
            : {}),
          input: value.input,
          output: value.output,
          isError,
        };
        const previousIndex = toolIndexes.get(id);
        if (previousIndex === undefined) {
          toolIndexes.set(id, activities.length);
          activities.push({ ...activity, textOffset: textLength });
        } else {
          activities[previousIndex] = {
            ...activities[previousIndex],
            ...activity,
          };
        }
      }
      if (
        value.type === "data-work-timing" &&
        value.data &&
        typeof value.data === "object" &&
        !Array.isArray(value.data)
      ) {
        const data = value.data as Record<string, unknown>;
        const startedAt =
          typeof data.startedAt === "number" &&
          Number.isFinite(data.startedAt) &&
          data.startedAt > 0
            ? data.startedAt
            : undefined;
        timing = {
          ...(startedAt === undefined ? {} : { startedAt }),
          ...(typeof data.runtimeKind === "string" && data.runtimeKind
            ? { runtimeKind: data.runtimeKind }
            : {}),
          ...(typeof data.modelName === "string" && data.modelName
            ? { modelName: data.modelName }
            : {}),
        };
      }
    }
  }
  return {
    text: text.join("\n\n"),
    activities,
    ...(todos?.length ? { todos } : {}),
    ...(streamRuleTriggers.length ? { streamRuleTriggers } : {}),
    active: false,
    done: true,
    ...timing,
    ...(budgetWarning ? { budgetWarning } : {}),
  };
}

function outputData(
  snapshot: WorkOutputSnapshot,
  delta?: string,
  activity?: WorkOutputActivity,
  budgetWarning?: BudgetWarning,
  trigger?: StreamRuleTrigger,
  refreshTranscript?: boolean,
) {
  return {
    ...snapshot,
    ...(delta === undefined ? {} : { delta }),
    ...(activity === undefined ? {} : { activity }),
    ...(budgetWarning
      ? { type: BUDGET_WARNING_PART, data: budgetWarning }
      : {}),
    ...(trigger ? { trigger } : {}),
    ...(refreshTranscript ? { refreshTranscript: true } : {}),
  };
}

export const GET = withRequestLogging(
  "/api/v1/work-sessions/[workSessionId]/events",
  async function GET(
    req: Request,
    { params }: { params: Promise<{ workSessionId: string }> },
  ) {
    const principal = await resolveRequestPrincipal(req);
    if (!principal || principal.credential === "toolkit-token")
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    const user = principal.user;
    const { workSessionId } = await params;
    const work = await getWorkSessionForUser(user.id, workSessionId);
    if (!work) return Response.json({ error: "Not found" }, { status: 404 });
    const denied = await enforceScopedPrincipal(req, principal, {
      workspaceId: work.workspaceId,
      agentId: work.agentId,
      route: "/api/v1/work-sessions/[workSessionId]/events",
    });
    if (denied) return denied;

    const scope = await resolveWorkspaceScope(
      { id: work.workspaceId },
      user.id,
    );
    if (!scope) return Response.json({ error: "Not found" }, { status: 404 });

    if (!LIVE_STATUSES.has(work.status)) {
      const snapshot = completedOutput(work.conversation.messages);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encodeSseEvent("snapshot", snapshot));
            controller.enqueue(encodeSseEvent("done", snapshot));
            controller.enqueue(encodeSseDone());
            controller.close();
          },
        }),
        { headers: AGENT_API_SSE_HEADERS },
      );
    }

    let cleanup = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        let unsubscribe = () => {};
        const enqueue = (chunk: Uint8Array) => {
          if (closed) return;
          try {
            controller.enqueue(chunk);
          } catch {
            close();
          }
        };
        const onAbort = () => close();
        function close() {
          if (closed) return;
          closed = true;
          clearInterval(heartbeat);
          unsubscribe();
          req.signal.removeEventListener("abort", onAbort);
          try {
            controller.close();
          } catch {
            /* the client already disconnected */
          }
        }

        const heartbeat = setInterval(
          () => enqueue(encodeSseHeartbeat()),
          15_000,
        );
        heartbeat.unref?.();
        let receivedEvent = false;
        const subscription = subscribeWorkOutput(workSessionId, (event) => {
          receivedEvent = true;
          const data =
            event.type === "delta"
              ? {
                  delta: event.delta,
                  ...(event.budgetWarning
                    ? { budgetWarning: event.budgetWarning }
                    : {}),
                }
              : event.type === "activity"
                ? {
                    activity: event.activity,
                    ...(event.todos ? { todos: event.todos } : {}),
                    ...(event.budgetWarning
                      ? { budgetWarning: event.budgetWarning }
                      : {}),
                  }
                : outputData(
                    event.snapshot,
                    undefined,
                    undefined,
                    event.type === BUDGET_WARNING_PART ? event.data : undefined,
                    event.type === "stream_rule_triggered"
                      ? event.trigger
                      : undefined,
                    event.type === "stage"
                      ? event.refreshTranscript
                      : undefined,
                  );
          enqueue(encodeSseEvent(event.type, data));
          if (event.type === "done") {
            enqueue(encodeSseDone());
            close();
          }
        });
        unsubscribe = subscription.unsubscribe;
        cleanup = close;
        const pendingSnapshot: WorkOutputSnapshot = {
          text: "",
          activities: [],
          active: true,
          done: false,
          executionStage: work.status === "queued" ? "queued" : "preparing",
        };
        req.signal.addEventListener("abort", onAbort, { once: true });
        if (!subscription.snapshot.done) {
          enqueue(
            encodeSseEvent(
              "snapshot",
              subscription.snapshot.active
                ? subscription.snapshot
                : pendingSnapshot,
            ),
          );
        } else {
          // A queued follow-up can still have the previous turn's retained output.
          enqueue(encodeSseEvent("snapshot", pendingSnapshot));
          // Recheck persistence because this turn may also have finished between
          // the initial Work lookup and subscribing to its output channel.
          void getWorkSessionForUser(user.id, workSessionId)
            .then((current) => {
              if (closed || receivedEvent) return;
              if (!current) {
                close();
                return;
              }
              if (LIVE_STATUSES.has(current.status)) return;
              const snapshot = completedOutput(current.conversation.messages);
              enqueue(encodeSseEvent("snapshot", snapshot));
              enqueue(encodeSseEvent("done", snapshot));
              enqueue(encodeSseDone());
              close();
            })
            .catch(() => close());
        }
      },
      cancel() {
        cleanup();
      },
    });
    return new Response(workspaceAccessStream(stream, scope, req.signal), {
      headers: AGENT_API_SSE_HEADERS,
    });
  },
);
