import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startAcpGateway } from "./acp-mcp.mjs";

const ROOT = "/opt/toolplane/acp";
const BIN = `${ROOT}/bin`;
const launch = new Map([
  ["omp", ["omp", "acp"]],
  ["claude-code", ["claude-agent-acp"]],
  ["codex", ["codex-acp"]],
  [
    "antigravity",
    ["agy", "acp", "--process-per-session", "--disable-telemetry"],
  ],
]);
const supported = {
  omp: ["openai-completions", "openai-responses", "anthropic-messages"],
  "claude-code": ["anthropic-messages"],
  codex: ["openai-responses"],
};
const failure = (code, reason) =>
  Object.assign(new Error(code), { code, reason });
const protocolError = () => failure("PI_ACP_PROTOCOL_ERROR");
const aborted = () => failure("PI_SDK_ABORTED");

async function privateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if ((await realpath(path)) !== resolve(path))
    throw failure("PI_ACP_UNAVAILABLE");
}

async function save(path, value) {
  const tmp = `${path}.${randomUUID()}`;
  await writeFile(tmp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  await rename(tmp, path);
}

async function agentEnvironment({ engine, modelId, api }, home, modelUrl) {
  // Do not inherit Node IPC, parent HOME, extensions, user tokens or proxy env.
  const env = {
    HOME: home,
    PATH: `${BIN}:/usr/local/bin:/usr/bin:/bin`,
    LANG: "C.UTF-8",
    SHELL: "/bin/bash",
    NO_BROWSER: "1",
    NO_COLOR: "1",
  };
  if (engine === "antigravity") return env;
  // Local-only adapter credential. The real bearer never enters the CLI.
  const localKey = randomUUID();
  if (engine === "omp") {
    env.PI_CODING_AGENT_DIR = join(home, ".omp/agent");
    env.ACP_LOCAL_KEY = localKey;
    await privateDirectory(env.PI_CODING_AGENT_DIR);
    await save(join(env.PI_CODING_AGENT_DIR, "models.yml"), {
      providers: {
        toolplane: {
          api,
          baseUrl: modelUrl,
          apiKey: "ACP_LOCAL_KEY",
          authHeader: true,
          models: [{ id: modelId, name: modelId }],
        },
      },
    });
  } else if (engine === "codex") {
    env.CODEX_HOME = join(home, ".codex");
    await privateDirectory(env.CODEX_HOME);
    env.CODEX_PATH = `${BIN}/codex`;
    env.ACP_LOCAL_KEY = localKey;
    env.MODEL_PROVIDER = "toolplane";
    env.INITIAL_AGENT_MODE = "read-only";
    env.CODEX_CONFIG = JSON.stringify({
      model: modelId,
      model_provider: "toolplane",
      model_providers: {
        toolplane: {
          name: "ToolPlane",
          wire_api: "responses",
          base_url: modelUrl,
          env_key: "ACP_LOCAL_KEY",
        },
      },
      approval_policy: "on-request",
      sandbox_mode: "read-only",
    });
  } else {
    env.ANTHROPIC_BASE_URL = modelUrl;
    env.ANTHROPIC_API_KEY = localKey;
    env.ANTHROPIC_MODEL = modelId;
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = modelId;
    env.ANTHROPIC_DEFAULT_SONNET_MODEL = modelId;
    env.ANTHROPIC_DEFAULT_OPUS_MODEL = modelId;
    env.CLAUDE_CODE_EXECUTABLE = `${BIN}/claude`;
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    env.DISABLE_AUTOUPDATER = "1";
  }
  return env;
}

function rpcFailure(error, method) {
  if (error.code === -32000) return failure("PI_ACP_AUTH_REQUIRED");
  if (
    error.code === -32002 ||
    ["session/load", "session/resume"].includes(method)
  )
    return failure("PI_ACP_SESSION_MISSING");
  if (method === "session/set_config_option" || method === "session/set_model")
    return failure("PI_ACP_MODEL_UNAVAILABLE");
  if (method === "session/prompt") return failure("PI_SDK_MODEL_FAILED");
  return protocolError();
}

// The adapter and all its descendants run in the conversation sandbox. No
// shell, caller-supplied executable, host filesystem or terminal transport.
function connect(command, cwd, env, onMessage, signal) {
  const [name, ...args] = command;
  const child = spawn(`${BIN}/${name}`, args, {
    cwd,
    env,
    detached: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  let sequence = 0;
  let sessionId;
  let closed;
  const pending = new Map();
  const send = (message) => {
    if (!closed)
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  function stop(error) {
    if (closed) return;
    closed = error;
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
    child.stdin.end();
  }
  function abort() {
    if (sessionId) send({ method: "session/cancel", params: { sessionId } });
    stop(aborted());
  }
  const exited = new Promise((done) => child.once("close", done));
  const unavailable = () => stop(failure("PI_ACP_UNAVAILABLE"));
  child.once("error", unavailable);
  child.once("close", unavailable);
  child.stdin.on("error", unavailable);
  child.stdout.on("error", unavailable);
  signal.addEventListener("abort", abort, { once: true });
  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    if (closed) return;
    buffer += chunk;
    if (buffer.length > 16 * 1024 * 1024) return stop(protocolError());
    try {
      for (;;) {
        const end = buffer.indexOf("\n");
        if (end < 0) break;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        if (message.jsonrpc !== "2.0") throw protocolError();
        if (message.method) {
          const reply = onMessage(message);
          if (message.id !== undefined) {
            Promise.resolve(reply).then(
              (result) => send({ id: message.id, result }),
              () =>
                send({
                  id: message.id,
                  error: { code: -32601, message: "Unsupported request" },
                }),
            );
          }
          continue;
        }
        const entry = pending.get(message.id);
        if (!entry) continue;
        pending.delete(message.id);
        if (message.error)
          entry.reject(rpcFailure(message.error, entry.method));
        else entry.resolve(message.result);
      }
    } catch {
      stop(protocolError());
    }
  });
  return {
    async request(method, params) {
      if (closed) throw closed;
      if (signal.aborted) throw aborted();
      const id = ++sequence;
      const prompt = method === "session/prompt";
      if (prompt) sessionId = params.sessionId;
      const timer = prompt
        ? null
        : setTimeout(() => stop(failure("PI_ACP_TIMEOUT")), 30_000);
      try {
        return await new Promise((resolve, reject) => {
          pending.set(id, { method, resolve, reject });
          send({ id, method, params });
        });
      } finally {
        clearTimeout(timer);
      }
    },
    async dispose() {
      signal.removeEventListener("abort", abort);
      stop(aborted());
      if (!child.pid) return;
      await Promise.race([exited, delay(350, undefined, { ref: false })]);
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
      await exited;
    },
  };
}

async function permission(
  { toolCall, options },
  { signal, requestPermission },
) {
  const cancelled = { outcome: { outcome: "cancelled" } };
  if (!toolCall?.toolCallId || !Array.isArray(options)) return cancelled;
  const once = options.filter(
    ({ kind }) => kind === "allow_once" || kind === "reject_once",
  );
  if (signal.aborted || !once.some((opt) => opt.kind === "allow_once"))
    return cancelled;
  try {
    const optionId = await requestPermission({
      source: "native",
      title: toolCall.title ?? toolCall.kind,
      toolCall,
      options: once,
    });
    if (!signal.aborted && once.some((opt) => opt.optionId === optionId))
      return { outcome: { outcome: "selected", optionId } };
  } catch {
    // A failed or expired approval never grants a tool or aborts a turn.
  }
  return cancelled;
}

async function elicit(params, { signal, requestInput }) {
  if (params.mode !== "form" || !requestInput || signal.aborted)
    return { action: "decline" };
  const content = await requestInput({
    message: params.message,
    requestedSchema: params.requestedSchema,
  });
  return content && !signal.aborted
    ? { action: "accept", content }
    : { action: "cancel" };
}

function diffContent(content) {
  const chunks = [];
  for (const item of content ?? []) {
    if (
      item.type !== "diff" ||
      typeof item.path !== "string" ||
      typeof item.newText !== "string"
    )
      continue;
    const old = item.oldText == null ? [] : item.oldText.split("\n");
    const next = item.newText.split("\n");
    let start = 0;
    while (start < old.length && old[start] === next[start]) start++;
    let before = old.length;
    let after = next.length;
    while (
      before > start &&
      after > start &&
      old[before - 1] === next[after - 1]
    ) {
      before--;
      after--;
    }
    if (start === before && start === after) continue;
    chunks.push(
      `--- ${item.path}`,
      `+++ ${item.path}`,
      `@@ -${start + 1},${before - start} +${start + 1},${after - start} @@`,
    );
    for (let i = start; i < before; i++) chunks.push(`-${old[i]}`);
    for (let i = start; i < after; i++) chunks.push(`+${next[i]}`);
  }
  if (!chunks.length) return {};
  const bytes = Buffer.from(chunks.join("\n"));
  return {
    patch: new TextDecoder().decode(bytes.subarray(0, 65_536), {
      stream: true,
    }),
    truncated: bytes.length > 65_536,
  };
}

function payload(value) {
  const encoded = typeof value === "string" ? value : JSON.stringify(value);
  return encoded?.length > 65_536
    ? `${encoded.slice(0, 65_536)}…[truncated]`
    : value;
}

function turn(options) {
  const { emit } = options;
  const calls = new Map();
  let sessionId;
  let text = "";
  function update(event) {
    const { sessionUpdate, content, toolCallId } = event;
    if (
      sessionUpdate === "agent_message_chunk" ||
      sessionUpdate === "agent_thought_chunk"
    ) {
      if (content?.type !== "text" || typeof content.text !== "string") return;
      const thinking = sessionUpdate === "agent_thought_chunk";
      if (!thinking) text += content.text;
      emit({
        type: "message_update",
        assistantMessageEvent: {
          type: thinking ? "thinking_delta" : "text_delta",
          delta: content.text,
        },
      });
    } else if (
      ["tool_call", "tool_call_update"].includes(sessionUpdate) &&
      toolCallId
    ) {
      let call = calls.get(toolCallId);
      if (!call) {
        const mcp =
          event.rawInput?.server === "toolplane" && event.rawInput.tool;
        const toolName =
          event.name ??
          (mcp ? `mcp__toolplane__${mcp}` : undefined) ??
          { execute: "bash", edit: "edit" }[event.kind] ??
          event.title ??
          event.kind;
        call = { toolName, toolCallId };
        calls.set(toolCallId, call);
        emit({
          type: "tool_execution_start",
          ...call,
          args: payload(event.rawInput ?? { title: event.title }),
        });
      }
      if (event.rawInput != null) call.rawInput = event.rawInput;
      if (event.title) call.title = event.title;
      if (content) {
        const diff = diffContent(content);
        if (diff.patch) call.diff = diff;
        call.result = payload(content);
      }
      if (event.rawOutput != null) call.result = payload(event.rawOutput);
      if (event.status === "completed" || event.status === "failed") {
        calls.delete(toolCallId);
        emit({
          type: "tool_execution_end",
          toolCallId,
          toolName: call.toolName,
          isError: event.status === "failed",
          result: call.result,
          ...call.diff,
        });
      }
    }
  }
  return {
    begin(id) {
      sessionId = id;
      emit({ type: "reply_start" });
    },
    message({ method, params, id }) {
      // session/load may replay all previous updates. Never republish them,
      // answer their questions, or act on another session's permission request.
      if (
        sessionId &&
        params?.sessionId === sessionId &&
        !options.signal.aborted
      ) {
        if (method === "session/update" && id === undefined)
          update(params.update);
        if (id !== undefined && method === "session/request_permission") {
          // Codex may send just the ID here, after announcing the call.
          const call = calls.get(params.toolCall?.toolCallId);
          if (call) {
            params.toolCall.title ??= call.title ?? call.toolName;
            params.toolCall.rawInput ??= call.rawInput;
          }
          return permission(params, options);
        }
        if (id !== undefined && method === "elicitation/create")
          return elicit(params, options);
      }
      if (id !== undefined) return Promise.reject(protocolError());
    },
    result(response) {
      if (response.stopReason === "cancelled" || options.signal.aborted)
        throw aborted();
      if (response.stopReason !== "end_turn" || !text.trim())
        throw failure(
          "PI_SDK_MODEL_FAILED",
          !text.trim() ? "EMPTY_RESPONSE" : undefined,
        );
      const result = { text };
      if (response.usage) {
        const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
        result.usage = {
          inputTokens: count(response.usage.inputTokens),
          outputTokens: count(response.usage.outputTokens),
          cacheReadTokens: count(response.usage.cachedReadTokens),
          cacheWriteTokens: count(response.usage.cachedWriteTokens),
        };
        emit({ type: "usage", ...result.usage });
      }
      return result;
    },
  };
}

async function selectModel(rpc, session, sessionId, { engine, modelId }) {
  const config = session.configOptions?.find(
    (item) => item.category === "model" || item.id === "model",
  );
  if (engine === "antigravity" && !modelId) return config?.currentValue;
  const value = engine === "omp" ? `toolplane/${modelId}` : modelId;
  if (config) {
    if (config.currentValue === value) return value;
    const choices = config.options.flatMap((group) => group.options ?? [group]);
    if (choices.some((choice) => choice.value === value)) {
      await rpc.request("session/set_config_option", {
        sessionId,
        configId: config.id,
        value,
      });
      return value;
    }
  } else if (
    session.models?.availableModels?.some((model) => model.modelId === value)
  ) {
    await rpc.request("session/set_model", { sessionId, modelId: value });
    return value;
  }
  // Codex/Claude custom gateway models need not be in the vendor catalog.
  // Their reviewed launch config pins the ID and our proxy checks every request.
  if (engine === "omp" || engine === "antigravity")
    throw failure("PI_ACP_MODEL_UNAVAILABLE");
  return modelId;
}

async function openSession(options, rpc, gateway, home) {
  const { engine, cwd, historyRequired, emit, requestInput } = options;
  const init = await rpc.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      // Ask adapters to keep diagnostics out of the model's reply text.
      session: { notices: {} },
      ...(requestInput ? { elicitation: { form: {} } } : {}),
    },
    clientInfo: { name: "ToolPlane", version: "1" },
  });
  if (init.protocolVersion !== 1) throw protocolError();
  if (engine !== "antigravity" && init.agentInfo?.version !== options.version)
    throw failure("PI_ACP_UNAVAILABLE");
  const caps = init.agentCapabilities ?? {};
  const sessionCaps = caps.sessionCapabilities ?? {};
  const mcp = caps.mcpCapabilities?.http === true;
  if (gateway.mcpServers.length && !mcp)
    throw failure("PI_ACP_MCP_UNAVAILABLE");
  const file = join(home, "acp-session.json");
  let previous;
  try {
    previous = JSON.parse(await readFile(file, "utf8")).sessionId;
    if (typeof previous !== "string" || !previous) throw protocolError();
  } catch (error) {
    if (error.code !== "ENOENT" || historyRequired)
      throw failure("PI_ACP_SESSION_MISSING");
  }
  const resume = Boolean(sessionCaps.resume);
  if (previous && !resume && !caps.loadSession)
    throw failure("PI_ACP_SESSION_MISSING");
  const method = previous
    ? resume
      ? "session/resume"
      : "session/load"
    : "session/new";
  const session = await rpc.request(method, {
    cwd,
    mcpServers: gateway.mcpServers,
    // The Claude adapter otherwise imports project hooks and auto-approves
    // some workspace mutations. Apply the SDK settings at every open.
    ...(engine === "claude-code" && {
      _meta: {
        claudeCode: {
          options: {
            model: options.modelId,
            allowDangerouslySkipPermissions: false,
            strictMcpConfig: true,
            settingSources: [],
            settings: {
              permissions: {
                defaultMode: "default",
                ask: ["Bash", "Edit", "Write", "NotebookEdit"],
              },
            },
          },
        },
      },
    }),
    ...(previous ? { sessionId: previous } : {}),
  });
  const sessionId = session.sessionId ?? previous;
  if (
    typeof sessionId !== "string" ||
    !sessionId ||
    (previous && sessionId !== previous)
  )
    throw protocolError();
  const modelId = await selectModel(rpc, session, sessionId, options);
  if (!previous) await save(file, { sessionId });
  emit({
    type: "acp_capabilities",
    engine,
    modelId,
    resume,
    loadSession: caps.loadSession === true,
    fork: Boolean(sessionCaps.fork),
    cancel: true,
    mcp,
  });
  return sessionId;
}

export async function runAcpSession(options) {
  const {
    cwd,
    stateDir,
    engine,
    version,
    prompt,
    systemPrompt,
    signal,
    requestPermission,
  } = options;
  if (signal.aborted) throw aborted();
  if (!launch.has(engine) || !version || !cwd || !stateDir)
    throw failure("PI_ACP_UNAVAILABLE");
  if (typeof requestPermission !== "function")
    throw failure("PI_ACP_PERMISSION_REQUIRED");
  if (
    engine !== "antigravity" &&
    (!supported[engine].includes(options.api) ||
      !options.modelId ||
      !options.baseUrl ||
      !options.apiKey)
  )
    throw failure("PI_ACP_MODEL_UNAVAILABLE");
  const home = join(stateDir, engine);
  try {
    const versions = JSON.parse(
      await readFile(join(ROOT, "acp-versions.json"), "utf8"),
    );
    if (versions[engine] !== version) throw failure("PI_ACP_UNAVAILABLE");
    await privateDirectory(home);
  } catch {
    throw failure("PI_ACP_UNAVAILABLE");
  }
  const gateway = await startAcpGateway(options);
  let rpc;
  try {
    const env = await agentEnvironment(options, home, gateway.modelUrl);
    const active = turn(options);
    rpc = connect(launch.get(engine), cwd, env, active.message, signal);
    const sessionId = await openSession(options, rpc, gateway, home);
    active.begin(sessionId);
    const blocks = [];
    if (systemPrompt)
      blocks.push({ type: "text", text: `${systemPrompt}\n\n` });
    blocks.push({ type: "text", text: prompt });
    return active.result(
      await rpc.request("session/prompt", { sessionId, prompt: blocks }),
    );
  } finally {
    gateway.close();
    await rpc?.dispose();
  }
}
