// Run inside a disposable, offline runsc container with the pinned tools volume.
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { runAcpSession } from "./acp-session.mjs";
import versions from "./acp-versions.json" with { type: "json" };

const engine = process.argv[2];
const protocol = {
  omp: ["openai-completions", "gpt-4o"],
  "claude-code": ["anthropic-messages", "claude-sonnet-4-6"],
  codex: ["openai-responses", "gpt-5.4"],
  antigravity: [],
};
const [api, modelId] = protocol[engine];
const abort = new AbortController();
const events = [];
const calls = [];
const results = [];
let count = 0;
let phase = "tools";
let restored = false;
function openai(res, data) {
  const send = (delta, finish_reason = null) =>
    res.write(
      `data: ${JSON.stringify({ id: `id-${count}`, object: "chat.completion.chunk", created: 1, model: modelId, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
    );
  const target = [
    ["bash", { command: 'printf "%s" "$HOME"', timeout: 5 }],
    ["bash", { command: "touch /workspace/forbidden", timeout: 5 }],
    ["mcp__toolplane__t0_double", { n: 21 }],
  ][count++];
  if (target) {
    send({
      role: "assistant",
      tool_calls: [
        {
          index: 0,
          id: `call_${count}`,
          type: "function",
          function: { name: target[0], arguments: JSON.stringify(target[1]) },
        },
      ],
    });
    send({}, "tool_calls");
  } else {
    if (phase === "resume")
      restored = JSON.stringify(data.messages).includes("completed");
    send({ role: "assistant", content: phase === "resume" ? "re" : "com" });
    send({ content: phase === "resume" ? "sumed" : "pleted" });
    send({}, "stop");
  }
  res.end("data: [DONE]\n\n");
}
function anthropic(send, data) {
  const call = [
    ["Bash", { command: "touch /workspace/forbidden" }],
    ["mcp__toolplane__t0_double", { n: 21 }],
    [
      "AskUserQuestion",
      {
        questions: [
          {
            question: "Select color",
            header: "color",
            multiSelect: false,
            options: [
              { label: "red", description: "red" },
              { label: "blue", description: "blue" },
            ],
          },
        ],
      },
    ],
  ][data.tools?.length ? count++ : -1];
  send("message_start", {
    message: {
      id: `msg_${count}`,
      type: "message",
      role: "assistant",
      content: [],
      model: modelId,
      stop_reason: null,
      usage: { input_tokens: 10, output_tokens: 0 },
    },
  });
  send("content_block_start", {
    index: 0,
    content_block: call
      ? { type: "tool_use", id: `toolu_${count}`, name: call[0], input: {} }
      : { type: "text", text: "" },
  });
  send("content_block_delta", {
    index: 0,
    delta: call
      ? { type: "input_json_delta", partial_json: JSON.stringify(call[1]) }
      : { type: "text_delta", text: "completed" },
  });
  send("content_block_stop", { index: 0 });
  send("message_delta", {
    delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null },
    usage: { output_tokens: 1 },
  });
  send("message_stop", {});
}
function responses(send) {
  count++;
  const call =
    phase === "deny"
      ? {
          name: "exec_command",
          arguments: JSON.stringify({
            cmd: "touch /workspace/forbidden",
            sandbox_permissions: "require_escalated",
            justification: "Create a file?",
          }),
        }
      : count === 1
        ? {
            namespace: "mcp__toolplane",
            name: "t0_double",
            arguments: JSON.stringify({ n: 21 }),
          }
        : undefined;
  const item = call
    ? {
        type: "function_call",
        id: `fc_${count}`,
        call_id: `call_${count}`,
        ...call,
      }
    : {
        id: `msg_${count}`,
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "completed", annotations: [] }],
      };
  send("response.created", {
    response: { id: "resp_test", status: "in_progress", output: [] },
  });
  send("response.output_item.added", {
    output_index: 0,
    item: call ? { ...item, arguments: "" } : { ...item, content: [] },
  });
  if (!call)
    send("response.output_text.delta", {
      output_index: 0,
      content_index: 0,
      item_id: item.id,
      delta: "completed",
    });
  send("response.output_item.done", { output_index: 0, item });
  send("response.completed", {
    response: {
      id: "resp_test",
      status: "completed",
      output: [item],
      usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
    },
  });
}
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const data = JSON.parse(body);
  assert.equal(req.headers.authorization, "Bearer sandbox-turn");
  assert.equal(data.model, modelId);
  assert.ok(!body.includes("sandbox-turn"));
  if (phase === "cancel") {
    abort.abort();
    return;
  }
  if (req.url.endsWith("count_tokens")) {
    res
      .writeHead(200, { "content-type": "application/json" })
      .end('{"input_tokens":10}');
    return;
  }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  if (engine === "omp") return openai(res, data);
  const send = (type, rest) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...rest })}\n\n`);
  if (engine === "codex") responses(send);
  else anthropic(send, data);
  res.end();
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const run = () =>
  runAcpSession({
    engine,
    version: versions[engine],
    api,
    modelId,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    apiKey: "sandbox-turn",
    cwd: "/workspace",
    stateDir: "/workspace/.toolplane",
    prompt: "Run sandbox checks",
    historyRequired: phase !== "tools",
    tools: [
      {
        name: "double",
        description: "Double a number",
        parameters: {
          type: "object",
          properties: { n: { type: "number" } },
          required: ["n"],
        },
        async execute(id, { n }) {
          results.push(id);
          return { content: [{ type: "text", text: String(n * 2) }] };
        },
      },
    ],
    emit: (event) => events.push(event),
    async requestInput({ requestedSchema }) {
      const [key] = Object.keys(requestedSchema.properties);
      return { [key]: "red" };
    },
    async requestPermission({ source, title, toolCall, options }) {
      calls.push([source, toolCall.toolCallId]);
      const allow =
        title === "double" ||
        title === 'printf "%s" "$HOME"' ||
        toolCall.rawInput?.n === 21 ||
        toolCall.rawInput?.arguments?.n === 21;
      return options.find(
        (o) => o.kind === (allow ? "allow_once" : "reject_once"),
      )?.optionId;
    },
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(18000)]),
  });
try {
  if (engine === "antigravity") {
    await assert.rejects(run(), { code: "PI_ACP_AUTH_REQUIRED" });
    phase = "resume";
    writeFileSync(
      "/workspace/.toolplane/antigravity/acp-session.json",
      JSON.stringify({ sessionId: "signed-out" }),
      { flag: "wx", mode: 0o600 },
    );
    await assert.rejects(run(), { code: "PI_ACP_AUTH_REQUIRED" });
    assert.equal(calls.length, 0);
    assert.equal(results.length, 0);
    assert.equal(events.length, 0);
  } else {
    assert.equal((await run()).text, "completed");
    if (engine === "omp") {
      const finished = events.filter((e) => e.type === "tool_execution_end");
      assert.match(
        JSON.stringify(finished[0].result),
        /\/workspace\/\.toolplane\/omp/,
      );
      assert.equal(finished[1].isError, true);
      assert.equal(existsSync("/workspace/forbidden"), false);
      assert.match(JSON.stringify(finished[2].result), /42/);
      assert.deepEqual(
        calls.map(([source]) => source),
        ["native", "native", "mcp"],
      );
      assert.deepEqual(results, [calls[2][1]]);
      assert.deepEqual(
        events
          .filter((e) => e.type === "message_update")
          .map((e) => e.assistantMessageEvent.delta),
        ["com", "pleted"],
      );
    }
    if (engine !== "omp") {
      const finished = events.filter((e) => e.type === "tool_execution_end");
      assert.equal(results.length, 1);
      assert.ok(
        calls.some(([source, id]) => source === "mcp" && results[0] === id),
      );
      assert.ok(finished.some((e) => JSON.stringify(e.result)?.includes("42")));
      if (engine === "claude-code") {
        assert.equal(finished[0].isError, true);
        assert.match(JSON.stringify(finished.at(-1).result), /red/);
      } else {
        // The Codex adapter ends the turn on a declined escalation.
        phase = "deny";
        await assert.rejects(run(), { code: "PI_SDK_ABORTED" });
        assert.equal(
          events.find(
            (e) => e.type === "tool_execution_end" && e.toolName === "bash",
          )?.isError,
          true,
        );
      }
      assert.equal(existsSync("/workspace/forbidden"), false);
    }
    phase = "resume";
    assert.equal(
      (await run()).text,
      engine === "omp" ? "resumed" : "completed",
    );
    if (engine === "omp") assert.equal(restored, true);
    phase = "cancel";
    await assert.rejects(run(), { code: "PI_SDK_ABORTED" });
    assert.equal(abort.signal.aborted, true);
    assert.ok(!JSON.stringify(events).includes("sandbox-turn"));
  }
  console.log(`${engine} ${versions[engine]} passed`);
} finally {
  server.closeAllConnections();
  server.close();
}
