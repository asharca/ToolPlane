import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { pipeline } from "node:stream/promises";

const endpoints = {
  "openai-completions": "/chat/completions",
  "openai-responses": "/responses",
  "anthropic-messages": "/v1/messages",
};

async function readJson(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("Payload too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function json(res, status, data) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}

// No pass-through of a CLI's headers, destinations, or arbitrary provider paths.
// The bearer grant lives only in the parent and dies with this turn's listener.
async function modelRequest(req, res, path, options, signal) {
  const { api, modelId, apiKey, baseUrl } = options;
  const count =
    api === "anthropic-messages" && path === "/v1/messages/count_tokens";
  if (path !== endpoints[api] && !count) return res.writeHead(404).end();
  const body = await readJson(req, 32 * 1024 * 1024);
  if (body.model !== modelId) return res.writeHead(403).end();
  const headers = {
    authorization: `Bearer ${apiKey}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  for (const key of ["anthropic-version", "anthropic-beta", "openai-beta"]) {
    if (req.headers[key]) headers[key] = req.headers[key];
  }
  const upstream = await fetch(`${baseUrl.replace(/\/+$/, "")}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
    redirect: "error",
  });
  if (!upstream.ok || !upstream.body) {
    await upstream.body?.cancel();
    return json(res, upstream.ok ? 502 : upstream.status, {
      error: { message: "Model request failed" },
    });
  }
  res.writeHead(upstream.status, {
    "content-type": upstream.headers.get("content-type") ?? "application/json",
  });
  await pipeline(upstream.body, res, { signal });
}

const failure = (text) => ({
  isError: true,
  content: [{ type: "text", text }],
});

async function callTool(tool, args, requestPermission, signal) {
  if (!tool || !args || typeof args !== "object" || Array.isArray(args))
    return failure("Invalid tool call");
  const toolCallId = randomUUID();
  const options = [
    { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
    { optionId: "reject_once", name: "Deny", kind: "reject_once" },
  ];
  try {
    const decision = await requestPermission({
      source: "mcp",
      title: tool.name,
      toolCall: { toolCallId, title: tool.name, rawInput: args },
      options,
    });
    if (decision !== "allow_once" || signal.aborted)
      return failure("TOOL_APPROVAL_DENIED");
    const result = await tool.execute(toolCallId, args, signal);
    return { content: result.content, isError: result.isError === true };
  } catch {
    return failure("MCP tool call failed");
  }
}

// Stateless Streamable HTTP. MCP never receives the model grant. Each wire
// name maps to one approved Pi definition, including its original deployment.
async function mcpRequest(req, res, catalog, options, signal) {
  const rpc = await readJson(req, 1024 * 1024);
  const { id, method, params } = rpc;
  if (rpc.jsonrpc !== "2.0" || typeof method !== "string")
    return res.writeHead(400).end();
  if (id === undefined) return res.writeHead(202).end();
  const reply = { jsonrpc: "2.0", id };
  switch (method) {
    case "initialize":
      reply.result = {
        protocolVersion: ["2025-11-25", "2025-06-18", "2025-03-26"].includes(
          params?.protocolVersion,
        )
          ? params.protocolVersion
          : "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "toolplane", version: "1.0.0" },
      };
      break;
    case "ping":
      reply.result = {};
      break;
    case "tools/list":
      reply.result = {
        tools: Array.from(catalog, ([name, tool]) => ({
          name,
          description: tool.description,
          inputSchema: tool.parameters,
        })),
      };
      break;
    case "tools/call":
      reply.result = await callTool(
        catalog.get(params?.name),
        params?.arguments ?? {},
        options.requestPermission,
        signal,
      );
      break;
    default:
      reply.error = { code: -32601, message: "Unknown MCP method" };
  }
  json(res, 200, reply);
}

export async function startAcpGateway(options) {
  const { tools, engine, signal } = options;
  const catalog = new Map();
  for (const [index, tool] of tools.entries()) {
    // Leave room for the adapter's own mcp__toolplane__ prefix.
    const name = `t${index}_${tool.name.replace(/[^\w-]/g, "_")}`.slice(0, 46);
    catalog.set(name, tool);
  }
  const shutdown = new AbortController();
  const lifetime = AbortSignal.any([signal, shutdown.signal]);
  const modelPath = `/${randomUUID()}`;
  const mcpPath = `/${randomUUID()}/mcp`;
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") return res.writeHead(405).end();
    if (req.headers.origin || req.headers.host !== address || lifetime.aborted)
      return res.writeHead(403).end();
    const disconnected = new AbortController();
    res.once("close", () => disconnected.abort());
    const active = AbortSignal.any([lifetime, disconnected.signal]);
    const path = req.url.split("?", 1)[0];
    try {
      if (path === mcpPath && catalog.size)
        await mcpRequest(req, res, catalog, options, active);
      else if (engine !== "antigravity" && path.startsWith(`${modelPath}/`))
        await modelRequest(
          req,
          res,
          path.slice(modelPath.length),
          options,
          active,
        );
      else res.writeHead(404).end();
    } catch {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = `127.0.0.1:${server.address().port}`;
  return {
    modelUrl: `http://${address}${modelPath}`,
    mcpServers: catalog.size
      ? [
          {
            type: "http",
            name: "toolplane",
            url: `http://${address}${mcpPath}`,
            headers: [],
          },
        ]
      : [],
    close() {
      shutdown.abort();
      server.close();
      server.closeAllConnections();
    },
  };
}
