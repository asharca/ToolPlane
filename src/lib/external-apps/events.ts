/** What an external app receives while a turn runs. No raw tool data or errors. */
export type ExternalTurnEvent =
  /** The reply equals its first `offset` characters followed by `text`. */
  | { type: "text"; offset: number; text: string }
  | {
      type: "tool";
      id: string;
      name: string;
      status: "running" | "completed" | "failed";
    }
  | ({ type: "completed" } & ExternalTurnResult);

export type ExternalTurnResult = {
  status: "completed" | "failed" | "cancelled" | "input_required";
  text: string;
  error?: { code: string; message: string };
};

export type StartedTurn = {
  turnId: string;
  events: AsyncGenerator<ExternalTurnEvent>;
};

/** Emits only what changed since the last call, for both runtimes. */
export function createTurnProjection() {
  let sent = "";
  const tools = new Map<string, string>();
  return {
    text(next: string): ExternalTurnEvent[] {
      if (next === sent) return [];
      let offset = 0;
      if (next.startsWith(sent)) offset = sent.length;
      else
        while (
          offset < next.length &&
          next.charCodeAt(offset) === sent.charCodeAt(offset)
        )
          offset += 1;
      sent = next;
      return [{ type: "text", offset, text: next.slice(offset) }];
    },
    tool(
      id: string,
      name: string,
      status: "running" | "completed" | "failed",
    ): ExternalTurnEvent[] {
      if (tools.get(id) === status) return [];
      tools.set(id, status);
      return [{ type: "tool", id, name, status }];
    },
  };
}

/** Text parts of a stored message, joined the way they are shown. */
export function replyText(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  return parts
    .flatMap((part: { type?: unknown; text?: unknown } | null) =>
      part?.type === "text" && typeof part.text === "string" && part.text
        ? [part.text]
        : [],
    )
    .join("\n\n");
}
