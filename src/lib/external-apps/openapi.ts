import { EXTERNAL_API_PATH } from "./protocol";

type Method = {
  summary: string;
  description?: string;
  /** Request body fields this API reads; others are refused by name. */
  body?: Record<string, object>;
  required?: string[];
  form?: boolean;
  query?: Record<string, object>;
  returns: string;
  /** The app itself, not one of its end users. */
  appOnly?: boolean;
};

const reference = (path: string) =>
  `https://developers.openai.com/api/reference/resources/${path}`;
const string = { type: "string" };
const metadata = {
  type: "object",
  additionalProperties: { type: "string" },
  description: "Up to 16 short strings of your own.",
};
const page = {
  limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
  order: { type: "string", enum: ["asc", "desc"], default: "desc" },
  after: string,
};

const endUser = {
  name: "X-ToolPlane-End-User",
  in: "header",
  required: true,
  description:
    "Your stable ID for the signed-in end user. Set it on your server from your own session, never from browser input. Conversations, responses and files belong to one end user.",
  schema: { type: "string", maxLength: 200 },
};

const createResponse = {
  input: {
    description:
      "Text, or messages with `input_text`, `input_file` and `input_image` parts. Files are a `file_id` or inline base64, at most 5; URLs are not fetched. An Agent finds them in its workspace; an Assistant reads images, UTF-8 text and the text of PDF and Word files, plus scans, Excel and PowerPoint files if a document service is set up. For a new conversation, earlier messages are passed on as context.",
    oneOf: [string, { type: "array", items: { type: "object" } }],
  },
  conversation: {
    ...string,
    description: "The conversation to continue. Omit it to start a new one.",
  },
  previous_response_id: {
    ...string,
    description: "Continues from the conversation's latest response.",
  },
  tools: {
    type: "array",
    description:
      "Signs the end user in to MCP connections the app already has: match by `server_label` (the connection ID shown in the console) or by a unique normalized bound `server_url` (omitting `server_label` or passing any display label). If both are sent and `server_label` matches a connection ID, `server_url` must match its normalized address. Duplicate URLs return `mcp_server_ambiguous`. Use `authorization` for a bearer token or `headers` for other schemes. By default, user-identity MCPs without turn credentials are skipped for that turn instead of failing the request; enable strict token checks in the app settings to fail upfront with `mcp_token_required`. Credentials stay in memory for this response only.",
    items: {
      type: "object",
      required: ["type"],
      properties: {
        type: { type: "string", enum: ["mcp"] },
        server_label: string,
        server_url: string,
        authorization: string,
        headers: { type: "object", additionalProperties: string },
      },
    },
  },
  stream: { type: "boolean", default: false },
  background: {
    type: "boolean",
    default: false,
    description:
      "Keeps the response running when the client goes away. Without it, disconnecting stops the response.",
  },
  metadata,
  model: { type: "string", enum: ["default"] },
};

const paths: Record<string, Record<string, Method>> = {
  "/responses": {
    post: {
      summary: "Send a message",
      description: `[Reference](${reference("responses")}). Send an \`Idempotency-Key\` header to make a retry return the same response. Tool calls appear as \`mcp_call\` items without their input or output. Files the Agent delivers are \`file_path\` annotations; download them from the Files API. Parameters the Assistant or Agent decides, such as \`instructions\` or \`temperature\`, are refused with \`unsupported_parameter\`.`,
      body: createResponse,
      required: ["input"],
      returns: "A response, or its events when `stream` is true.",
    },
  },
  "/responses/{response_id}": {
    get: {
      summary: "Read or resume a response",
      query: {
        stream: { type: "boolean" },
        starting_after: {
          type: "integer",
          description:
            "The last `sequence_number` received. Once the live events are gone, only the final event follows.",
        },
      },
      returns: "The response, or its events when `stream` is true.",
    },
  },
  "/responses/{response_id}/cancel": {
    post: { summary: "Stop a response", returns: "The response." },
  },
  "/conversations": {
    post: {
      summary: "Create a conversation",
      description: `[Reference](${reference("conversations")}).`,
      body: { metadata },
      returns: "The conversation.",
    },
  },
  "/conversations/{conversation_id}": {
    get: { summary: "Read a conversation", returns: "The conversation." },
    post: {
      summary: "Replace a conversation's metadata",
      body: { metadata },
      required: ["metadata"],
      returns: "The conversation.",
    },
    delete: {
      summary: "Delete a conversation with its responses and files",
      returns: "The deletion result.",
    },
  },
  "/conversations/{conversation_id}/items": {
    get: {
      summary: "List a conversation's messages",
      query: page,
      returns: "A page of messages.",
    },
  },
  "/files": {
    get: {
      summary: "List uploaded files",
      query: page,
      returns: "A page of files.",
    },
    post: {
      summary: "Upload a file",
      description: `[Reference](${reference("files")}). At most 50 MB, less if the administrator set a lower limit.`,
      form: true,
      body: {
        file: { type: "string", format: "binary" },
        purpose: {
          type: "string",
          enum: ["user_data", "assistants", "vision"],
        },
      },
      required: ["file", "purpose"],
      returns: "The file.",
    },
  },
  "/files/{file_id}": {
    get: { summary: "Read a file's metadata", returns: "The file." },
    delete: {
      summary: "Delete an uploaded file",
      description: "Conversations keep their own copy.",
      returns: "The deletion result.",
    },
  },
  "/files/{file_id}/content": {
    get: { summary: "Download a file", returns: "The file's bytes." },
  },
  "/models": {
    get: {
      summary: "List models",
      description: "Always `default`: the app key selects who answers.",
      appOnly: true,
      returns: "One model.",
    },
  },
};

const failure = {
  description:
    "An error with a stable `code`, a safe `message` and the `param` it concerns.",
  content: {
    "application/json": {
      schema: { $ref: "#/components/schemas/ExternalAppError" },
    },
  },
};

function operation(path: string, method: Method) {
  const schema = {
    type: "object",
    properties: method.body,
    ...(method.required ? { required: method.required } : {}),
  };
  return {
    tags: ["External apps"],
    security: [{ externalAppKey: [] }],
    summary: method.summary,
    ...(method.description ? { description: method.description } : {}),
    parameters: [
      ...(method.appOnly ? [] : [endUser]),
      ...[...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
        name,
        in: "path",
        required: true,
        schema: string,
      })),
      ...Object.entries(method.query ?? {}).map(([name, value]) => ({
        name,
        in: "query",
        schema: value,
      })),
    ],
    ...(method.body
      ? {
          requestBody: {
            required: Boolean(method.required),
            content: {
              [method.form ? "multipart/form-data" : "application/json"]: {
                schema,
              },
            },
          },
        }
      : {}),
    responses: { "200": { description: method.returns }, default: failure },
  };
}

export const externalAppsOpenApi = {
  tag: {
    name: "External apps",
    description: `Lets another project talk to one Assistant or Agent through the OpenAI Responses, Conversations and Files APIs. Create the app and its key in the console, then point any OpenAI SDK at \`${EXTERNAL_API_PATH}\`. Call it from your server only. On the same app you can also enable an optional zero-backend website widget (\`/embed/widget.js\` + \`/embed/apps/<publicId>\`) guarded by a \`CSP frame-ancestors\` origin allowlist, HMAC-signed anonymous visitor tokens (\`/api/embed/apps/<publicId>/*\`), and per-visitor quotas.`,
  },
  securitySchemes: {
    externalAppKey: {
      type: "http",
      scheme: "bearer",
      description: "An external app key (tp_app_…).",
    },
  },
  schemas: {
    ExternalAppError: {
      type: "object",
      required: ["error"],
      properties: {
        error: {
          type: "object",
          required: ["message", "type", "param", "code"],
          properties: {
            message: string,
            type: string,
            param: { type: ["string", "null"] },
            code: string,
          },
        },
      },
    },
  },
  paths: Object.fromEntries(
    Object.entries(paths).map(([path, methods]) => [
      `${EXTERNAL_API_PATH}${path}`,
      Object.fromEntries(
        Object.entries(methods).map(([name, method]) => [
          name,
          operation(path, method),
        ]),
      ),
    ]),
  ),
};
