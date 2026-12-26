import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, accessSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import WebSocket from "ws";

// Only the person at the terminal supplies these paths. Never consult the
// sandbox's remoteRoot, PATH for the launcher, or arguments from Work.
const programs = new Map([
  ["omp", ["omp", "acp"]],
  ["claude-agent-acp", ["claude-code"]],
  ["codex-acp", ["codex"]],
  [
    "agy",
    ["antigravity", "acp", "--process-per-session", "--disable-telemetry"],
  ],
]);

function identify(program, directory) {
  if (!path.isAbsolute(program) || !path.isAbsolute(directory))
    throw new Error("Enter absolute paths.");
  const executable = realpathSync(program);
  const cwd = realpathSync(directory);
  const file = statSync(executable, { bigint: true });
  const root = statSync(cwd, { bigint: true });
  if (!file.isFile() || !root.isDirectory()) throw new Error("Invalid paths.");
  accessSync(executable, constants.X_OK);
  return {
    executable,
    cwd,
    identity: `${file.dev}:${file.ino}:${file.ctimeNs}:${root.dev}:${root.ino}`,
  };
}

function localEnvironment() {
  const env = {};
  for (const key of [
    "PATH",
    "HOME",
    "USER",
    "LANG",
    "TMPDIR",
    "SystemRoot",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "CODEX_HOME",
    "CLAUDE_CONFIG_DIR",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

// Escape terminal control sequences, including bidi overrides, in all text
// originating from a remote prompt, the CLI or the filesystem.
function display(value) {
  return JSON.stringify(value).replace(/[\p{Cf}\u007f-\u009f]/gu, "�");
}

async function promptAgent(
  launch,
  prompt,
  signal,
  confirm,
  progress,
  terminate,
) {
  const child = spawn(launch.executable, launch.args, {
    cwd: launch.cwd,
    env: localEnvironment(),
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
    shell: false,
  });
  const send = (message) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  let sessionId;
  const stop = () => {
    if (sessionId && child.stdin.writable)
      send({ method: "session/cancel", params: { sessionId } });
    terminate(child);
  };
  signal.addEventListener("abort", stop, { once: true });
  const fail = () => child.stdout.destroy(new Error("ACP disconnected"));
  child.once("error", fail);
  child.stdin.on("error", fail);
  let output = "";
  let buffer = "";
  let expected = 1;
  try {
    child.stdout.setEncoding("utf8");
    send({
      id: expected,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: {
          terminal: false,
          fs: { readTextFile: false, writeTextFile: false },
        },
      },
    });
    for await (const chunk of child.stdout) {
      buffer += chunk;
      if (buffer.length > 2_000_000) throw new Error("Oversized frame");
      for (;;) {
        const end = buffer.indexOf("\n");
        if (end < 0) break;
        signal.throwIfAborted();
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        const { jsonrpc, id, method, params, result, error } = JSON.parse(line);
        if (jsonrpc !== "2.0") throw new Error("Invalid ACP frame");
        if (method) {
          const sameSession = sessionId && params?.sessionId === sessionId;
          if (id != null) {
            if (method === "session/request_permission" && sameSession) {
              const once = params.options?.find(
                (option) => option.kind === "allow_once",
              );
              progress("permission");
              const allowed =
                once &&
                typeof once.optionId === "string" &&
                (await confirm(
                  `Allow this tool once? ${display(params.toolCall ?? {})}`,
                  signal,
                ));
              signal.throwIfAborted();
              send({
                id,
                result: {
                  outcome: allowed
                    ? { outcome: "selected", optionId: once.optionId }
                    : { outcome: "cancelled" },
                },
              });
              progress("running");
            } else {
              send({ id, error: { code: -32601, message: "Not supported" } });
            }
          } else if (sameSession && method === "session/update") {
            const update = params.update;
            if (
              update?.sessionUpdate === "agent_message_chunk" &&
              update.content?.type === "text" &&
              typeof update.content.text === "string"
            ) {
              output += update.content.text;
              if (output.length > 128_000) throw new Error("Oversized reply");
            }
          }
          continue;
        }
        if (id !== expected || error) throw new Error("ACP failed");
        if (expected === 1 && result?.protocolVersion === 1) {
          send({
            id: ++expected,
            method: "session/new",
            params: { cwd: launch.cwd, mcpServers: [] },
          });
        } else if (
          expected === 2 &&
          typeof result?.sessionId === "string" &&
          result.sessionId
        ) {
          sessionId = result.sessionId;
          send({
            id: ++expected,
            method: "session/prompt",
            params: { sessionId, prompt: [{ type: "text", text: prompt }] },
          });
        } else if (
          expected === 3 &&
          result?.stopReason === "end_turn" &&
          output.trim()
        ) {
          return output;
        } else {
          throw new Error("Invalid ACP response");
        }
      }
    }
    throw new Error("ACP stopped");
  } finally {
    signal.removeEventListener("abort", stop);
    if (!signal.aborted) terminate(child);
  }
}

export function authorizeLocalAcp(program, directory, confirm, terminate) {
  const profile = programs.get(path.basename(program, ".exe"));
  if (!profile) throw new Error("Unsupported ACP executable.");
  const [engine, ...args] = profile;
  const approved = identify(program, directory);
  return {
    engine,
    async run(prompt, signal, progress) {
      const launch = `${display(approved.executable)} ${args.join(" ")} in ${display(approved.cwd)}`;
      if (
        !(await confirm(
          `Run ${launch} with your account and native tool permissions?\nTask: ${display(prompt)}`,
          signal,
        ))
      )
        return { status: "denied" };
      signal.throwIfAborted();
      const current = identify(program, directory);
      if (
        current.identity !== approved.identity ||
        current.executable !== approved.executable ||
        current.cwd !== approved.cwd
      )
        return { status: "revoked" };
      progress("running");
      const text = await promptAgent(
        { ...approved, args },
        prompt,
        signal,
        confirm,
        progress,
        terminate,
      );
      signal.throwIfAborted();
      // Only a reviewed final message may leave the device. Never relay ACP
      // frames, tool output, auth challenges, stderr, or local error strings.
      if (
        /(?:\b(?:Bearer\s+|sk-|mcpcon_|gh[pousr]_|eyJ[A-Za-z0-9_-]+\.)[\w./+=-]+|-----BEGIN [^\n]*PRIVATE KEY|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password)["']?\s*[:=])/i.test(
          text,
        )
      )
        return { status: "blocked" };
      progress("review");
      if (
        !(await confirm(
          `Check for private data. Share only this reply with Work?\n${display(text)}`,
          signal,
        ))
      )
        return { status: "denied" };
      return { status: "completed", text };
    },
  };
}

export function serveLocalAcp(ws, profile, protocolVersion) {
  let next = randomUUID();
  let active;
  const send = (message) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  };
  send({
    type: "hello",
    protocolVersion,
    capabilities: ["acp_v1"],
    engine: profile.engine,
    next,
  });
  let heartbeat;
  const refresh = () => {
    clearTimeout(heartbeat);
    heartbeat = setTimeout(() => ws.terminate(), 16_000);
  };
  refresh();
  ws.on("ping", refresh);
  const stop = () => {
    clearTimeout(heartbeat);
    active?.controller.abort();
  };
  ws.once("close", stop);
  ws.once("error", stop);
  ws.on("message", async (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!message || typeof message.id !== "string") return;
    const { id, type, prompt } = message;
    if (type === "acp_cancel" && active?.id === id) {
      active.controller.abort();
      return;
    }
    if (
      type !== "acp_run" ||
      active ||
      id !== next ||
      Object.keys(message).length !== 3 ||
      typeof prompt !== "string" ||
      !prompt.trim() ||
      prompt.length > 8000
    )
      return;
    next = randomUUID();
    const controller = new AbortController();
    active = { id, controller };
    const progress = (status) => send({ type: "acp_state", id, status });
    let result;
    try {
      result = await profile.run(prompt, controller.signal, progress);
    } catch {
      result = { status: "failed" };
    }
    active = undefined;
    send({
      type: "acp_state",
      id,
      next,
      ...(controller.signal.aborted ? { status: "cancelled" } : result),
    });
  });
  return stop;
}

export async function connectLocalAcp(url, token, protocolVersion, terminate) {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error("Local ACP requires an interactive terminal.");
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  let ws;
  let stop;
  const revoke = () => {
    stop?.();
    ws?.close(4001, "authorization revoked");
    terminal.close();
  };
  terminal.on("SIGINT", revoke);
  terminal.once("close", () => {
    stop?.();
    ws?.close(4001, "authorization revoked");
  });
  process.once("SIGTERM", revoke);
  try {
    console.log(
      "Local ACP runs outside a managed sandbox. The CLI can use your files, tools and login. Ctrl+C revokes access.",
    );
    const program = await terminal.question(
      "Absolute path to omp, claude-agent-acp, codex-acp or agy: ",
    );
    const directory = await terminal.question(
      "Absolute path to the working directory: ",
    );
    const profile = authorizeLocalAcp(
      program,
      directory,
      async (question, signal) => {
        const answer = await terminal.question(
          `${question}\nType yes to approve: `,
          { signal },
        );
        return answer === "yes";
      },
      terminate,
    );
    ws = new WebSocket(url, {
      headers: { authorization: `Bearer ${token}` },
      maxPayload: 65536,
    });
    await new Promise((resolve, reject) => {
      ws.once("error", () => reject(new Error("Local ACP connection failed.")));
      ws.once("close", resolve);
      ws.once("open", () => {
        stop = serveLocalAcp(ws, profile, protocolVersion);
        console.log("Connected. Open Local ACP in Work.");
      });
    });
    console.log("Local ACP disconnected. Run the command again to reconnect.");
  } finally {
    process.off("SIGTERM", revoke);
    revoke();
  }
}
