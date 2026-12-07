import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";

// Read from the deployed application root. Server-action bundlers turn a
// module-relative asset URL into a browser URL that fs cannot open.
let worker;
const MAX_RESPONSE = 7_500_000;
const STREAM_CHUNK = 65_536;
const MAX_STREAM_FRAME = 1_048_576;
const MAX_STREAM_HEADER = 65_536;
const MAX_STREAM_BYTES = 2_000_000_000;
const DEFAULT_STREAM_TIMEOUT_MS = 15 * 60_000;
const TOOLS = new Set([
  "sandbox_info",
  "shell_exec",
  "process_exec",
  "list_dir",
  "read_file",
  "write_file",
  "download_file",
  "delete_file",
]);
const quote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

const ABSOLUTE_PATH = (value) =>
  typeof value === "string" &&
  value.startsWith("/") &&
  value.length <= 2048 &&
  !/[^\x20-\uFFFF]|[\x7f\\]/.test(value) &&
  !value.split("/").includes("..");

export function validateSshTarget(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("SSH target is not configured.");
  const {
    host,
    username,
    root,
    identityFile,
    knownHostsFile,
    askpassFile,
    hostKeyAlias,
    authType = "key",
    port = 22,
  } = raw;
  if (
    typeof host !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9.:-]{0,252}$/.test(host)
  )
    throw new Error("Invalid SSH host.");
  if (
    typeof username !== "string" ||
    !/^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/.test(username)
  )
    throw new Error("Invalid SSH username.");
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Invalid SSH port.");
  if (authType !== "key" && authType !== "password")
    throw new Error("Invalid SSH authentication type.");
  // Password logins never carry an identity; key logins always do.
  if ((authType === "key") !== (identityFile !== undefined))
    throw new Error("Invalid SSH credential configuration.");
  if (authType === "password" && askpassFile === undefined)
    throw new Error("Invalid SSH credential configuration.");
  const credentialPaths = [knownHostsFile, identityFile, askpassFile].filter(
    (value) => value !== undefined,
  );
  for (const value of [root, ...credentialPaths]) {
    if (!ABSOLUTE_PATH(value))
      throw new Error(
        "SSH paths must be absolute POSIX paths without parent traversal.",
      );
  }
  // OpenSSH config option values containing whitespace have parser-specific
  // quoting. Keep credential paths unambiguous; remote workspace allows spaces.
  if (credentialPaths.some((value) => /\s/.test(value)))
    throw new Error("SSH credential paths cannot contain whitespace.");
  if (
    hostKeyAlias !== undefined &&
    (typeof hostKeyAlias !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(hostKeyAlias))
  )
    throw new Error("Invalid SSH host key alias.");
  return {
    host,
    username,
    root,
    knownHostsFile,
    port,
    authType,
    ...(identityFile === undefined ? {} : { identityFile }),
    ...(askpassFile === undefined ? {} : { askpassFile }),
    ...(hostKeyAlias === undefined ? {} : { hostKeyAlias }),
  };
}

/** Fixed local environment; secrets reach OpenSSH only through the askpass file. */
export function sshEnvironment(raw) {
  const target = validateSshTarget(raw);
  return {
    PATH: "/usr/bin:/bin",
    LANG: "C.UTF-8",
    HOME: "/nonexistent",
    ...(target.askpassFile
      ? { SSH_ASKPASS: target.askpassFile, SSH_ASKPASS_REQUIRE: "force" }
      : {}),
  };
}

export function sshArguments(raw, remoteCommand, terminal = false) {
  const target = validateSshTarget(raw);
  const key = target.authType === "key";
  return [
    "-F",
    "/dev/null",
    terminal ? "-tt" : "-T",
    "-e",
    "none",
    "-p",
    String(target.port),
    "-l",
    target.username,
    ...(key ? ["-i", target.identityFile] : []),
    ...[
      // Prompts (key passphrase or password) are answered only by askpass.
      `BatchMode=${target.askpassFile ? "no" : "yes"}`,
      "IdentitiesOnly=yes",
      "IdentityAgent=none",
      ...(key
        ? [
            "PubkeyAuthentication=yes",
            "PasswordAuthentication=no",
            "KbdInteractiveAuthentication=no",
            "PreferredAuthentications=publickey",
          ]
        : [
            "PubkeyAuthentication=no",
            "PasswordAuthentication=yes",
            "KbdInteractiveAuthentication=yes",
            "PreferredAuthentications=keyboard-interactive,password",
          ]),
      "NumberOfPasswordPrompts=1",
      "StrictHostKeyChecking=yes",
      `UserKnownHostsFile=${target.knownHostsFile}`,
      "GlobalKnownHostsFile=/dev/null",
      ...(target.hostKeyAlias ? [`HostKeyAlias=${target.hostKeyAlias}`] : []),
      "UpdateHostKeys=no",
      "ForwardAgent=no",
      "ClearAllForwardings=yes",
      "PermitLocalCommand=no",
      "ControlMaster=no",
      "ControlPath=none",
      "ProxyCommand=none",
      "ProxyJump=none",
      "CanonicalizeHostname=no",
      "ConnectTimeout=10",
      "ServerAliveInterval=15",
      "ServerAliveCountMax=2",
    ].flatMap((value) => ["-o", value]),
    "--",
    target.host,
    remoteCommand,
  ];
}

export function sshTerminalSpec(raw, cwd = ".", envFile = undefined) {
  const target = validateSshTarget(raw);
  if (
    typeof cwd !== "string" ||
    cwd.startsWith("/") ||
    /[^\x20-\uFFFF]|[\x7f\\]/.test(cwd) ||
    cwd.split("/").includes("..")
  )
    throw new Error("Invalid SSH terminal cwd.");
  const directory = path.posix.join(target.root, cwd);
  let remoteCommand = `cd ${quote(directory)} && exec /bin/sh -l`;
  if (envFile !== undefined) {
    if (
      typeof envFile !== "string" ||
      envFile.length > 512 ||
      !/^\/[A-Za-z0-9_./-]+$/.test(envFile) ||
      envFile.split("/").includes("..")
    )
      throw new Error("Invalid SSH terminal env file.");
    remoteCommand = `_tp_env=${quote(envFile)}; if [ -f "$_tp_env" ]; then . "$_tp_env"; rm -f -- "$_tp_env"; fi; unset _tp_env; ${remoteCommand}`;
  }
  return {
    command: "/usr/bin/ssh",
    args: sshArguments(target, remoteCommand, true),
  };
}

/** `computer` exposes the guest X display; only ToolPlane KVM computers enable it. */
export function createSshSandbox(raw, identity = {}, options = {}) {
  const tools = options.computer ? new Set([...TOOLS, "computer"]) : TOOLS;
  const target = validateSshTarget(raw);
  const active = new Set();
  for (const [filename, secret] of [
    [target.identityFile, true],
    [target.knownHostsFile, false],
    [target.askpassFile, true],
  ]) {
    if (filename === undefined) continue;
    const info = statSync(filename);
    if (!info.isFile() || info.mode & (secret ? 0o077 : 0o022))
      throw new Error("SSH credential files have unsafe permissions.");
  }
  const localEnv = sshEnvironment(target);
  worker ??= readFileSync(
    path.join(process.cwd(), "scripts", "ssh-sandbox-worker.py"),
    "utf8",
  );
  const remoteWorker = `/usr/bin/python3 -u -c ${quote(worker)}`;

  async function sendWorkerRequest(
    tool,
    args = {},
    env = {},
    timeoutOverride = undefined,
  ) {
    const timeout =
      timeoutOverride ??
      (tool === "shell_exec" || tool === "process_exec"
        ? (args.timeoutMs ?? 30000)
        : tool === "computer"
          ? 120000
          : 30000);
    if (
      typeof timeout !== "number" ||
      !Number.isFinite(timeout) ||
      timeout < 1 ||
      timeout > 120000
    )
      throw new Error("Invalid SSH timeout.");
    const body = `${JSON.stringify({ root: target.root, tool, args, env })}\n`;
    if (Buffer.byteLength(body) > 4_000_000)
      throw new Error("SSH request exceeds limit.");
    if (active.size >= 4) throw new Error("SSH sandbox is busy.");
    return new Promise((resolve, reject) => {
      const child = spawn("/usr/bin/ssh", sshArguments(target, remoteWorker), {
        shell: false,
        env: localEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
      active.add(child);
      let settled = false;
      let size = 0;
      const chunks = [];
      const fail = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdin.destroy();
        child.kill("SIGKILL");
        reject(
          new Error(
            "SSH sandbox unavailable; verify the pinned host key, identity, remote Python and root directory.",
          ),
        );
      };
      // Remote timeout owns process cleanup; this is a transport backstop.
      const timer = setTimeout(fail, timeout + 15000);
      child.on("error", fail);
      child.stdin.on("error", fail);
      child.stderr.resume(); // Never forward OpenSSH diagnostics containing paths.
      child.stdout.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_RESPONSE) fail();
        else chunks.push(chunk);
      });
      child.on("close", (code) => {
        active.delete(child);
        if (settled) return;
        if (code !== 0) return fail();
        try {
          const response = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (
            !response.ok ||
            !response.result ||
            typeof response.result !== "object"
          )
            return fail();
          settled = true;
          clearTimeout(timer);
          resolve(response);
        } catch {
          fail();
        }
      });
      // Keep stdin open. EOF is the worker's disconnect/cancellation signal.
      child.stdin.write(body);
    });
  }
  async function request(tool, args = {}, env = {}) {
    if (!tools.has(tool)) throw new Error("Unknown SSH sandbox tool.");
    return sendWorkerRequest(tool, args, env);
  }
  function streamError(message, code) {
    return Object.assign(new Error(message), { code });
  }
  async function uploadFile(relPath, readableStream, opts = {}) {
    if (!tools.has("write_file"))
      throw streamError(
        "write_file is unavailable on this sandbox.",
        "FORBIDDEN",
      );
    const maxBytes = opts.maxBytes ?? MAX_STREAM_BYTES;
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 0 ||
      maxBytes > MAX_STREAM_BYTES
    )
      throw streamError("Invalid maxBytes.", "EINVAL");
    const allowEmpty = opts.allowEmpty !== false;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS;
    const signal = opts.signal;
    if (active.size >= 4) throw streamError("SSH sandbox is busy.", "EBUSY");
    if (signal?.aborted)
      throw streamError("SSH file upload aborted.", "EABORT");

    const child = spawn("/usr/bin/ssh", sshArguments(target, remoteWorker), {
      shell: false,
      env: localEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    active.add(child);
    child.stderr.resume();

    let settled = false;
    let drainResolve = null;
    const wakeDrain = () => {
      if (drainResolve) {
        const resolve = drainResolve;
        drainResolve = null;
        resolve();
      }
    };
    const abortChild = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      wakeDrain();
      child.stdin.destroy();
      child.kill("SIGKILL");
      readableStream?.destroy?.();
    };
    const onAbort = () => abortChild();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      abortChild();
    }, timeoutMs);
    let timedOut = false;
    const timeoutMark = setTimeout(
      () => {
        timedOut = true;
      },
      Math.max(0, timeoutMs - 1),
    );

    const closePromise = new Promise((resolve, reject) => {
      let stdoutSize = 0;
      const stdoutChunks = [];
      let failedError = null;
      const failOnce = (err) => {
        if (!failedError) failedError = err;
        abortChild();
      };
      child.on("error", () =>
        failOnce(
          streamError(
            "SSH sandbox unavailable; verify the pinned host key, identity, remote Python and root directory.",
            "FAILED",
          ),
        ),
      );
      child.stdin.on("error", () => {
        wakeDrain();
      });
      child.stdin.on("drain", wakeDrain);
      child.stdout.on("data", (chunk) => {
        stdoutSize += chunk.length;
        if (stdoutSize > MAX_STREAM_HEADER) {
          failOnce(streamError("SSH upload reply exceeded limit.", "FAILED"));
          return;
        }
        stdoutChunks.push(chunk);
      });
      child.on("close", (code) => {
        active.delete(child);
        clearTimeout(timer);
        clearTimeout(timeoutMark);
        signal?.removeEventListener("abort", onAbort);
        wakeDrain();
        settled = true;
        if (failedError) return reject(failedError);
        if (timedOut)
          return reject(streamError("SSH file upload timed out.", "ETIMEDOUT"));
        if (signal?.aborted)
          return reject(streamError("SSH file upload aborted.", "EABORT"));
        if (code !== 0 && stdoutChunks.length === 0)
          return reject(streamError("SSH file upload failed.", "FAILED"));
        try {
          const response = JSON.parse(
            Buffer.concat(stdoutChunks).toString("utf8"),
          );
          if (!response?.ok || !response.result) {
            return reject(
              streamError(
                response?.error || "SSH file upload failed.",
                response?.code || "FAILED",
              ),
            );
          }
          resolve(response.result);
        } catch {
          reject(streamError("SSH file upload failed.", "FAILED"));
        }
      });
    });

    const writeStdin = async (buf) => {
      if (settled || signal?.aborted || child.stdin.destroyed)
        throw streamError("SSH upload interrupted.", "FAILED");
      if (child.stdin.write(buf)) return;
      await new Promise((resolve) => {
        drainResolve = resolve;
      });
    };

    try {
      const header = `${JSON.stringify({
        root: target.root,
        tool: "_stream_write",
        args: { path: relPath, maxBytes, allowEmpty },
      })}\n`;
      await writeStdin(Buffer.from(header, "utf8"));
      let written = 0;
      for await (const rawChunk of readableStream) {
        if (settled || signal?.aborted) break;
        const buffer = Buffer.isBuffer(rawChunk)
          ? rawChunk
          : Buffer.from(rawChunk);
        written += buffer.length;
        if (written > maxBytes) {
          abortChild();
          throw streamError("File exceeds write limit.", "EFBIG");
        }
        for (let offset = 0; offset < buffer.length; offset += STREAM_CHUNK) {
          const slice = buffer.subarray(offset, offset + STREAM_CHUNK);
          const frameLen = Buffer.allocUnsafe(4);
          frameLen.writeUInt32BE(slice.length, 0);
          await writeStdin(frameLen);
          await writeStdin(slice);
        }
      }
      if (!settled && !signal?.aborted && !child.stdin.destroyed) {
        await writeStdin(Buffer.alloc(4));
        child.stdin.end();
      }
      return await closePromise;
    } catch (error) {
      abortChild();
      try {
        await closePromise;
      } catch (closeError) {
        if (error?.code !== "EFBIG") throw closeError;
      }
      throw error;
    }
  }

  async function downloadFile(relPath, opts = {}) {
    if (!tools.has("download_file"))
      throw streamError(
        "download_file is unavailable on this sandbox.",
        "FORBIDDEN",
      );
    const maxBytes = opts.maxBytes ?? MAX_STREAM_BYTES;
    if (
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 0 ||
      maxBytes > MAX_STREAM_BYTES
    )
      throw streamError("Invalid maxBytes.", "EINVAL");
    const timeoutMs = opts.timeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS;
    const signal = opts.signal;
    if (active.size >= 4) throw streamError("SSH sandbox is busy.", "EBUSY");
    if (signal?.aborted)
      throw streamError("SSH file download aborted.", "EABORT");

    const child = spawn("/usr/bin/ssh", sshArguments(target, remoteWorker), {
      shell: false,
      env: localEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    active.add(child);
    child.stderr.resume();

    return new Promise((resolve, reject) => {
      let settled = false;
      let headerParsed = false;
      let eof = false;
      let headerBuf = Buffer.alloc(0);
      let frameAcc = Buffer.alloc(0);
      let expectedFrameLen = null;
      let receivedBytes = 0;
      const pass = new PassThrough();

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const abort = (err) => {
        if (eof && headerParsed) return;
        const reason =
          err ?? streamError("SSH file download aborted.", "EABORT");
        cleanup();
        child.stdin.destroy();
        child.kill("SIGKILL");
        if (!headerParsed && !settled) {
          settled = true;
          reject(reason);
        } else if (!pass.destroyed) {
          pass.destroy(reason);
        }
      };
      const onAbort = () =>
        abort(streamError("SSH file download aborted.", "EABORT"));
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(
        () => abort(streamError("SSH file download timed out.", "ETIMEDOUT")),
        timeoutMs,
      );

      pass.on("drain", () => {
        if (headerParsed && !eof) child.stdout.resume();
      });
      pass.once("close", () => {
        if (headerParsed && !eof) abort();
      });

      const processFrames = (chunk) => {
        if (eof) return;
        frameAcc = frameAcc.length ? Buffer.concat([frameAcc, chunk]) : chunk;
        while (frameAcc.length > 0 && !eof) {
          if (expectedFrameLen === null) {
            if (frameAcc.length < 4) break;
            const len = frameAcc.readUInt32BE(0);
            frameAcc = frameAcc.subarray(4);
            if (len === 0) {
              eof = true;
              cleanup();
              child.stdin.end();
              pass.end();
              return;
            }
            if (len > MAX_STREAM_FRAME) {
              abort(streamError("Invalid SSH stream frame.", "FAILED"));
              return;
            }
            expectedFrameLen = len;
          }
          const take = Math.min(expectedFrameLen, frameAcc.length);
          if (take === 0) break;
          const payload = frameAcc.subarray(0, take);
          frameAcc = frameAcc.subarray(take);
          expectedFrameLen -= take;
          if (expectedFrameLen === 0) expectedFrameLen = null;
          receivedBytes += payload.length;
          if (receivedBytes > maxBytes) {
            abort(streamError("File exceeds download limit.", "EFBIG"));
            return;
          }
          if (!pass.write(payload)) {
            child.stdout.pause();
          }
        }
      };

      child.on("error", () =>
        abort(
          streamError(
            "SSH sandbox unavailable; verify the pinned host key, identity, remote Python and root directory.",
            "FAILED",
          ),
        ),
      );
      child.stdin.on("error", () => {
        if (!eof) abort(streamError("SSH file download failed.", "FAILED"));
      });
      child.stdout.on("data", (chunk) => {
        if (headerParsed) {
          processFrames(chunk);
          return;
        }
        headerBuf = headerBuf.length
          ? Buffer.concat([headerBuf, chunk])
          : chunk;
        const newline = headerBuf.indexOf(0x0a);
        if (newline < 0) {
          if (headerBuf.length > MAX_STREAM_HEADER) {
            abort(streamError("SSH download header exceeded limit.", "FAILED"));
          }
          return;
        }
        const headerLine = headerBuf.subarray(0, newline).toString("utf8");
        const remainder = headerBuf.subarray(newline + 1);
        headerBuf = Buffer.alloc(0);
        let header;
        try {
          header = JSON.parse(headerLine);
        } catch {
          abort(streamError("Invalid SSH download header.", "FAILED"));
          return;
        }
        if (!header?.ok) {
          abort(
            streamError(
              header?.error || "SSH file download failed.",
              header?.code || "FAILED",
            ),
          );
          return;
        }
        headerParsed = true;
        settled = true;
        resolve({
          size: header.size,
          filename: header.filename,
          stream: pass,
          abort,
        });
        if (remainder.length > 0) processFrames(remainder);
      });
      child.on("close", (code) => {
        active.delete(child);
        cleanup();
        if (!headerParsed && !settled) {
          settled = true;
          reject(streamError("SSH file download failed.", "FAILED"));
          return;
        }
        if (!eof && !pass.destroyed) {
          pass.destroy(
            streamError(
              code === 0
                ? "SSH file download truncated."
                : "SSH file download failed.",
              "FAILED",
            ),
          );
        }
      });

      const reqBody = `${JSON.stringify({
        root: target.root,
        tool: "_stream_read",
        args: { path: relPath, maxBytes },
      })}\n`;
      child.stdin.write(reqBody);
    });
  }

  return {
    async ready() {
      await request("sandbox_info");
    },
    uploadFile,
    downloadFile,
    async callTool(tool, args, env) {
      if (!tools.has(tool)) return null;
      try {
        const response = await request(tool, args, env);
        if (tool === "computer") return computerResult(response.result);
        const result =
          tool === "sandbox_info"
            ? { ...response.result, ...identity }
            : response.result;
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          isError: response.isError === true,
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: error.message }],
          isError: true,
        };
      }
    },
    async terminal(cwd, env = {}) {
      const filtered = {};
      if (env && typeof env === "object" && !Array.isArray(env)) {
        for (const [key, value] of Object.entries(env)) {
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === "string")
            filtered[key] = value;
        }
      }
      let envFile;
      if (Object.keys(filtered).length > 0) {
        const response = await sendWorkerRequest(
          "_prepare_terminal_env",
          {},
          filtered,
          15000,
        );
        envFile = response.result?.path;
        if (typeof envFile !== "string" || !envFile)
          throw new Error("Failed to prepare SSH terminal environment.");
      }
      return { ...sshTerminalSpec(target, cwd, envFile), env: localEnv };
    },
    close() {
      for (const child of active) {
        child.stdin.destroy();
        child.kill("SIGKILL");
      }
      active.clear();
    },
  };
}

/** A fresh screenshot stands alone as one image block, as the session UI renders it. */
function computerResult(result) {
  if (typeof result.error === "string")
    return { content: [{ type: "text", text: result.error }], isError: true };
  return {
    content: [
      typeof result.image === "string"
        ? { type: "image", data: result.image, mimeType: "image/jpeg" }
        : { type: "text", text: String(result.text ?? "done") },
    ],
    isError: false,
  };
}
