// @vitest-environment node
import { once } from "node:events";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it } from "vitest";
import { startAcpGateway } from "../../scripts/acp-mcp.mjs";
import { runAcpSession } from "../../scripts/acp-session.mjs";

it("checks each MCP tool call and discards an approval arriving after cancellation", async () => {
  const controller = new AbortController();
  const approved = new Set<string>();
  const executed: string[] = [];
  const gateway = await startAcpGateway({
    signal: controller.signal,
    engine: "codex",
    async requestPermission({
      toolCall,
    }: {
      toolCall: { title: string; toolCallId: string; rawInput: { n: number } };
    }) {
      if (toolCall.title !== "mcp__s1_t1__double") return null;
      if (toolCall.rawInput.n === 0) return "reject_once";
      if (toolCall.rawInput.n === 1) controller.abort();
      approved.add(toolCall.toolCallId);
      return "allow_once";
    },
    tools: [
      {
        name: "mcp__s1_t1__double",
        parameters: {
          type: "object",
          properties: { n: { type: "number" } },
          required: ["n"],
        },
        async execute(id: string, { n }: { n: number }) {
          executed.push(id);
          return { content: [{ type: "text", text: String(n * 2) }] };
        },
      },
    ],
  });
  const client = new Client({ name: "test", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(gateway.mcpServers[0].url)),
    );
    const { tools } = await client.listTools();
    const call = (n: number, name = tools[0].name) =>
      client.callTool({ name, arguments: { n } });
    expect(await call(3, "unrelated")).toMatchObject({ isError: true });
    expect(await call(0)).toMatchObject({ isError: true });
    expect(await call(21)).toMatchObject({
      content: [{ type: "text", text: "42" }],
    });
    expect(await call(1)).toMatchObject({ isError: true });
    expect(executed).toHaveLength(1);
    expect(approved.has(executed[0])).toBe(true);
  } finally {
    await client.close();
    gateway.close();
  }
});

it("limits the CLI to the pinned model and endpoint and keeps its grant out of MCP and errors", async () => {
  const calls: unknown[] = [];
  const upstream = createServer((req, res) => {
    calls.push([req.url, req.headers.authorization, req.headers.cookie]);
    res.writeHead(401).end("sensitive-upstream-message");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("Not TCP");
  const gateway = await startAcpGateway({
    signal: new AbortController().signal,
    engine: "codex",
    api: "openai-responses",
    modelId: "approved",
    apiKey: "turn-grant",
    baseUrl: `http://127.0.0.1:${address.port}/provider`,
    tools: [{ name: "example" }],
  });
  const post = (path: string, model: string) =>
    fetch(`${gateway.modelUrl}/${path}`, {
      method: "POST",
      headers: { authorization: "Bearer forged", cookie: "private=value" },
      body: JSON.stringify({ model }),
    });
  try {
    expect(JSON.stringify(gateway)).not.toContain("turn-grant");
    expect((await post("other", "approved")).status).toBe(404);
    expect((await post("responses", "different")).status).toBe(403);
    const response = await post("responses", "approved");
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain("sensitive-upstream-message");
    expect(calls).toEqual([
      ["/provider/responses", "Bearer turn-grant", undefined],
    ]);
  } finally {
    gateway.close();
    upstream.close();
  }
});

it("rejects missing approval authority and incompatible credentials before starting an adapter", async () => {
  const options = {
    engine: "claude-code",
    cwd: "/workspace",
    stateDir: "/workspace/.toolplane",
    version: "1.0.0",
    signal: new AbortController().signal,
    api: "openai-responses",
  };
  await expect(runAcpSession(options)).rejects.toMatchObject({
    code: "PI_ACP_PERMISSION_REQUIRED",
  });
  await expect(
    runAcpSession({ ...options, requestPermission: async () => null }),
  ).rejects.toMatchObject({ code: "PI_ACP_MODEL_UNAVAILABLE" });
});
