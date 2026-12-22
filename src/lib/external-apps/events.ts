/** A tool as an external app sees it: no input, output or raw error. */
export type ExternalToolCall = {
  id: string;
  name: string;
  /** MCP deployment ID, or `toolplane` for a tool the runtime provides. */
  server: string;
  status: "running" | "completed" | "failed";
};

/** What both runtimes report while a turn runs; `completed` is always last. */
export type ExternalTurnEvent =
  /** The whole reply so far. */
  | { type: "text"; text: string }
  | { type: "tool"; call: ExternalToolCall }
  | { type: "completed"; result: ExternalTurnResult };

export type ExternalTurnResult = {
  status: "completed" | "failed" | "cancelled";
  text: string;
  /** Attachment IDs of the files the turn delivered. */
  files: string[];
  error?: { code: string; message: string };
  usage?: { input: number; output: number; cached: number; cacheWrite: number };
};

export type StartedTurn = {
  turnId: string;
  events: AsyncGenerator<ExternalTurnEvent>;
};

export const BUILT_IN_TOOLS = "toolplane";

type StoredPart = {
  type?: unknown;
  text?: unknown;
  url?: unknown;
  filename?: unknown;
} | null;

function storedParts(parts: unknown): StoredPart[] {
  return Array.isArray(parts) ? parts : [];
}

/** Text parts of a stored message, joined the way they are shown. */
export function replyText(parts: unknown): string {
  return storedParts(parts)
    .flatMap((part) =>
      part?.type === "text" && typeof part.text === "string" && part.text
        ? [part.text]
        : [],
    )
    .join("\n\n");
}

/** Attachments of a stored message. */
export function replyFiles(parts: unknown): { id: string; name: string }[] {
  return storedParts(parts).flatMap((part) => {
    if (part?.type !== "file" || typeof part.url !== "string") return [];
    const id = /^\/api\/v1\/attachments\/([A-Za-z0-9_-]+)$/.exec(part.url)?.[1];
    return id
      ? [{ id, name: typeof part.filename === "string" ? part.filename : id }]
      : [];
  });
}
