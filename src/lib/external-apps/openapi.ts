const errorSchema = { $ref: "#/components/schemas/ExternalAppError" };
const json = (description: string, schema: object) => ({
  description,
  content: { "application/json": { schema } },
});
const failure = (description: string) => json(description, errorSchema);

const endUser = {
  name: "X-ToolPlane-End-User",
  in: "header",
  required: true,
  description:
    "Your stable ID for the signed-in end user. Set it on your server from your own session, never from browser input.",
  schema: { type: "string", maxLength: 200 },
};
const conversationId = {
  name: "conversationId",
  in: "path",
  required: true,
  schema: { type: "string" },
};
const turnId = {
  name: "turnId",
  in: "path",
  required: true,
  schema: { type: "string" },
};
const operation = {
  tags: ["External apps"],
  security: [{ externalAppKey: [] }],
};
const common = {
  "401": failure("The key is invalid, revoked, or was sent by a browser."),
  "403": failure("The app is disabled."),
  "429": failure("A request, message or concurrency limit was reached."),
};
const eventStream = {
  description:
    "Server-sent events. `started` carries conversation_id and turn_id. `text` means: keep the first `offset` characters of the reply, then append `text`. `tool` reports a tool's name and status. `completed` is always last and carries the final status, text and error. A stream that ends without `completed` was interrupted: reopen it from the events endpoint.",
  content: { "text/event-stream": { schema: { type: "string" } } },
};
const base = "/api/v1/external";

export const externalAppsOpenApi = {
  tag: {
    name: "External apps",
    description:
      "Lets another project talk to one Assistant or Agent. Create the app and its key in the console; the key selects the target. Call this API from your server only.",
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
          required: ["code", "message"],
          properties: {
            code: { type: "string" },
            message: { type: "string" },
          },
        },
      },
    },
    ExternalAppTurnResult: {
      type: "object",
      required: ["conversation_id", "turn_id", "status"],
      properties: {
        conversation_id: { type: "string" },
        turn_id: { type: "string" },
        status: {
          type: "string",
          enum: [
            "running",
            "completed",
            "failed",
            "cancelled",
            "input_required",
          ],
        },
        text: { type: "string" },
        error: {
          type: "object",
          properties: {
            code: { type: "string" },
            message: { type: "string" },
          },
        },
      },
    },
  },
  paths: {
    [base]: {
      get: {
        ...operation,
        summary: "Read the app and its MCP identity needs",
        description:
          "`identity: user` marks a connection that needs a token for each end user in `mcp_tokens`.",
        responses: {
          "200": json("The app.", {
            type: "object",
            properties: {
              id: { type: "string" },
              name: { type: "string" },
              target: { type: "string", enum: ["assistant", "agent"] },
              mcp: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    name: { type: "string" },
                    identity: {
                      type: "string",
                      enum: ["shared", "user", "anonymous", "refused"],
                    },
                  },
                },
              },
            },
          }),
          ...common,
        },
      },
    },
    [`${base}/conversations`]: {
      get: {
        ...operation,
        summary: "List the end user's conversations",
        parameters: [endUser],
        responses: {
          "200": json("The 50 most recent conversations.", { type: "object" }),
          ...common,
        },
      },
      post: {
        ...operation,
        summary: "Start a conversation",
        parameters: [endUser],
        responses: {
          "201": json("The conversation ID.", { type: "object" }),
          "409": failure("The Assistant or Agent cannot run now."),
          ...common,
        },
      },
    },
    [`${base}/conversations/{conversationId}`]: {
      get: {
        ...operation,
        summary: "Read messages and the running turn",
        parameters: [endUser, conversationId],
        responses: {
          "200": json(
            "Messages in order. `active_turn_id` is set while a turn runs.",
            { type: "object" },
          ),
          "404": failure("Not a conversation of this end user."),
          ...common,
        },
      },
      delete: {
        ...operation,
        summary: "Delete a conversation",
        parameters: [endUser, conversationId],
        responses: {
          "204": { description: "Deleted." },
          "404": failure("Not a conversation of this end user."),
          "409": failure("A turn is still running."),
          ...common,
        },
      },
    },
    [`${base}/conversations/{conversationId}/turns`]: {
      post: {
        ...operation,
        summary: "Send a message",
        description:
          "Streams the reply. Disconnecting does not stop the turn. Repeating a request with the same idempotency key follows the same turn.",
        parameters: [endUser, conversationId],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                additionalProperties: false,
                required: ["input", "idempotency_key"],
                properties: {
                  input: { type: "string", maxLength: 20_000 },
                  idempotency_key: { type: "string", maxLength: 200 },
                  mcp_tokens: {
                    type: "object",
                    description:
                      "Bearer tokens of this end user, by MCP connection ID. Kept in memory for this turn only.",
                    additionalProperties: { type: "string" },
                  },
                  stream: {
                    type: "boolean",
                    default: true,
                    description: "False waits and returns one JSON result.",
                  },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            ...eventStream,
            content: {
              ...eventStream.content,
              "application/json": {
                schema: { $ref: "#/components/schemas/ExternalAppTurnResult" },
              },
            },
          },
          "400": failure("Invalid input, or an MCP token is missing."),
          "402": failure("The Agent's monthly budget is used up."),
          "404": failure("Not a conversation of this end user."),
          "409": failure(
            "The conversation is busy, the target cannot run, or the key was reused with another message.",
          ),
          ...common,
        },
      },
    },
    [`${base}/conversations/{conversationId}/turns/{turnId}/events`]: {
      get: {
        ...operation,
        summary: "Reopen a turn's stream",
        description: "Replays the turn from its start, then follows it live.",
        parameters: [endUser, conversationId, turnId],
        responses: {
          "200": eventStream,
          "404": failure("Not a turn of this conversation."),
          ...common,
        },
      },
    },
    [`${base}/conversations/{conversationId}/turns/{turnId}/cancel`]: {
      post: {
        ...operation,
        summary: "Stop a running turn",
        parameters: [endUser, conversationId, turnId],
        responses: {
          "200": json("Whether a running turn was asked to stop.", {
            type: "object",
            properties: { cancel_requested: { type: "boolean" } },
          }),
          "404": failure("Not a turn of this conversation."),
          ...common,
        },
      },
    },
  },
};
