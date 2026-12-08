import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { chmod, readFile, unlink } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const string = (value) => (typeof value === "string" ? value : undefined);
const nullableString = (value) => (value === null ? null : string(value));
const number = (value) => (Number.isFinite(value) ? value : undefined);
const boolean = (value) => (typeof value === "boolean" ? value : undefined);
const oneOf =
  (...values) =>
  (value) =>
    values.includes(value) ? value : undefined;
const record = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const object = (fields) => {
  const entries = Object.entries(fields);
  return (value) => {
    if (!record(value)) return undefined;
    const result = {};
    for (const [key, project] of entries) {
      const field = project(value[key]);
      if (field !== undefined) result[key] = field;
    }
    return result;
  };
};
const array = (project) => (value) => {
  if (!Array.isArray(value)) return undefined;
  const result = [];
  for (const item of value) {
    const projected = project(item);
    if (projected !== undefined) result.push(projected);
  }
  return result;
};

const model = { providerId: string, model: string };
const tokens = {
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
};
// The host also returns private session state on fd 3. Only these fields (and
// their declared nested fields) cross the broker socket, even on a failed turn.
export const RESULT_FIELDS = {
  text: string,
  commands: array(object({ name: string, description: string })),
  usage: object({
    ...tokens,
    costUsd: number,
    actualModel: object(model),
    modelUsage: array(object({ ...model, ...tokens, costUsd: number })),
  }),
  sessionEntries: object({
    userEntryId: string,
    userParentEntryId: nullableString,
    leafEntryId: nullableString,
  }),
  fork: object({
    forked: boolean,
    entryId: string,
    contextOnly: boolean,
    filesRewound: boolean,
    externalEffectsRewound: boolean,
  }),
  actualModel: object(model),
  advisories: array(
    object({
      id: string,
      ...model,
      cadence: oneOf("each_tool_batch", "final"),
      suggestions: array(
        object({
          severity: oneOf("info", "warning", "critical"),
          message: string,
        }),
      ),
    }),
  ),
  advisorUsage: object(tokens),
  contextBreakdown: object({
    usedTokens: number,
    estimated: boolean,
    categories: object({
      systemPrompt: number,
      systemTools: number,
      systemContext: number,
      instructionFiles: number,
      skills: number,
      messages: number,
    }),
  }),
  streamRuleTriggers: array(
    object({
      id: string,
      ruleId: string,
      name: string,
      target: oneOf("assistant_text", "tool_call"),
      action: oneOf("remind", "block"),
      message: string,
      toolName: string,
      toolCallId: string,
      timestamp: number,
    }),
  ),
  commandResult: object({
    command: string,
    text: string,
    status: oneOf("completed", "failed"),
  }),
  disposition: oneOf("queued", "handled", "cleared"),
  queue: object({
    messages: array(
      object({ id: string, mode: oneOf("steer", "follow_up"), text: string }),
    ),
    pendingMessageCount: number,
  }),
};
const projectResult = object(RESULT_FIELDS);
const failureReason =
  /^(HTTP_[1-5]\d\d|UNREACHABLE|TIMEOUT|EMPTY_STREAM|EMPTY_RESPONSE|STREAM_INCOMPLETE|CONTENT_FILTER|PROVIDER_ERROR|GATEWAY_ERROR)( RETRIED_\d{1,2})?$/;

function projectResponse(event) {
  const success = event.success === true;
  const result = projectResult(event.result);
  const response = {
    type: "toolplane_sdk_response",
    id: event.id,
    success,
    ...(result !== undefined ? { result } : {}),
  };
  if (success) return response;
  const error = event.error;
  const code =
    typeof error?.code === "string" && /^PI_[A-Z0-9_]{1,80}$/.test(error.code)
      ? error.code
      : "PI_SDK_RUNTIME_FAILED";
  const reason =
    typeof error?.reason === "string" && failureReason.test(error.reason)
      ? error.reason
      : undefined;
  return {
    ...response,
    error: { code, message: code, ...(reason ? { reason } : {}) },
  };
}

// Written beside the pinned SDK by `writePiSdkResolveMap` in pi-sdk-install.mjs.
// Declared before the entry block below, which runs while the module evaluates.
const RESOLVE_MAP = ".toolplane-pi-sdk-resolve.json";

if (import.meta.main) {
  if (process.argv[2] === "preload") await preload(process.argv[3]);
  else {
    // Native Pi SDK stays alive between turns; console output is never a protocol channel.
    const inputPath = process.argv[2];
    const rawInput =
      inputPath === "-"
        ? readFileSync(0, "utf8")
        : await readFile(inputPath, "utf8");
    const input = JSON.parse(rawInput);
    if (input.kind !== "pi-sdk") throw new Error("AGENT_RUNTIME_RETIRED");
    const socketPath = `/tmp/toolplane-runtime-${createHash("sha256").update(input.statePath).digest("hex").slice(0, 32)}.sock`;
    if (process.argv[3] === "serve") await serve(input, socketPath);
    else if (process.argv[3] === "standby")
      launch(
        {
          kind: input.kind,
          statePath: input.statePath,
          cwd: input.cwd,
          broker: input.broker,
          packageRoot: input.packageRoot,
          standby: true,
        },
        "-",
      );
    else await request(input, socketPath, inputPath);
  }
}

/** Replays the SDK's recorded import resolutions; each search costs many gVisor syscalls. */
function replayResolutions(packageRoot) {
  let map, base;
  try {
    map = JSON.parse(readFileSync(join(packageRoot, RESOLVE_MAP), "utf8"));
    base = `${pathToFileURL(realpathSync(packageRoot)).href}/`;
  } catch {
    return;
  }
  if (map?.node !== process.versions.node.split(".")[0] || !record(map.entries))
    return;
  registerHooks({
    resolve(specifier, context, next) {
      const target =
        context.parentURL?.startsWith(base) &&
        map.entries[
          [
            context.parentURL.slice(base.length),
            specifier,
            (context.conditions ?? []).join(","),
          ].join("\0")
        ];
      return typeof target === "string"
        ? { url: base + target, shortCircuit: true }
        : next(specifier, context);
    },
  });
}

/** Imports the pinned SDK before the host runs, then runs the host the turn names. */
async function preload(packageRoot) {
  replayResolutions(packageRoot);
  try {
    // The host imports this same real path, so its SDK import reuses the module.
    const entry = realpathSync(
      join(
        packageRoot,
        "node_modules/@earendil-works/pi-coding-agent/dist/index.js",
      ),
    );
    await import(pathToFileURL(entry).href);
  } catch {
    // A sandbox without the shared runtime installs it on its first turn.
  }
  const { argv } = JSON.parse(readFileSync(4, "utf8"));
  process.argv = [process.argv[0], ...argv];
  await import(pathToFileURL(resolve(argv[0])).href);
}

// The resident broker outlives this driver; it receives only non-secret session metadata.
function launch(bootstrap, inputPath) {
  const stdinBootstrap = inputPath === "-";
  const child = spawn(
    process.execPath,
    // Keep the driver's sandbox node flags (V8 pool) for the resident broker.
    [...process.execArgv, process.argv[1], inputPath, "serve"],
    stdinBootstrap
      ? { detached: true, stdio: ["pipe", "ignore", "ignore"] }
      : { detached: true, stdio: "ignore" },
  );
  if (stdinBootstrap) {
    child.stdin.on("error", () => {});
    child.stdin.end(`${JSON.stringify(bootstrap)}\n`);
  }
  child.unref();
}

async function request(input, socketPath, inputPath) {
  let launched = false;
  const retryDelays = [25, 25, 50, 50, 100];
  for (let attempt = 0; attempt < 120; attempt++) {
    const result = await new Promise((resolve, reject) => {
      const socket = createConnection(socketPath);
      let connected = false;
      let restart = false;
      let output = "";
      socket.once("connect", () => {
        connected = true;
        socket.write(`${JSON.stringify(input)}\n`);
      });
      socket.on("data", (data) => {
        output += data;
        while (true) {
          const index = output.indexOf("\n");
          if (index < 0) break;
          const line = output.slice(0, index);
          output = output.slice(index + 1);
          if (JSON.parse(line).type === "toolplane_session_restart")
            restart = true;
          else process.stdout.write(`${line}\n`);
        }
      });
      socket.once("error", (error) => {
        if (connected) reject(error);
        else if (error.code === "ECONNREFUSED")
          void unlink(socketPath)
            .catch(() => {})
            .then(() => resolve("missing"));
        else resolve("missing");
      });
      socket.once("end", () => resolve(restart ? "restart" : "done"));
      const abort = () => {
        socket.destroy();
        process.exit(1);
      };
      process.once("SIGTERM", abort);
      socket.once("close", () => process.removeListener("SIGTERM", abort));
    });
    if (result === "done") return;
    const waitMs = retryDelays[Math.min(attempt, retryDelays.length - 1)];
    if (result === "restart") {
      launched = false;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
    if (!launched) {
      launch(
        {
          kind: input.kind,
          binary: input.binary,
          args: input.args,
          cwd: input.cwd,
          statePath: input.statePath,
          signature: input.signature,
          packageRoot: input.packageRoot,
        },
        inputPath,
      );
      launched = true;
    }
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  throw new Error("Native runtime session did not start.");
}

async function serve(input, socketPath) {
  let child, active, sdkRequestId, idle, preloaded, preloadCwd;
  let activeRunId;
  const controls = new Map();
  let buffer = "",
    stopping = false;
  const send = (event) => active?.write(`${JSON.stringify(event)}\n`);
  const fail = (code) => {
    if (!active || !sdkRequestId) return;
    send({
      type: "toolplane_sdk_response",
      id: sdkRequestId,
      success: false,
      error: { code, message: code },
    });
    sdkRequestId = undefined;
  };
  const server = createServer((socket) => {
    let requestBuffer = "";
    socket.on("error", () => {});
    socket.on("data", async (data) => {
      requestBuffer += data;
      if (Buffer.byteLength(requestBuffer) > 4 * 1024 * 1024) {
        socket.destroy();
        return;
      }
      const newline = requestBuffer.indexOf("\n");
      if (newline < 0) return;
      socket.removeAllListeners("data");
      try {
        const job = JSON.parse(requestBuffer.slice(0, newline));
        if (job.control) {
          if (
            !active ||
            !child ||
            job.runId !== activeRunId ||
            job.kind !== "pi-sdk" ||
            job.signature !== input.signature ||
            job.statePath !== input.statePath ||
            job.cwd !== input.cwd
          ) {
            socket.end(
              `${JSON.stringify({ type: "toolplane_sdk_response", success: false, error: { code: "PI_SDK_QUEUE_NOT_RUNNING", message: "PI_SDK_QUEUE_NOT_RUNNING" } })}\n`,
            );
            return;
          }
          if (
            ![
              "steer",
              "follow_up",
              "clear_queue",
              "remove_queued",
              "edit_queued",
              "promote_queued",
            ].includes(job.control.type)
          ) {
            socket.end(
              `${JSON.stringify({ type: "toolplane_sdk_response", success: false, error: { code: "PI_SDK_QUEUE_INVALID", message: "PI_SDK_QUEUE_INVALID" } })}\n`,
            );
            return;
          }
          const id = randomUUID();
          controls.set(id, socket);
          socket.once("close", () => controls.delete(id));
          child.stdin.write(`${JSON.stringify({ ...job.control, id })}\n`);
          return;
        }
        if (active) {
          socket.end(
            `${JSON.stringify({ type: "toolplane_sdk_response", success: false, error: { code: "PI_SDK_BUSY", message: "PI_SDK_BUSY" } })}\n`,
          );
          return;
        }
        active = socket;
        sdkRequestId = randomUUID();
        activeRunId = job.runId;
        clearTimeout(idle);
        if (
          input.standby &&
          input.broker &&
          job.broker === input.broker &&
          job.kind === "pi-sdk" &&
          job.statePath === input.statePath &&
          typeof job.signature === "string"
        ) {
          // The first turn binds a standby broker as its own launch would have.
          input = {
            kind: job.kind,
            binary: job.binary,
            args: job.args,
            cwd: job.cwd,
            statePath: job.statePath,
            signature: job.signature,
            packageRoot: job.packageRoot,
          };
        }
        if (
          job.kind !== "pi-sdk" ||
          job.signature !== input.signature ||
          job.statePath !== input.statePath ||
          job.cwd !== input.cwd
        ) {
          send({ type: "toolplane_session_restart" });
          await stop();
          return;
        }
        if (!child) start();
        const args = job.command?.match(/^\/compact(?:\s+([\s\S]*))?$/);
        child.stdin.write(
          `${JSON.stringify({ id: sdkRequestId, type: job.type === "fork" ? "fork" : args ? "compact" : "prompt", ...(job.type === "fork" ? { entryId: job.entryId, target: job.target } : args ? { customInstructions: args[1] } : { message: job.command || job.message }), navigateBeforeEntryId: job.navigateBeforeEntryId, navigateToEntryId: job.navigateToEntryId, context: job.context })}\n`,
        );
      } catch {
        fail("PI_SDK_RUNTIME_FAILED");
        await stop();
      }
    });
    socket.on("close", () => {
      if (active === socket) void stop();
    });
  });
  function spawnPreload(packageRoot, cwd) {
    const ready = spawn(
      process.execPath,
      [...process.execArgv, process.argv[1], "preload", packageRoot],
      { cwd, stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"], detached: true },
    );
    ready.once("error", () => {});
    ready.stdout.resume();
    ready.stderr.resume();
    return ready;
  }
  function start() {
    let ready = preloaded;
    preloaded = undefined;
    const script = input.args.findIndex((arg) => !arg.startsWith("-"));
    const handoff =
      (input.binary === "node" || input.binary === process.execPath) &&
      script >= 0 &&
      input.args.slice(0, script).join("\0") === process.execArgv.join("\0");
    if (
      ready &&
      !(
        handoff &&
        ready.exitCode === null &&
        ready.signalCode === null &&
        input.cwd === preloadCwd
      )
    ) {
      killGroup(ready);
      ready = undefined;
    }
    // A fresh host also imports the SDK through its recorded resolutions.
    if (!ready && handoff && input.packageRoot)
      ready = spawnPreload(input.packageRoot, input.cwd ?? process.cwd());
    if (ready) {
      child = ready;
      child.stdio[4].end(
        `${JSON.stringify({ argv: input.args.slice(script) })}\n`,
      );
    } else
      child = spawn(input.binary, [...input.args], {
        cwd: input.cwd ?? process.cwd(),
        stdio: ["pipe", "pipe", "pipe", "pipe"],
        detached: true,
      });
    // Extension console output is discarded, never parsed as broker protocol.
    child.stdout.resume();
    child.stderr.resume();
    child.stdin.on("error", () => {
      if (!stopping) {
        fail("PI_SDK_RUNTIME_FAILED");
        void stop();
      }
    });
    child.stdio[3].on("data", (chunk) => {
      if (stopping) return;
      buffer += chunk;
      while (true) {
        const index = buffer.indexOf("\n");
        if (index < 0) break;
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (Buffer.byteLength(line) > 4 * 1024 * 1024) {
          fail("PI_SDK_PROTOCOL_INVALID");
          void stop();
          return;
        }
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          fail("PI_SDK_PROTOCOL_INVALID");
          void stop();
          return;
        }
        if (event.type !== "toolplane_sdk_response") {
          if (active) {
            if (event.source) {
              const source = event.source;
              if (
                typeof source.subagentId !== "string" ||
                !source.subagentId ||
                source.subagentId.length > 240
              )
                continue;
              event.source = {
                subagentId: source.subagentId,
                ...(typeof source.subagentName === "string"
                  ? { subagentName: source.subagentName.slice(0, 240) }
                  : {}),
                ...(typeof source.subagentVersionId === "string"
                  ? {
                      subagentVersionId: source.subagentVersionId.slice(0, 240),
                    }
                  : {}),
                ...(typeof source.parentToolCallId === "string"
                  ? { parentToolCallId: source.parentToolCallId.slice(0, 240) }
                  : {}),
                ...(Number.isInteger(source.depth) &&
                source.depth >= 0 &&
                source.depth <= 32
                  ? { depth: source.depth }
                  : {}),
              };
            }
            send(event);
          }
          continue;
        }
        const controlSocket = controls.get(event.id);
        if (!controlSocket && (!active || event.id !== sdkRequestId)) continue;
        const response = projectResponse(event);
        if (controlSocket) {
          controls.delete(event.id);
          controlSocket.end(`${JSON.stringify(response)}\n`);
          continue;
        }
        // Tool discovery runs before the model request. Reload the persisted
        // session with fresh definitions instead of failing this user's turn.
        if (response.error?.code === "PI_SDK_TOOLSET_CHANGED") {
          send({ type: "toolplane_session_restart" });
          void stop();
          return;
        }
        send(response);
        const socket = active;
        active = undefined;
        sdkRequestId = undefined;
        activeRunId = undefined;
        socket.end();
        idle = setTimeout(stop, 900000);
      }
      if (Buffer.byteLength(buffer) > 4 * 1024 * 1024) {
        fail("PI_SDK_PROTOCOL_INVALID");
        void stop();
      }
    });
    child.once("error", () => {
      fail("PI_SDK_RUNTIME_FAILED");
      void stop();
    });
    child.once("exit", () => {
      if (!stopping) fail("PI_SDK_RUNTIME_EXITED");
      void stop();
    });
  }
  function killGroup(target) {
    try {
      process.kill(-target.pid, "SIGKILL");
    } catch {}
  }
  async function stop() {
    if (stopping) return;
    stopping = true;
    clearTimeout(idle);
    if (preloaded) killGroup(preloaded);
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => {
        child.once("exit", resolve);
      });
      child.stdin.write(
        `${JSON.stringify({ id: randomUUID(), type: "abort" })}\n`,
      );
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
      await Promise.race([
        exited,
        new Promise((resolve) => setTimeout(resolve, 250)),
      ]);
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
    }
    active?.end();
    for (const socket of controls.values()) socket.end();
    controls.clear();
    active = undefined;
    server.close();
    await unlink(socketPath).catch(() => {});
    process.exit(0);
  }
  server.on("error", (error) => {
    if (error.code === "EADDRINUSE") process.exit(0);
    else throw error;
  });
  server.listen(socketPath, () => {
    void chmod(socketPath, 0o600);
    if (!input.standby) return;
    // Pay the SDK import before the first turn; unused standbys expire like idle hosts.
    preloadCwd = input.cwd;
    preloaded = spawnPreload(input.packageRoot, input.cwd);
    idle = setTimeout(stop, 900000);
  });
  process.on("SIGTERM", stop);
}
