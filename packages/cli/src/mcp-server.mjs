import { createInterface } from "node:readline";
import { ToolPlaneCliError } from "./client.mjs";

const PROTOCOL_VERSION = "2025-06-18";

const MCP_TOOLS = [
  {
    name: "tp_workspaces",
    description:
      "List all ToolPlane workspaces accessible with the configured personal API token.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "tp_catalog",
    description:
      "List all available ToolPlane workspace control actions and their exact JSON input schemas. Optionally filter by domain (workspace, agents, providers, mcp, plugins, skills, sandboxes, knowledge, assistants, logs).",
    inputSchema: {
      type: "object",
      properties: {
        workspace: {
          type: "string",
          description: "Optional workspace slug override.",
        },
        domain: {
          type: "string",
          description: "Optional domain filter.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "tp_resources",
    description:
      "List all attachable workspace resources (providers, MCP deployments, skills, toolkits, external sandboxes, knowledge bases, Pi packages). Never exposes secrets.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: {
          type: "string",
          description: "Optional workspace slug override.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "tp_execute",
    description:
      "Execute any ToolPlane workspace control action (create/update/publish/rollback agents, configure providers/MCP/plugins/skills/sandboxes/knowledge/triggers/channels/assistants, inspect logs). Call tp_catalog first to check exact action names and schemas.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          description:
            "Control action name, e.g. 'agents.create', 'agents.revisions.publish', 'providers.create'.",
        },
        input: {
          type: "object",
          description: "Action input payload matching its schema.",
        },
        workspace: {
          type: "string",
          description: "Optional workspace slug override.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
];

function writeMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function rpcSuccess(id, result) {
  writeMessage({ jsonrpc: "2.0", id, result });
}

function rpcError(id, code, message) {
  writeMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

function toolOk(id, value) {
  rpcSuccess(id, {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    isError: false,
  });
}

function toolErr(id, error) {
  const payload =
    error instanceof ToolPlaneCliError
      ? {
          error: error.code,
          message: error.message,
          ...(error.status ? { status: error.status } : {}),
          ...(error.details !== undefined ? { details: error.details } : {}),
        }
      : {
          error: "internal_error",
          message: error instanceof Error ? error.message : String(error),
        };
  rpcSuccess(id, {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError: true,
  });
}

async function handleToolCall(client, name, args) {
  const safeArgs = args && typeof args === "object" ? args : {};
  switch (name) {
    case "tp_workspaces":
      return client.listWorkspaces();
    case "tp_catalog":
      return client.getCatalog(safeArgs.domain, safeArgs.workspace);
    case "tp_resources": {
      const res = await client.execute(
        "workspace.resources",
        {},
        safeArgs.workspace,
      );
      return res?.result ?? res;
    }
    case "tp_execute": {
      if (typeof safeArgs.action !== "string" || !safeArgs.action.trim()) {
        throw new ToolPlaneCliError("action is required.", {
          code: "invalid_arguments",
        });
      }
      const res = await client.execute(
        safeArgs.action.trim(),
        safeArgs.input ?? {},
        safeArgs.workspace,
      );
      return res?.result ?? res;
    }
    default:
      throw new ToolPlaneCliError(`Unknown tool: ${name}`, {
        code: "unknown_tool",
      });
  }
}

export async function runStdioMcpServer(client) {
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Number.POSITIVE_INFINITY,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      rpcError(null, -32700, "Parse error");
      continue;
    }
    if (!req || typeof req !== "object" || req.jsonrpc !== "2.0") {
      rpcError(req?.id ?? null, -32600, "Invalid request");
      continue;
    }
    const { id, method, params } = req;
    if (method === "notifications/initialized" || method === "initialized") {
      continue;
    }
    if (id === undefined) continue;

    if (method === "initialize") {
      rpcSuccess(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "toolplane-cli-mcp", version: "0.1.0" },
        instructions:
          "Use tp_workspaces and tp_catalog to discover workspaces and all control actions, then tp_execute to create/configure/publish agents and manage all ToolPlane resources.",
      });
    } else if (method === "ping") {
      rpcSuccess(id, {});
    } else if (method === "tools/list") {
      rpcSuccess(id, { tools: MCP_TOOLS });
    } else if (method === "tools/call") {
      try {
        const result = await handleToolCall(
          client,
          params?.name,
          params?.arguments,
        );
        toolOk(id, result);
      } catch (error) {
        toolErr(id, error);
      }
    } else {
      rpcError(id, -32601, `Method not found: ${method}`);
    }
  }
}
