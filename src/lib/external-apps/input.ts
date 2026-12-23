import "server-only";
import { z } from "zod";
import { MAX_MESSAGE_ATTACHMENTS } from "@/lib/attachments/messages";
import { isAllowedRemoteMcpHeaderName } from "@/lib/remote-mcp/header-policy";
import { ExternalAppError } from "./errors";
import { EXTERNAL_MODEL } from "./protocol";
import type { EndUserCredentials } from "./mcp-identity";

const MAX_CREDENTIAL_CHARACTERS = 8_000;

export const MetadataSchema = z
  .record(z.string().max(64), z.string().max(512))
  .refine((value) => Object.keys(value).length <= 16);

const InputPart = z.discriminatedUnion("type", [
  z.object({
    type: z.enum(["input_text", "output_text"]),
    text: z.string(),
  }),
  z.object({
    type: z.literal("input_file"),
    file_id: z.string().max(200).nullish(),
    file_data: z.string().min(1).optional(),
    filename: z.string().trim().min(1).max(240).optional(),
    file_url: z.undefined().optional(),
  }),
  z.object({
    type: z.literal("input_image"),
    file_id: z.string().max(200).nullish(),
    image_url: z.string().min(1).nullish(),
  }),
]);

const InputMessage = z.object({
  type: z.literal("message").optional(),
  role: z.enum(["user", "assistant"]),
  content: z.union([z.string(), z.array(InputPart).max(200)]),
});

/** SDKs send this instead of repeating an item this API returned earlier. */
const ItemReference = z.object({
  type: z.literal("item_reference"),
  id: z.string().min(1).max(200),
});
export type InputMessage = z.infer<typeof InputMessage>;

const McpTool = z
  .object({
    type: z.literal("mcp"),
    server_label: z.string().min(1).max(100).optional(),
    server_description: z.string().optional(),
    server_url: z.string().trim().min(1).max(2_000).optional(),
    authorization: z
      .string()
      .max(MAX_CREDENTIAL_CHARACTERS)
      .regex(/^[\x21-\x7e]+$/)
      .optional(),
    headers: z
      .record(
        z.string().max(200).refine(isAllowedRemoteMcpHeaderName),
        z
          .string()
          .min(1)
          .regex(/^[\x20-\x7e]+$/),
      )
      .refine((value) => Object.keys(value).length <= 16)
      .nullish(),
    require_approval: z.literal("never").nullish(),
  })
  .strict()
  .refine((value) => Boolean(value.server_label || value.server_url), {
    message: "server_label or server_url is required",
  });

/**
 * The parameters this API honors, plus the ones that are safe to ignore. Any
 * other one is refused: accepting it silently would promise something the
 * Assistant or Agent does not do.
 */
export const CreateResponseSchema = z
  .object({
    model: z.string().optional(),
    input: z.union([
      z.string().min(1),
      z
        .array(z.union([InputMessage, ItemReference]))
        .min(1)
        .max(500),
    ]),
    conversation: z
      .union([
        z.string().min(1).max(200),
        z.object({ id: z.string().min(1).max(200) }),
      ])
      .nullish(),
    previous_response_id: z.string().min(1).max(200).nullish(),
    stream: z.boolean().nullish(),
    background: z.boolean().nullish(),
    metadata: MetadataSchema.nullish(),
    tools: z.array(McpTool).max(100).nullish(),
    store: z.literal(true).nullish(),
    tool_choice: z.literal("auto").nullish(),
    parallel_tool_calls: z.literal(true).nullish(),
    text: z
      .object({ format: z.object({ type: z.literal("text") }).optional() })
      .strict()
      .nullish(),
    stream_options: z.unknown().optional(),
    include: z.unknown().optional(),
    safety_identifier: z.unknown().optional(),
    user: z.unknown().optional(),
    prompt_cache_key: z.unknown().optional(),
    service_tier: z.unknown().optional(),
    truncation: z.unknown().optional(),
  })
  .strict();
export type CreateResponseInput = z.infer<typeof CreateResponseSchema>;

/** Names the parameter; a value is never repeated back. */
export function requestError(error: z.ZodError): ExternalAppError {
  const issue = error.issues[0];
  if (issue?.code === "unrecognized_keys")
    return new ExternalAppError("unsupported_parameter", {
      param: [...issue.path, issue.keys[0]].join("."),
    });
  return new ExternalAppError(
    ["store", "tool_choice", "parallel_tool_calls", "text"].includes(
      String(issue?.path[0]),
    )
      ? "unsupported_parameter"
      : "invalid_request",
    issue?.path.length ? { param: issue.path.join(".") } : {},
  );
}

export function assertModel(model: string | undefined) {
  if (model !== undefined && model !== EXTERNAL_MODEL)
    throw new ExternalAppError("model_not_found", { param: "model" });
}

export type InputFile =
  | { fileId: string }
  | { name: string | null; mimeType: string; bytes: Buffer };
export type TurnInput = { text: string; files: InputFile[] };

function decodeData(value: string, param: string) {
  const match = /^data:([A-Za-z0-9!#$&^_.+/-]*)(?:;[^,;]+)*;base64,/.exec(
    value,
  );
  const encoded = match ? value.slice(match[0].length) : value;
  // Buffer skips anything that is not base64 instead of failing.
  if (
    (!match && value.startsWith("data:")) ||
    encoded.length % 4 === 1 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
  )
    throw new ExternalAppError("invalid_request", { param });
  return {
    mimeType: match?.[1] ?? "",
    bytes: Buffer.from(encoded, "base64"),
  };
}

/**
 * One turn's message. A client without a stored conversation sends the earlier
 * messages along; they become part of the text, as only new turns are run.
 */
export function readTurnInput(
  input: string | readonly InputMessage[],
  continues: boolean,
): TurnInput {
  if (typeof input === "string") return { text: input.trim(), files: [] };
  const last = input.findLastIndex((message) => message.role === "assistant");
  if (last === input.length - 1 || (continues && last >= 0))
    throw new ExternalAppError("invalid_request", { param: "input" });
  const files: InputFile[] = [];
  const texts = input.map(({ content }) => {
    if (typeof content === "string") return content.trim();
    return content
      .flatMap((part) => {
        if ("text" in part) return [part.text];
        const inline =
          part.type === "input_file" ? part.file_data : part.image_url;
        if (part.file_id) files.push({ fileId: part.file_id });
        else if (inline) {
          // Fetching a caller's URL from here would reach private networks.
          if (/^https?:/i.test(inline))
            throw new ExternalAppError("unsupported_parameter", {
              param: "input",
            });
          files.push({
            name: (part.type === "input_file" && part.filename) || null,
            ...decodeData(inline, "input"),
          });
        } else
          throw new ExternalAppError("invalid_request", { param: "input" });
        return [];
      })
      .join("\n")
      .trim();
  });
  if (files.length > MAX_MESSAGE_ATTACHMENTS)
    throw new ExternalAppError("invalid_request", { param: "input" });
  const current = texts
    .slice(last + 1)
    .filter(Boolean)
    .join("\n\n");
  const earlier = texts
    .slice(0, last + 1)
    .flatMap((text, index) =>
      text
        ? [`${input[index].role === "user" ? "User" : "Assistant"}: ${text}`]
        : [],
    );
  if (!current && !files.length)
    throw new ExternalAppError("invalid_request", { param: "input" });
  return {
    text: earlier.length
      ? `Earlier in this conversation:\n\n${earlier.join("\n\n")}\n\nNew message:\n\n${current}`
      : current,
    files,
  };
}

/**
 * Normalizes an HTTP(S) MCP server URL for matching bound remote connections.
 * Does not apply SSRF host filtering so allowlisted private/loopback URLs match.
 */
export function normalizeMcpServerUrl(
  raw: string | null | undefined,
): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.hash
  )
    return null;
  const pathname =
    url.pathname.length > 1
      ? url.pathname.replace(/\/+$/, "") || "/"
      : url.pathname;
  return `${url.origin}${pathname}${url.search}`;
}

/** Credentials for the app's own connections; a caller cannot add a server. */
export function readCredentials(
  tools: CreateResponseInput["tools"],
  mcp: ReadonlyArray<{ id: string; name?: string; url: string | null }>,
): EndUserCredentials {
  const credentials: Record<string, Record<string, string>> = {};
  const seenServers = new Set<string>();
  const normalizedBound = mcp.map((entry) => ({
    entry,
    normalizedUrl: normalizeMcpServerUrl(entry.url),
  }));
  for (const tool of tools ?? []) {
    const requestedUrl =
      tool.server_url === undefined
        ? null
        : normalizeMcpServerUrl(tool.server_url);
    if (tool.server_url !== undefined && !requestedUrl)
      throw new ExternalAppError("mcp_server_not_found", { param: "tools" });
    let server: { id: string; name?: string; url: string | null } | undefined;
    const byId = tool.server_label
      ? normalizedBound.find(({ entry }) => entry.id === tool.server_label)
      : undefined;
    if (byId) {
      if (requestedUrl && requestedUrl !== byId.normalizedUrl)
        throw new ExternalAppError("mcp_server_not_found", { param: "tools" });
      server = byId.entry;
    } else if (requestedUrl) {
      const matches = normalizedBound.filter(
        ({ entry, normalizedUrl }) =>
          entry.url !== null && normalizedUrl === requestedUrl,
      );
      if (matches.length > 1)
        throw new ExternalAppError("mcp_server_ambiguous", {
          param: "tools",
          mcp: matches.map(({ entry }) => ({
            id: entry.id,
            name: entry.name ?? entry.id,
          })),
        });
      server = matches[0]?.entry;
    }
    if (!server)
      throw new ExternalAppError("mcp_server_not_found", { param: "tools" });
    const entries = Object.entries(tool.headers ?? {}).map(
      ([name, value]) => [name.toLowerCase(), value] as const,
    );
    if (tool.authorization)
      entries.push(["authorization", `Bearer ${tool.authorization}`]);
    const headers = Object.fromEntries(entries);
    if (
      Object.keys(headers).length !== entries.length ||
      Object.values(headers).join("").length > MAX_CREDENTIAL_CHARACTERS ||
      seenServers.has(server.id)
    )
      throw new ExternalAppError("invalid_request", { param: "tools" });
    seenServers.add(server.id);
    if (Object.keys(headers).length) credentials[server.id] = headers;
  }
  return credentials;
}
