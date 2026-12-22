import type { Model } from "openai/resources/models";
import type {
  Response as OpenAIResponse,
  ResponseOutputItem,
  ResponseOutputMessage,
  ResponseOutputText,
  ResponseStreamEvent as OpenAIStreamEvent,
} from "openai/resources/responses/responses";
import type {
  ExternalToolCall,
  ExternalTurnEvent,
  ExternalTurnResult,
} from "./events";

/** The API follows OpenAI's Responses, Conversations and Files contracts. */
export const EXTERNAL_API_PATH = "/api/openai/v1";
/** The app key selects the Assistant or Agent, so there is only one model. */
export const EXTERNAL_MODEL = "default";
export const externalModel: Model = {
  id: EXTERNAL_MODEL,
  object: "model",
  created: 0,
  owned_by: "toolplane",
};

const PREFIXES = {
  conversation: "conv_",
  response: "resp_",
  file: "file-",
} as const;
type IdKind = keyof typeof PREFIXES;

export const publicId = (kind: IdKind, id: string) => `${PREFIXES[kind]}${id}`;

/** Null for anything this API did not issue. */
export function internalId(kind: IdKind, id: string): string | null {
  const prefix = PREFIXES[kind];
  return id.startsWith(prefix) ? id.slice(prefix.length) : null;
}

export const unixSeconds = (date: Date) => Math.floor(date.getTime() / 1000);

/** `output_text` is added by the SDK; error codes are this service's own. */
export type WireResponse = Omit<
  OpenAIResponse,
  "output_text" | "access_programs" | "error"
> & { error: { code: string; message: string } | null };
export type WireStreamEvent = OpenAIStreamEvent extends infer E
  ? E extends { response: OpenAIResponse }
    ? Omit<E, "response"> & { response: WireResponse }
    : E
  : never;
// Omits the number the projection assigns, for each member of the union.
type Unnumbered<E> = E extends unknown ? Omit<E, "sequence_number"> : never;

export type ResponseHead = {
  id: string;
  conversationId: string;
  previousResponseId: string | null;
  background: boolean;
  metadata: Record<string, string>;
  createdAt: Date;
};

type McpCall = Extract<ResponseOutputItem, { type: "mcp_call" }>;

/**
 * Turns one run's events into the Responses event sequence. Event numbers are
 * their positions, and the last event carries the authoritative response.
 */
export function createResponseProjection(head: ResponseHead) {
  let sequence = 0;
  let sent = "";
  const output: ResponseOutputItem[] = [];
  const tools = new Map<string, { index: number; item: McpCall }>();
  let message: { index: number; item: ResponseOutputMessage } | undefined;

  const number = (event: Unnumbered<WireStreamEvent>) =>
    ({ ...event, sequence_number: sequence++ }) as WireStreamEvent;

  const response = (
    status: WireResponse["status"],
    result?: ExternalTurnResult,
  ): WireResponse => ({
    id: publicId("response", head.id),
    object: "response",
    created_at: unixSeconds(head.createdAt),
    status,
    background: head.background,
    conversation: { id: publicId("conversation", head.conversationId) },
    previous_response_id: head.previousResponseId
      ? publicId("response", head.previousResponseId)
      : null,
    model: EXTERNAL_MODEL,
    output: structuredClone(output),
    error: result?.error ?? null,
    incomplete_details: null,
    metadata: head.metadata,
    // The Assistant or Agent owns its prompt, tools and sampling.
    instructions: null,
    max_output_tokens: null,
    parallel_tool_calls: true,
    temperature: null,
    tool_choice: "auto",
    tools: [],
    top_p: null,
    ...(result?.usage
      ? {
          usage: {
            input_tokens: result.usage.input,
            input_tokens_details: {
              cached_tokens: result.usage.cached,
              cache_write_tokens: result.usage.cacheWrite,
            },
            output_tokens: result.usage.output,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: result.usage.input + result.usage.output,
          },
        }
      : {}),
  });

  function* add(item: ResponseOutputItem) {
    const output_index = output.push(item) - 1;
    yield number({
      type: "response.output_item.added",
      output_index,
      item: structuredClone(item),
    });
  }

  const position = (index: number, item: ResponseOutputMessage) => ({
    item_id: item.id,
    output_index: index,
    content_index: 0,
  });

  function* openMessage() {
    if (message) return message;
    const part: ResponseOutputText = {
      type: "output_text",
      text: "",
      annotations: [],
    };
    const item: ResponseOutputMessage = {
      id: `msg_${head.id}`,
      type: "message",
      role: "assistant",
      status: "in_progress",
      content: [],
    };
    message = { index: output.length, item };
    yield* add(item);
    item.content = [part];
    yield number({
      type: "response.content_part.added",
      ...position(message.index, item),
      part: structuredClone(part),
    });
    return message;
  }

  function* text(next: string) {
    // A rewritten beginning cannot be sent as a delta; the final text replaces it.
    if (next.length <= sent.length || !next.startsWith(sent)) return;
    const { index, item } = yield* openMessage();
    const delta = next.slice(sent.length);
    sent = next;
    (item.content[0] as ResponseOutputText).text = next;
    yield number({
      type: "response.output_text.delta",
      ...position(index, item),
      delta,
      logprobs: [],
    });
  }

  function* tool(call: ExternalToolCall) {
    let known = tools.get(call.id);
    if (!known) {
      const item: McpCall = {
        id: `mcp_${head.id}_${tools.size}`,
        type: "mcp_call",
        name: call.name,
        server_label: call.server,
        // Tool input and output stay with the tool's owner.
        arguments: "",
        status: "in_progress",
      };
      known = { index: output.length, item };
      tools.set(call.id, known);
      yield* add(item);
      yield number({
        type: "response.mcp_call.in_progress",
        item_id: item.id,
        output_index: known.index,
      });
    }
    const { index, item } = known;
    if (call.status === "running" || item.status !== "in_progress") return;
    item.status = call.status;
    yield number({
      type:
        call.status === "completed"
          ? "response.mcp_call.completed"
          : "response.mcp_call.failed",
      item_id: item.id,
      output_index: index,
    });
    yield number({
      type: "response.output_item.done",
      output_index: index,
      item: structuredClone(item),
    });
  }

  function* finish(result: ExternalTurnResult) {
    for (const { index, item } of tools.values()) {
      if (item.status !== "in_progress") continue;
      item.status = "incomplete";
      yield number({
        type: "response.output_item.done",
        output_index: index,
        item: structuredClone(item),
      });
    }
    yield* text(result.text);
    if (message || result.files.length) {
      const { index, item } = yield* openMessage();
      const part = item.content[0] as ResponseOutputText;
      if (result.text) part.text = result.text;
      for (const file of result.files) {
        const annotation: ResponseOutputText.FilePath = {
          type: "file_path",
          file_id: publicId("file", file),
          index: part.text.length,
        };
        const annotation_index = part.annotations.push(annotation) - 1;
        yield number({
          type: "response.output_text.annotation.added",
          ...position(index, item),
          annotation_index,
          annotation,
        });
      }
      item.status = result.status === "completed" ? "completed" : "incomplete";
      yield number({
        type: "response.output_text.done",
        ...position(index, item),
        text: part.text,
        logprobs: [],
      });
      yield number({
        type: "response.content_part.done",
        ...position(index, item),
        part: structuredClone(part),
      });
      yield number({
        type: "response.output_item.done",
        output_index: index,
        item: structuredClone(item),
      });
    }
    yield number({
      // The protocol has no event for a cancelled run, only the status.
      type:
        result.status === "cancelled"
          ? "response.incomplete"
          : `response.${result.status}`,
      response: response(result.status, result),
    });
  }

  return {
    *start() {
      yield number({
        type: "response.created",
        response: response("in_progress"),
      });
      yield number({
        type: "response.in_progress",
        response: response("in_progress"),
      });
    },
    push(event: ExternalTurnEvent): Generator<WireStreamEvent, void> {
      if (event.type === "text") return text(event.text);
      if (event.type === "tool") return tool(event.call);
      return finish(event.result);
    },
    current: () => response("in_progress"),
  };
}

/** The events of a finished run, rebuilt from what is stored. */
export function* replayedEvents(
  head: ResponseHead,
  toolCalls: readonly ExternalToolCall[],
  result: ExternalTurnResult,
) {
  const projection = createResponseProjection(head);
  yield* projection.start();
  for (const call of toolCalls) yield* projection.push({ type: "tool", call });
  yield* projection.push({ type: "completed", result });
}

export function settledResponse(
  ...run: Parameters<typeof replayedEvents>
): WireResponse {
  for (const event of replayedEvents(...run))
    if (isTerminal(event)) return event.response;
  throw new Error("A completed run has no final response");
}

export type TerminalEvent = Extract<
  WireStreamEvent,
  {
    type: "response.completed" | "response.failed" | "response.incomplete";
  }
>;

export function isTerminal(event: WireStreamEvent): event is TerminalEvent {
  return (
    event.type === "response.completed" ||
    event.type === "response.failed" ||
    event.type === "response.incomplete"
  );
}
