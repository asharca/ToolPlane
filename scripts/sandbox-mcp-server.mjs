// MCP server for one agent sandbox. It exposes a small workspace
// surface over JSON-RPC HTTP: shell execution, bounded file operations, and a
// PTY terminal stream. Docker sandboxes run in a persistent container + volume.
// Connector sandboxes use a user-started WebSocket agent; this process proxies
// sandbox operations through the in-process connector broker.
import http from "node:http";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import pty from "node-pty";
import { createSshSandbox } from "./ssh-sandbox-adapter.mjs";

const NAME = process.env.MCP_NAME || "sandbox";
const KIND = ["connector", "ssh"].includes(process.env.SANDBOX_KIND)
  ? process.env.SANDBOX_KIND
  : "docker";
const SANDBOX_ID = process.env.SANDBOX_ID || "sandbox";
const IMAGE =
  process.env.SANDBOX_IMAGE ||
  "mcr.microsoft.com/devcontainers/javascript-node:26-bookworm";
const VOLUME =
  process.env.SANDBOX_VOLUME ||
  `toolplane_sandbox_${SANDBOX_ID.replace(/[^a-zA-Z0-9_.-]/g, "_")}`;
const NETWORK = process.env.SANDBOX_NETWORK === "none" ? "none" : "mcp-sandbox";
const OCI_RUNTIME = process.env.SANDBOX_OCI_RUNTIME;
if (OCI_RUNTIME !== undefined && OCI_RUNTIME !== "runsc")
  throw new Error("Unsupported sandbox OCI runtime.");
const RESOURCE_LIMITS = process.env.SANDBOX_RESOURCE_LIMITS_JSON
  ? JSON.parse(process.env.SANDBOX_RESOURCE_LIMITS_JSON)
  : { memoryBytes: 2 * 1024 ** 3, cpus: 2, pidsLimit: 4096 };
if (
  !Number.isSafeInteger(RESOURCE_LIMITS.memoryBytes) ||
  RESOURCE_LIMITS.memoryBytes <= 0 ||
  !Number.isFinite(RESOURCE_LIMITS.cpus) ||
  RESOURCE_LIMITS.cpus <= 0 ||
  !Number.isSafeInteger(RESOURCE_LIMITS.pidsLimit) ||
  RESOURCE_LIMITS.pidsLimit <= 0
) {
  throw new Error("Invalid sandbox resource limits.");
}
const CONNECTOR_REMOTE_ROOT =
  (
    process.env.SANDBOX_CONNECTOR_REMOTE_ROOT || "/tmp/toolplane-sandbox"
  ).replace(/\/+$/, "") || ".";
const CONNECTOR_BROKER_URL = (
  process.env.SANDBOX_CONNECTOR_BROKER_URL || "http://127.0.0.1:9321"
).replace(/\/+$/, "");
const CONNECTOR_BROKER_TOKEN = process.env.SANDBOX_CONNECTOR_BROKER_TOKEN || "";
const CONTAINER = `toolplane-sandbox-${SANDBOX_ID.replace(/[^a-zA-Z0-9_.-]/g, "_")}`;
const USER_ENV = parseEnvJson(process.env.SANDBOX_ENV_JSON || "{}");
const SSH =
  KIND === "ssh"
    ? createSshSandbox(JSON.parse(process.env.SANDBOX_SSH_CONFIG || "{}"), {
        id: SANDBOX_ID,
        name: NAME,
      })
    : null;
const WORKSPACE_ROOT = "/workspace";
// Keep in sync with SANDBOX_AGENT_HOME in src/lib/agents/sandbox-runtime.ts.
const AGENT_HOME = `${WORKSPACE_ROOT}/.toolplane/agent-home`;
const AGENT_HOME_ENV = {
  HOME: AGENT_HOME,
  XDG_CONFIG_HOME: `${AGENT_HOME}/.config`,
  XDG_DATA_HOME: `${AGENT_HOME}/.local/share`,
  XDG_CACHE_HOME: `${AGENT_HOME}/.cache`,
  XDG_STATE_HOME: `${AGENT_HOME}/.local/state`,
};
// Login shells reset PATH from /etc/profile; ~/.profile restores ~/.local/bin.
const AGENT_HOME_INIT = `set -eu
mkdir -p "$HOME/.local/bin" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$XDG_STATE_HOME"
chmod 700 "$HOME"
test -e "$HOME/.profile" || cat > "$HOME/.profile" <<'EOF'
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) PATH="$HOME/.local/bin:$PATH"; export PATH ;; esac
if [ -n "\${BASH_VERSION:-}" ] && [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi
EOF
`;
const PROTOCOL_VERSION = "2025-06-18";
const VERSION = "1.0.0";
const MAX_BODY = 4_000_000;
const MAX_OUTPUT = 128_000;
const MAX_WRITE = 2_000_000;
const DEFAULT_MAX_RUNTIME_UPLOAD = 1_000_000_000;
const configuredRuntimeUploadLimit = Number(
  process.env.TOOLPLANE_MAX_ATTACHMENT_BYTES,
);
const MAX_RUNTIME_UPLOAD =
  Number.isSafeInteger(configuredRuntimeUploadLimit) &&
  configuredRuntimeUploadLimit > 0
    ? configuredRuntimeUploadLimit
    : DEFAULT_MAX_RUNTIME_UPLOAD;
const RUNTIME_UPLOAD_TIMEOUT_MS = 15 * 60_000;
const MAX_DOWNLOAD = 5_000_000;
const MAX_DOWNLOAD_BASE64 = Math.ceil((MAX_DOWNLOAD * 4) / 3) + 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_PROCESS_ARGS = 128;
const MAX_PROCESS_ARG_LENGTH = 8_192;
const MAX_PROCESS_ARG_TOTAL = 24_000;
const DOCKER_CREATE_TIMEOUT_MS = 15 * 60_000;
const MAX_TERMINAL_BUFFER = 200;
// Keep bounded filesystem access and process termination without SYS_ADMIN.
const DOCKER_SANDBOX_CAPS = [
  "CHOWN",
  "DAC_OVERRIDE",
  "FOWNER",
  "SETGID",
  "SETUID",
  "KILL",
];
// Records rootfs package installs in the volume and replays them into a new
// container; same contract as syncDockerSandboxEnvironment in src/lib/sandboxes/runtime.ts.
const ENVIRONMENT_SCRIPT = readFileSync(
  new URL("./sandbox-environment.sh", import.meta.url),
  "utf8",
);

const TOOLS = [
  {
    name: "sandbox_info",
    description:
      "Return sandbox identity, mode, image/root, and workspace path.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "shell_exec",
    description:
      "Run a command using the sandbox native shell. Connector sandboxes use PowerShell on Windows and a POSIX shell on macOS/Linux. Call sandbox_info first and match its shellFamily.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to execute." },
        cwd: {
          type: "string",
          description:
            "Relative working directory under the sandbox workspace root.",
        },
        stdin: { type: "string", description: "Optional standard input." },
        timeoutMs: {
          type: "number",
          description: "Timeout in milliseconds, max 120000.",
        },
      },
      required: ["command"],
    },
  },
  {
    name: "process_exec",
    description:
      "Run a Node.js, Python, or Bash script with a structured argument array. This avoids shell quoting differences across Windows, macOS, and Linux.",
    inputSchema: {
      type: "object",
      properties: {
        runtime: {
          type: "string",
          enum: ["node", "python", "bash"],
          description: "Script runtime.",
        },
        args: {
          type: "array",
          items: { type: "string" },
          description: "Arguments passed directly to the runtime.",
        },
        cwd: {
          type: "string",
          description:
            "Relative working directory under the sandbox workspace root.",
        },
        stdin: { type: "string", description: "Optional standard input." },
        timeoutMs: {
          type: "number",
          description: "Timeout in milliseconds, max 120000.",
        },
      },
      required: ["runtime", "args"],
    },
  },
  {
    name: "list_dir",
    description: "List files under a relative sandbox workspace path.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative directory path." },
      },
    },
  },
  {
    name: "read_file",
    description: "Read a UTF-8 text file from the sandbox workspace.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path." },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description:
      "Write a UTF-8 text file inside the sandbox workspace, creating parent directories.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path." },
        content: {
          type: "string",
          description: "Text or base64-encoded file content.",
        },
        encoding: {
          type: "string",
          enum: ["utf8", "base64"],
          description: "Content encoding. Defaults to utf8.",
        },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "download_file",
    description:
      "Return a file from the sandbox workspace as base64 content for download.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path." },
      },
      required: ["path"],
    },
  },
  {
    name: "delete_file",
    description: "Delete one file from the sandbox workspace.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path." },
        missingOk: {
          type: "boolean",
          description: "Docker only: missing files count as already deleted.",
        },
      },
      required: ["path"],
    },
  },
];

function textResult(value, isError = false) {
  const text =
    typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const result = { content: [{ type: "text", text }] };
  if (isError) result.isError = true;
  return result;
}

function truncate(value, max = MAX_OUTPUT) {
  const text = String(value ?? "");
  if (Buffer.byteLength(text, "utf8") <= max) return text;
  return `${Buffer.from(text, "utf8").subarray(0, max).toString("utf8")}\n[output truncated]`;
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function safeRel(raw = ".") {
  const input =
    String(raw || ".")
      .replace(/\\/g, "/")
      .trim() || ".";
  if (input.startsWith("/") || input.includes("\0")) return null;
  const normal = path.posix.normalize(input);
  if (normal === ".." || normal.startsWith("../")) return null;
  return normal === "." ? "" : normal;
}

function parseEnvJson(raw) {
  try {
    const parsed = JSON.parse(raw || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      return {};
    const out = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === "string")
        out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function validBase64(value) {
  return (
    value.length % 4 === 0 &&
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      value,
    )
  );
}

function decodeFileContent(args) {
  const encoding = String(args.encoding ?? "utf8");
  const raw = String(args.content ?? "");
  if (encoding !== "utf8" && encoding !== "base64")
    throw new Error("Unsupported file encoding.");
  if (encoding === "base64" && !validBase64(raw))
    throw new Error("Invalid base64 file content.");
  const content = Buffer.from(raw, encoding);
  if (content.byteLength > MAX_WRITE)
    throw new Error("File content is too large.");
  return { content, encoding };
}

function parseProcessArgs(args) {
  const runtime = String(args.runtime ?? "");
  if (!["node", "python", "bash"].includes(runtime)) {
    throw new Error("runtime must be node, python, or bash.");
  }
  const commandArgs = args.args ?? [];
  const totalLength = Array.isArray(commandArgs)
    ? commandArgs.reduce(
        (total, arg) =>
          total +
          (typeof arg === "string" ? arg.length : MAX_PROCESS_ARG_TOTAL + 1),
        0,
      )
    : MAX_PROCESS_ARG_TOTAL + 1;
  if (
    !Array.isArray(commandArgs) ||
    commandArgs.length > MAX_PROCESS_ARGS ||
    totalLength > MAX_PROCESS_ARG_TOTAL ||
    commandArgs.some(
      (arg) =>
        typeof arg !== "string" ||
        arg.includes("\0") ||
        arg.length > MAX_PROCESS_ARG_LENGTH,
    )
  ) {
    throw new Error(
      `args must contain at most ${MAX_PROCESS_ARGS} bounded strings.`,
    );
  }
  return { runtime, commandArgs };
}

async function run(command, args, opts = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const timeout = Math.min(
      Math.max(Number(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS), 1),
      MAX_TIMEOUT_MS,
    );
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeout);
    child.stdout.on("data", (b) => {
      stdout = truncate(
        stdout + b.toString("utf8"),
        opts.maxOutput ?? MAX_OUTPUT,
      );
    });
    child.stderr.on("data", (b) => {
      stderr = truncate(
        stderr + b.toString("utf8"),
        opts.maxOutput ?? MAX_OUTPUT,
      );
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({
        exitCode: null,
        signal: null,
        timedOut,
        stdout,
        stderr: String(error.message),
      });
    });
    child.on("close", (exitCode, signal) => {
      clearTimeout(timer);
      resolve({ exitCode, signal, timedOut, stdout, stderr });
    });
    const maxInput = Math.min(
      Math.max(Number(opts.maxInput ?? MAX_WRITE), 0),
      MAX_WRITE,
    );
    const input = Buffer.isBuffer(opts.stdin)
      ? opts.stdin.subarray(0, maxInput)
      : Buffer.from(String(opts.stdin ?? ""), "utf8").subarray(0, maxInput);
    child.stdin.end(input);
  });
}

function readBody(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > max) {
        reject(new Error("Request body is too large."));
        req.destroy();
      }
    });
    req.on("error", reject);
    req.on("end", () => resolve(body));
  });
}

function readUploadBuffer(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on("data", (chunk) => {
      if (failed) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > max) {
        failed = true;
        chunks.length = 0;
        reject(new Error("File is too large."));
        return;
      }
      chunks.push(buffer);
    });
    req.on("error", reject);
    req.on("end", () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
  });
}

async function readJson(req) {
  const body = await readBody(req);
  if (!body) return {};
  return JSON.parse(body);
}

function sendJson(res, status, value) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

function dockerEnv() {
  const keys = [
    "PATH",
    "HOME",
    "DOCKER_HOST",
    "DOCKER_CERT_PATH",
    "DOCKER_TLS_VERIFY",
    "LANG",
    "LC_ALL",
  ];
  const env = {};
  for (const key of keys) if (process.env[key]) env[key] = process.env[key];
  return env;
}

function connectorHeaders(extra = {}) {
  return {
    ...extra,
    "x-connector-broker-token": CONNECTOR_BROKER_TOKEN,
  };
}

async function connectorFetch(pathname, init = {}) {
  return fetch(`${CONNECTOR_BROKER_URL}${pathname}`, {
    ...init,
    headers: connectorHeaders(init.headers ?? {}),
  });
}

async function connectorRequest(op, args = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const res = await connectorFetch(
    `/internal/connectors/${encodeURIComponent(SANDBOX_ID)}/request`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op, args, timeoutMs }),
      signal: AbortSignal.timeout(
        Math.min(
          Math.max(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, 1),
          MAX_TIMEOUT_MS,
        ) + 1000,
      ),
    },
  );
  const json = await res.json().catch(() => ({}));
  if (!res.ok)
    throw new Error(
      String(json.error ?? `connector broker request failed (${res.status})`),
    );
  return json.result;
}

async function connectorTool(
  op,
  args = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  isError = () => false,
) {
  try {
    const result = await connectorRequest(op, args, timeoutMs);
    return textResult(result, isError(result));
  } catch (error) {
    return textResult(
      error instanceof Error ? error.message : String(error),
      true,
    );
  }
}

async function dockerInspectJson() {
  const inspected = await run("docker", ["inspect", CONTAINER], {
    env: dockerEnv(),
    timeoutMs: 10_000,
  });
  if (inspected.exitCode !== 0) return null;
  try {
    const parsed = JSON.parse(inspected.stdout);
    return Array.isArray(parsed) ? parsed[0] : null;
  } catch {
    return null;
  }
}

function hasExpectedDockerSandboxConfig(info, runtime) {
  const hostConfig = info?.HostConfig ?? {};
  const capDrop = new Set(
    (hostConfig.CapDrop ?? []).map((cap) => String(cap).toUpperCase()),
  );
  const capAdd = new Set(
    (hostConfig.CapAdd ?? []).map((cap) => String(cap).toUpperCase()),
  );
  const securityOpts = new Set(
    (hostConfig.SecurityOpt ?? []).map((opt) => String(opt)),
  );
  const extraHosts = new Set(
    (hostConfig.ExtraHosts ?? []).map((entry) => String(entry)),
  );
  const mountTarget = "/workspace";
  const expectedMount = (info?.Mounts ?? []).some(
    (mount) => mount?.Destination === mountTarget && mount?.Name === VOLUME,
  );
  const env = new Set(info?.Config?.Env ?? []);
  const expectedHome = Object.entries(AGENT_HOME_ENV).every(([key, value]) =>
    env.has(`${key}=${value}`),
  );
  return (
    hostConfig.Runtime === runtime &&
    capDrop.has("ALL") &&
    DOCKER_SANDBOX_CAPS.every((cap) => capAdd.has(cap)) &&
    securityOpts.has("no-new-privileges") &&
    info?.Config?.Image === IMAGE &&
    expectedMount &&
    expectedHome &&
    extraHosts.has("host.docker.internal:host-gateway")
  );
}

function dockerCreateArgs() {
  const base = [
    "run",
    "-d",
    ...(OCI_RUNTIME ? ["--runtime", OCI_RUNTIME] : []),
    "--name",
    CONTAINER,
    "--label",
    `toolplane.sandbox=${SANDBOX_ID}`,
    "--workdir",
    WORKSPACE_ROOT,
    "--network",
    NETWORK,
    "--add-host",
    "host.docker.internal:host-gateway",
    "--memory",
    String(RESOURCE_LIMITS.memoryBytes),
    "--cpus",
    String(RESOURCE_LIMITS.cpus),
    "--pids-limit",
    String(RESOURCE_LIMITS.pidsLimit),
    "--security-opt",
    "no-new-privileges",
    "--cap-drop",
    "ALL",
    ...DOCKER_SANDBOX_CAPS.flatMap((cap) => ["--cap-add", cap]),
    ...Object.entries({ ...USER_ENV, ...AGENT_HOME_ENV }).flatMap(
      ([key, value]) => ["--env", `${key}=${value}`],
    ),
  ];

  return [...base, "-v", `${VOLUME}:/workspace`, IMAGE, "sleep", "infinity"];
}

async function createDockerContainer() {
  const created = await run("docker", dockerCreateArgs(), {
    env: dockerEnv(),
    timeoutMs: DOCKER_CREATE_TIMEOUT_MS,
  });
  if (created.exitCode !== 0)
    throw new Error(
      created.stderr || `docker run failed (${created.exitCode})`,
    );
}

async function syncDockerEnvironment({ replay }) {
  const environment = ["sh", "-c", ENVIRONMENT_SCRIPT, "toolplane-env"];
  const synced = await run(
    "docker",
    ["exec", CONTAINER, ...environment, "sync"],
    {
      env: dockerEnv(),
      timeoutMs: 120_000,
    },
  );
  if (synced.exitCode !== 0) {
    process.stderr.write(
      `sandbox-mcp-server: environment sync failed: ${synced.stderr.trim() || synced.exitCode}\n`,
    );
    return;
  }
  if (!replay || !synced.stdout.split("\n").includes("replay")) return;
  const started = await run(
    "docker",
    ["exec", "-d", CONTAINER, ...environment, "replay"],
    { env: dockerEnv(), timeoutMs: 30_000 },
  );
  if (started.exitCode !== 0)
    process.stderr.write(
      `sandbox-mcp-server: environment replay failed to start: ${started.stderr.trim() || started.exitCode}\n`,
    );
}

async function ensureDockerContainer(runtime) {
  const info = await dockerInspectJson();
  if (info) {
    if (!hasExpectedDockerSandboxConfig(info, runtime)) {
      // A managed session must never start or execute in the wrong runtime.
      // Its last saved inventory can still be replayed from the retained volume.
      if (!OCI_RUNTIME || info.HostConfig?.Runtime === runtime) {
        if (info.State?.Running !== true)
          await run("docker", ["start", CONTAINER], {
            env: dockerEnv(),
            timeoutMs: 30_000,
          });
        await syncDockerEnvironment({ replay: false });
      }
      const removed = await run("docker", ["rm", "-f", CONTAINER], {
        env: dockerEnv(),
        timeoutMs: 30_000,
      });
      if (removed.exitCode !== 0)
        throw new Error(
          removed.stderr || `docker rm failed (${removed.exitCode})`,
        );
      await createDockerContainer();
      return;
    }
    const hostConfig = info.HostConfig ?? {};
    if (
      hostConfig.Memory !== RESOURCE_LIMITS.memoryBytes ||
      hostConfig.PidsLimit !== RESOURCE_LIMITS.pidsLimit ||
      hostConfig.NanoCpus !== Math.round(RESOURCE_LIMITS.cpus * 1e9)
    ) {
      // Apply resource changes in place to preserve the container filesystem.
      // Swap mirrors docker run's default.
      const updated = await run(
        "docker",
        [
          "update",
          "--memory",
          String(RESOURCE_LIMITS.memoryBytes),
          "--memory-swap",
          String(RESOURCE_LIMITS.memoryBytes * 2),
          "--cpus",
          String(RESOURCE_LIMITS.cpus),
          "--pids-limit",
          String(RESOURCE_LIMITS.pidsLimit),
          CONTAINER,
        ],
        { env: dockerEnv(), timeoutMs: 30_000 },
      );
      if (updated.exitCode !== 0)
        throw new Error(
          updated.stderr || `docker update failed (${updated.exitCode})`,
        );
    }
    if (info.State?.Running === true) return;
    const started = await run("docker", ["start", CONTAINER], {
      env: dockerEnv(),
      timeoutMs: 30_000,
    });
    if (started.exitCode !== 0)
      throw new Error(
        started.stderr || `docker start failed (${started.exitCode})`,
      );
    return;
  }

  await createDockerContainer();
}

// On a user network runsc cannot reach Docker's embedded DNS (127.0.0.11).
// Docker exposes the upstream resolvers to containers on its default bridge.
async function syncRunscDns() {
  // Keep this probe on the session's runtime even when its image is customized.
  const probe = await run(
    "docker",
    [
      "run",
      "--rm",
      ...(OCI_RUNTIME ? ["--runtime", OCI_RUNTIME] : []),
      "--network",
      "bridge",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--entrypoint",
      "sh",
      IMAGE,
      "-c",
      "cat /etc/resolv.conf",
    ],
    { env: dockerEnv(), timeoutMs: 60_000 },
  );
  const servers =
    probe.exitCode === 0
      ? probe.stdout
          .split("\n")
          .map((line) => /^nameserver\s+(\S+)/.exec(line)?.[1])
          .filter(Boolean)
      : [];
  if (servers.length === 0) {
    process.stderr.write(
      `sandbox-mcp-server: runsc DNS resolvers unavailable: ${probe.stderr.trim() || probe.exitCode}\n`,
    );
    return;
  }
  const written = await run(
    "docker",
    ["exec", "-i", "-u", "0", CONTAINER, "sh", "-c", "cat > /etc/resolv.conf"],
    {
      env: dockerEnv(),
      timeoutMs: 30_000,
      stdin: `${servers.map((server) => `nameserver ${server}`).join("\n")}\n`,
    },
  );
  if (written.exitCode !== 0)
    process.stderr.write(
      `sandbox-mcp-server: runsc DNS setup failed: ${written.stderr.trim() || written.exitCode}\n`,
    );
}

async function ensureRuntime() {
  if (SSH) return SSH.ready();
  if (KIND === "connector") return;
  let runtime = OCI_RUNTIME;
  if (!runtime) {
    const info = await run(
      "docker",
      ["info", "--format", "{{.DefaultRuntime}}"],
      {
        env: dockerEnv(),
        timeoutMs: 30_000,
      },
    );
    runtime = info.stdout.trim();
    if (info.exitCode !== 0 || !runtime)
      throw new Error(
        info.stderr || "Cannot determine the default Docker runtime.",
      );
  }
  await ensureDockerContainer(runtime);
  if (runtime === "runsc" && NETWORK !== "none") await syncRunscDns();
  await syncDockerEnvironment({ replay: true });
  const home = await run(
    "docker",
    ["exec", CONTAINER, "sh", "-c", AGENT_HOME_INIT],
    { env: dockerEnv(), timeoutMs: 30_000 },
  );
  if (home.exitCode !== 0)
    throw new Error(home.stderr || `agent home init failed (${home.exitCode})`);
}

function workspacePath(raw) {
  const rel = safeRel(raw);
  if (rel === null) return null;
  return `${WORKSPACE_ROOT}${rel ? `/${rel}` : ""}`;
}

// Optional `root` confines a file operation, after symlink resolution, to that
// workspace subtree. Returns null for a bad root.
function confineGuard(target, root) {
  if (root === undefined) return "";
  const rel = safeRel(root);
  if (rel === null || typeof root !== "string") return null;
  const base = `${WORKSPACE_ROOT}${rel ? `/${rel}` : ""}`;
  return `resolved="$(realpath -m -- ${shQuote(target)})" && case "$resolved" in ${shQuote(base)}|${shQuote(base)}/*) ;; *) echo 'Path is outside the workspace.' >&2; exit 73 ;; esac && `;
}

async function dockerShell({ command, cwd = ".", stdin = "", timeoutMs }) {
  const rel = safeRel(cwd);
  if (rel === null) return textResult("Invalid cwd.", true);
  const workdir = `${WORKSPACE_ROOT}${rel ? `/${rel}` : ""}`;
  const result = await dockerTrackedExec({
    workdir,
    executable: "sh",
    args: ["-lc", String(command ?? "")],
    stdin,
    timeoutMs,
  });
  return textResult(result, result.exitCode !== 0 || result.timedOut);
}

function dockerRuntimeCandidates(runtime) {
  if (runtime === "node") return ["node"];
  if (runtime === "python") return ["python3", "python"];
  return ["bash"];
}

async function resolveDockerRuntime(runtime) {
  for (const candidate of dockerRuntimeCandidates(runtime)) {
    const result = await run(
      "docker",
      [
        "exec",
        CONTAINER,
        "sh",
        "-c",
        'command -v "$1"',
        "toolplane-runtime",
        candidate,
      ],
      { env: dockerEnv(), timeoutMs: 10_000 },
    );
    const executable = result.stdout.trim().split("\n")[0];
    if (result.exitCode === 0 && executable) return executable;
  }
  return null;
}

async function terminateDockerExec(pid) {
  const script = `
pid=$1
case "$pid" in ''|*[!0-9]*) exit 3 ;; esac
kill_tree() {
  for child in $(cat "/proc/$1/task/$1/children" 2>/dev/null); do
    kill_tree "$child"
  done
  kill -KILL "$1" 2>/dev/null || true
}
kill_tree "$pid"
`;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const result = await run(
      "docker",
      ["exec", CONTAINER, "sh", "-c", script, "toolplane-kill", String(pid)],
      { env: dockerEnv(), timeoutMs: 10_000 },
    );
    if (result.exitCode === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function dockerTrackedExec({
  workdir,
  executable,
  args,
  stdin,
  timeoutMs,
}) {
  const executionId = randomUUID();
  const controlPrefix = `__TOOLPLANE_EXEC_PID_${executionId}__`;
  const wrapper = `printf '${controlPrefix}%s\\n' "$$"; PATH="$HOME/.local/bin:$PATH"; export PATH; exec "$@"`;
  const result = await run(
    "docker",
    [
      "exec",
      "-i",
      "-w",
      workdir,
      CONTAINER,
      "sh",
      "-c",
      wrapper,
      "toolplane-exec",
      executable,
      ...args,
    ],
    { env: dockerEnv(), stdin, timeoutMs },
  );
  const controlPattern = new RegExp(`^${controlPrefix}(\\d+)\\r?\\n`);
  const match = controlPattern.exec(result.stdout);
  const cleaned = {
    ...result,
    stdout: result.stdout.replace(controlPattern, ""),
  };
  if (result.timedOut && match) await terminateDockerExec(Number(match[1]));
  return cleaned;
}

async function processExec(args = {}) {
  if (KIND === "connector") {
    return connectorTool(
      "process_exec",
      { ...args, env: USER_ENV },
      Number(args.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      (result) => Boolean(result?.timedOut) || result?.exitCode !== 0,
    );
  }

  let parsed;
  try {
    parsed = parseProcessArgs(args);
  } catch (error) {
    return textResult(
      error instanceof Error ? error.message : String(error),
      true,
    );
  }
  const rel = safeRel(args.cwd ?? ".");
  if (rel === null) return textResult("Invalid cwd.", true);
  const workdir = `${WORKSPACE_ROOT}${rel ? `/${rel}` : ""}`;
  const executable = await resolveDockerRuntime(parsed.runtime);
  if (!executable)
    return textResult(
      `${parsed.runtime} runtime is unavailable in this sandbox.`,
      true,
    );
  const result = await dockerTrackedExec({
    workdir,
    executable,
    args: parsed.commandArgs,
    stdin: args.stdin,
    timeoutMs: args.timeoutMs,
  });
  return textResult(
    { ...result, runtime: parsed.runtime, executable },
    result.exitCode !== 0 || result.timedOut,
  );
}

async function listDir({ root, ...args } = {}) {
  if (KIND === "connector") {
    return connectorTool("list_dir", args, 10_000);
  }
  const p = workspacePath(args.path ?? ".");
  if (!p) return textResult("Invalid path.", true);
  const guard = confineGuard(p, root);
  if (guard === null) return textResult("Invalid root.", true);
  const result = await run(
    "docker",
    [
      "exec",
      CONTAINER,
      "sh",
      "-c",
      `${guard}find ${shQuote(p)}/ -maxdepth 1 -mindepth 1 -printf '%f\\t%y\\t%s\\n' | sort`,
    ],
    { env: dockerEnv() },
  );
  if (result.exitCode !== 0) return textResult(result, true);
  const entries = result.stdout.trim()
    ? result.stdout
        .trim()
        .split("\n")
        .map((line) => {
          const [name, kind, size] = line.split("\t");
          return {
            name,
            type: kind === "d" ? "dir" : "file",
            size: Number(size) || null,
          };
        })
    : [];
  return textResult({
    path: safeRel(args.path ?? ".") || ".",
    entries,
    stderr: result.stderr,
  });
}

async function readSandboxFile({ root, ...args } = {}) {
  if (KIND === "connector") {
    return connectorTool("read_file", args, 10_000);
  }
  const p = workspacePath(args.path);
  if (!p) return textResult("Invalid path.", true);
  const guard = confineGuard(p, root);
  if (guard === null) return textResult("Invalid root.", true);
  const result = await run(
    "docker",
    ["exec", CONTAINER, "sh", "-c", `${guard}cat -- ${shQuote(p)}`],
    { env: dockerEnv() },
  );
  return textResult(
    {
      path: safeRel(args.path),
      content: truncate(result.stdout),
      stderr: result.stderr,
    },
    result.exitCode !== 0,
  );
}

async function writeSandboxFile({ root, ...args } = {}) {
  const rel = safeRel(args.path);
  if (!rel) return textResult("Invalid path.", true);
  let decoded;
  try {
    decoded = decodeFileContent(args);
  } catch (error) {
    return textResult(
      error instanceof Error ? error.message : String(error),
      true,
    );
  }
  if (KIND === "connector") {
    const op =
      decoded.encoding === "base64" ? "write_file_base64" : "write_file";
    return connectorTool(
      op,
      { path: rel, content: String(args.content ?? "") },
      30_000,
    );
  }
  const p = workspacePath(rel);
  const parent = path.posix.dirname(p);
  const guard = confineGuard(p, root);
  if (guard === null) return textResult("Invalid root.", true);
  const created = await run(
    "docker",
    ["exec", CONTAINER, "sh", "-c", `${guard}mkdir -p -- ${shQuote(parent)}`],
    { env: dockerEnv() },
  );
  if (created.exitCode !== 0) return textResult(created, true);
  const result = await run(
    "docker",
    ["exec", "-i", CONTAINER, "sh", "-c", 'cat > "$1"', "toolplane-write", p],
    {
      env: dockerEnv(),
      stdin: decoded.content,
    },
  );
  return textResult(
    { path: rel, bytes: decoded.content.byteLength, stderr: result.stderr },
    result.exitCode !== 0,
  );
}

async function downloadSandboxFile({ root, ...args } = {}) {
  const rel = safeRel(args.path);
  if (!rel) return textResult("Invalid path.", true);
  if (KIND === "connector") {
    return connectorTool("download_file", { ...args, path: rel }, 30_000);
  }
  const p = workspacePath(rel);
  const guard = confineGuard(p, root);
  if (guard === null) return textResult("Invalid root.", true);
  const stat = await run(
    "docker",
    [
      "exec",
      CONTAINER,
      "sh",
      "-c",
      `${guard}test -f ${shQuote(p)} && wc -c < ${shQuote(p)}`,
    ],
    {
      env: dockerEnv(),
    },
  );
  const size = Number(String(stat.stdout).trim());
  if (stat.exitCode !== 0 || !Number.isFinite(size))
    return textResult(stat.stderr || "File not found.", true);
  if (size > MAX_DOWNLOAD)
    return textResult(
      `File is too large to download from the sidebar. Max ${MAX_DOWNLOAD} bytes.`,
      true,
    );
  const result = await run(
    "docker",
    ["exec", CONTAINER, "sh", "-c", `${guard}base64 -w 0 ${shQuote(p)}`],
    {
      env: dockerEnv(),
      timeoutMs: 30_000,
      maxOutput: MAX_DOWNLOAD_BASE64,
    },
  );
  return textResult(
    {
      path: rel,
      filename: path.posix.basename(rel),
      encoding: "base64",
      content: result.stdout,
      size,
      stderr: result.stderr,
    },
    result.exitCode !== 0,
  );
}

async function deleteSandboxFile({ root, ...args } = {}) {
  const rel = safeRel(args.path);
  if (!rel) return textResult("Invalid path.", true);
  if (KIND === "connector") {
    return connectorTool("delete_file", { ...args, path: rel }, 10_000);
  }
  const p = workspacePath(rel);
  const parent = path.posix.dirname(p);
  const confine = confineGuard(parent, root);
  if (confine === null) return textResult("Invalid root.", true);
  const guard = `${confine}resolved_parent="$(realpath -m -- ${shQuote(parent)})" && case "$resolved_parent" in ${shQuote(WORKSPACE_ROOT)}|${shQuote(WORKSPACE_ROOT)}/*) ;; *) exit 73 ;; esac`;
  const remove =
    args.missingOk === true
      ? `test ! -d ${shQuote(p)} && rm -f -- ${shQuote(p)}`
      : `test -f ${shQuote(p)} && rm -f -- ${shQuote(p)}`;
  const result = await run(
    "docker",
    ["exec", CONTAINER, "sh", "-lc", `${guard} && ${remove}`],
    {
      env: dockerEnv(),
    },
  );
  return textResult(
    { path: rel, deleted: result.exitCode === 0, stderr: result.stderr },
    result.exitCode !== 0,
  );
}

const terminalSessions = new Map();

function pushTerminalEvent(session, event, value) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`;
  session.buffer.push(payload);
  if (session.buffer.length > MAX_TERMINAL_BUFFER) session.buffer.shift();
  for (const stream of session.streams) stream.write(payload);
}

function terminalEnv() {
  return {
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    LANG: process.env.LANG || "C.UTF-8",
    LC_ALL: process.env.LC_ALL || "C.UTF-8",
  };
}

function createTerminal(cols = 80, rows = 24, cwd = ".") {
  const id = randomUUID();
  const safeCols = Math.min(Math.max(Number(cols) || 80, 20), 240);
  const safeRows = Math.min(Math.max(Number(rows) || 24, 6), 80);
  const rel = safeRel(cwd);
  if (rel === null) throw new Error("Invalid terminal cwd.");
  const workdir = `${WORKSPACE_ROOT}${rel ? `/${rel}` : ""}`;
  const shellCommand =
    "if command -v bash >/dev/null 2>&1; then exec bash -l; else exec sh; fi";
  const shellArgs = ["sh", "-lc", shellCommand];
  const sshTerminal = SSH?.terminal(cwd);
  const term = pty.spawn(
    sshTerminal?.command ?? "docker",
    sshTerminal?.args ?? [
      "exec",
      "-it",
      "-w",
      workdir,
      CONTAINER,
      ...shellArgs,
    ],
    {
      name: "xterm-256color",
      cols: safeCols,
      rows: safeRows,
      cwd: process.cwd(),
      env: { ...(sshTerminal?.env ?? dockerEnv()), ...terminalEnv() },
    },
  );
  const session = {
    id,
    term,
    streams: new Set(),
    buffer: [],
    exitCode: null,
  };
  terminalSessions.set(id, session);
  term.onData((data) => pushTerminalEvent(session, "data", { data }));
  term.onExit(({ exitCode, signal }) => {
    session.exitCode = exitCode;
    pushTerminalEvent(session, "exit", { exitCode, signal });
    setTimeout(() => {
      terminalSessions.delete(id);
      for (const stream of session.streams) stream.end();
    }, 3000).unref();
  });
  return session;
}

async function pipeConnectorStream(upstream, req, res) {
  if (!upstream.body) {
    sendJson(res, 502, { error: "terminal stream unavailable" });
    return;
  }
  res.writeHead(upstream.status, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  const reader = upstream.body.getReader();
  req.on("close", () => {
    void reader.cancel().catch(() => null);
  });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
  } finally {
    res.end();
  }
}

async function proxyConnectorTerminal(req, res) {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "POST" && url.pathname === "/terminal/session") {
    const body = await readJson(req).catch(() => ({}));
    const upstream = await connectorFetch(
      `/internal/connectors/${encodeURIComponent(SANDBOX_ID)}/terminal/session`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, env: USER_ENV }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    sendJson(res, upstream.status, await upstream.json().catch(() => ({})));
    return true;
  }

  const match = /^\/terminal\/session\/([^/]+)(?:\/([^/]+))?$/.exec(
    url.pathname,
  );
  if (!match) return false;
  const [, sessionId, action] = match;
  const basePath = `/internal/connectors/${encodeURIComponent(SANDBOX_ID)}/terminal/session/${encodeURIComponent(sessionId)}`;

  if (req.method === "GET" && action === "stream") {
    const upstream = await connectorFetch(`${basePath}/stream`, {
      headers: { accept: "text/event-stream" },
    });
    await pipeConnectorStream(upstream, req, res);
    return true;
  }

  if (req.method === "POST" && (action === "input" || action === "resize")) {
    const body = await readBody(req).catch(() => "{}");
    const upstream = await connectorFetch(`${basePath}/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: body || "{}",
      signal: AbortSignal.timeout(10_000),
    });
    sendJson(res, upstream.status, await upstream.json().catch(() => ({})));
    return true;
  }

  if (req.method === "DELETE" && !action) {
    const upstream = await connectorFetch(basePath, {
      method: "DELETE",
      signal: AbortSignal.timeout(10_000),
    });
    sendJson(res, upstream.status, await upstream.json().catch(() => ({})));
    return true;
  }

  sendJson(res, 405, { error: "method not allowed" });
  return true;
}

function getTerminalSession(id, res) {
  const session = terminalSessions.get(id);
  if (!session) {
    sendJson(res, 404, { error: "terminal session not found" });
    return null;
  }
  return session;
}

async function handleTerminal(req, res) {
  if (KIND === "connector") return proxyConnectorTerminal(req, res);

  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/terminal/activity") {
    sendJson(res, 200, {
      active: [...terminalSessions.values()].filter(
        (session) => session.exitCode === null,
      ).length,
    });
    return true;
  }
  if (req.method === "POST" && url.pathname === "/terminal/session") {
    const body = await readJson(req).catch(() => ({}));
    const session = createTerminal(body.cols, body.rows, body.cwd);
    sendJson(res, 201, { id: session.id });
    return true;
  }

  const match = /^\/terminal\/session\/([^/]+)(?:\/([^/]+))?$/.exec(
    url.pathname,
  );
  if (!match) return false;
  const [, sessionId, action] = match;
  const session = getTerminalSession(sessionId, res);
  if (!session) return true;

  if (req.method === "GET" && action === "stream") {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write("event: ready\ndata: {}\n\n");
    for (const payload of session.buffer) res.write(payload);
    session.streams.add(res);
    req.on("close", () => session.streams.delete(res));
    return true;
  }

  if (req.method === "POST" && action === "input") {
    const body = await readJson(req).catch(() => ({}));
    session.term.write(String(body.data ?? "").slice(0, MAX_WRITE));
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (req.method === "POST" && action === "resize") {
    const body = await readJson(req).catch(() => ({}));
    const cols = Math.min(Math.max(Number(body.cols) || 80, 20), 240);
    const rows = Math.min(Math.max(Number(body.rows) || 24, 6), 80);
    session.term.resize(cols, rows);
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (req.method === "DELETE" && !action) {
    session.term.kill();
    terminalSessions.delete(sessionId);
    sendJson(res, 200, { ok: true });
    return true;
  }

  sendJson(res, 405, { error: "method not allowed" });
  return true;
}

async function handleRuntimeFiles(req, res) {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (url.pathname !== "/files/upload") return false;
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "method not allowed" });
    return true;
  }
  const rel = safeRel(url.searchParams.get("path"));
  if (!rel) {
    sendJson(res, 400, { error: "A safe relative path is required." });
    return true;
  }
  if (SSH) {
    try {
      const body = await readUploadBuffer(req, MAX_WRITE);
      const result = await SSH.callTool(
        "write_file",
        {
          path: rel,
          content: body.toString("base64"),
          encoding: "base64",
        },
        USER_ENV,
      );
      if (!result || result.isError)
        sendJson(res, 409, { error: "SSH file upload failed." });
      else
        sendJson(res, 201, { path: rel, relativePath: rel, size: body.length });
    } catch {
      sendJson(res, 413, {
        error: "SSH uploads are limited to 2000000 bytes.",
      });
    }
    return true;
  }
  const requestedLimit = Number(req.headers["x-toolplane-max-upload-bytes"]);
  const uploadLimit =
    Number.isSafeInteger(requestedLimit) && requestedLimit > 0
      ? requestedLimit
      : MAX_RUNTIME_UPLOAD;
  const announcedSize = Number(req.headers["content-length"] ?? 0);
  if (announcedSize > uploadLimit) {
    req.resume();
    sendJson(res, 413, { error: `Attachment exceeds ${uploadLimit} bytes.` });
    return true;
  }

  if (KIND === "connector") {
    const connectorLimit = Math.min(uploadLimit, MAX_WRITE);
    if (announcedSize > connectorLimit) {
      req.resume();
      sendJson(res, 413, {
        error: `Connector sandbox uploads are limited to ${connectorLimit} bytes.`,
      });
      return true;
    }
    try {
      const content = await readUploadBuffer(req, connectorLimit);
      if (!content.length) {
        sendJson(res, 400, { error: "A non-empty file is required." });
        return true;
      }
      await connectorRequest(
        "write_file_base64",
        {
          path: rel,
          content: content.toString("base64"),
        },
        30_000,
      );
      sendJson(res, 201, {
        path: rel,
        relativePath: rel,
        size: content.length,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(res, message === "File is too large." ? 413 : 409, {
        error: message,
      });
    }
    return true;
  }

  const target = workspacePath(rel);
  const parent = path.posix.dirname(target);
  const requestedUploadId = String(req.headers["x-toolplane-upload-id"] || "");
  const uploadId = /^[a-f0-9-]{36}$/.test(requestedUploadId)
    ? requestedUploadId
    : randomUUID();
  const temporary = `${target}.toolplane-upload-${uploadId}`;
  const guardParent = `resolved_parent="$(realpath -m -- ${shQuote(parent)})" && case "$resolved_parent" in ${shQuote(WORKSPACE_ROOT)}|${shQuote(WORKSPACE_ROOT)}/*) ;; *) echo 'Upload path leaves the workspace.' >&2; exit 73 ;; esac`;
  const command = [
    guardParent,
    'mkdir -p -- "$resolved_parent"',
    `test ! -L ${shQuote(target)} && test ! -d ${shQuote(target)}`,
    `cat > ${shQuote(temporary)}`,
  ].join(" && ");
  const result = await new Promise((resolve) => {
    const child = spawn(
      "docker",
      ["exec", "-i", CONTAINER, "sh", "-lc", command],
      {
        env: dockerEnv(),
        stdio: ["pipe", "ignore", "pipe"],
      },
    );
    let size = 0;
    let stderr = "";
    let tooLarge = false;
    let timedOut = false;
    let aborted = false;
    let childClosed = false;
    let settled = false;
    const finish = (exitCode, error) => {
      if (settled) return;
      settled = true;
      childClosed = true;
      clearTimeout(timer);
      req.resume();
      resolve({
        exitCode,
        size,
        stderr: error || stderr,
        tooLarge,
        timedOut,
        aborted,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, RUNTIME_UPLOAD_TIMEOUT_MS);

    child.stderr.on("data", (chunk) => {
      stderr = truncate(stderr + chunk.toString("utf8"), 8_000);
    });
    child.stdin.on("error", () => undefined);
    child.stdin.on("drain", () => req.resume());
    child.on("error", (error) => finish(null, error.message));
    child.on("close", (exitCode) => finish(exitCode, ""));
    req.on("aborted", () => {
      aborted = true;
      child.kill("SIGKILL");
    });
    req.on("error", (error) => {
      aborted = true;
      stderr = truncate(stderr + error.message, 8_000);
      child.kill("SIGKILL");
    });
    req.on("data", (chunk) => {
      if (childClosed || tooLarge) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > uploadLimit) {
        tooLarge = true;
        child.stdin.destroy();
        child.kill("SIGKILL");
        req.resume();
        return;
      }
      if (!child.stdin.write(buffer)) req.pause();
    });
    req.on("end", () => {
      if (!childClosed && !tooLarge && !aborted) child.stdin.end();
    });
  });
  const cleanupTemporary = () =>
    run("docker", ["exec", CONTAINER, "rm", "-f", "--", temporary], {
      env: dockerEnv(),
      timeoutMs: 30_000,
    });
  if (result.aborted) {
    await cleanupTemporary();
    if (!res.destroyed) res.destroy();
    return true;
  }
  if (result.tooLarge) {
    await cleanupTemporary();
    sendJson(res, 413, { error: `Attachment exceeds ${uploadLimit} bytes.` });
    return true;
  }
  if (result.timedOut) {
    await cleanupTemporary();
    sendJson(res, 504, { error: "Attachment upload timed out." });
    return true;
  }
  if (result.size <= 0) {
    await cleanupTemporary();
    sendJson(res, 400, { error: "A non-empty attachment is required." });
    return true;
  }
  if (result.exitCode !== 0) {
    await cleanupTemporary();
    sendJson(res, 500, {
      error: result.stderr || "Could not write attachment.",
    });
    return true;
  }
  const finalizeCommand = [
    guardParent,
    `test -f ${shQuote(temporary)}`,
    `test ! -L ${shQuote(target)} && test ! -d ${shQuote(target)}`,
    `mv -f ${shQuote(temporary)} ${shQuote(target)}`,
  ].join(" && ");
  const finalized = await run(
    "docker",
    ["exec", CONTAINER, "sh", "-lc", finalizeCommand],
    {
      env: dockerEnv(),
      timeoutMs: 30_000,
    },
  );
  if (finalized.exitCode !== 0) {
    await cleanupTemporary();
    sendJson(res, 500, {
      error: finalized.stderr || "Could not finalize attachment.",
    });
    return true;
  }
  sendJson(res, 201, { path: target, relativePath: rel, size: result.size });
  return true;
}

async function sandboxInfoResult() {
  let connectorRuntime = null;
  let connectorError = null;
  if (KIND === "connector") {
    try {
      connectorRuntime = await connectorRequest("ping", {}, 10_000);
    } catch (error) {
      connectorError = error instanceof Error ? error.message : String(error);
    }
  }
  const workspace =
    connectorRuntime?.root ||
    (KIND === "connector" ? CONNECTOR_REMOTE_ROOT : WORKSPACE_ROOT);
  return textResult({
    id: SANDBOX_ID,
    name: NAME,
    kind: KIND,
    platform:
      KIND === "connector"
        ? (connectorRuntime?.platform ?? "unknown")
        : "linux",
    arch: KIND === "connector" ? (connectorRuntime?.arch ?? null) : null,
    shell: KIND === "connector" ? (connectorRuntime?.shell ?? null) : "sh",
    shellFamily:
      KIND === "connector" ? (connectorRuntime?.shellFamily ?? null) : "posix",
    image: KIND === "connector" ? null : IMAGE,
    container: KIND === "connector" ? null : CONTAINER,
    volume: KIND === "connector" ? null : VOLUME,
    connector:
      KIND === "connector"
        ? {
            configuredRoot: CONNECTOR_REMOTE_ROOT,
            actualRoot: connectorRuntime?.root ?? null,
            broker: CONNECTOR_BROKER_URL,
            version: connectorRuntime?.version ?? null,
            nodeVersion: connectorRuntime?.nodeVersion ?? null,
            capabilities: connectorRuntime?.capabilities ?? [],
            error: connectorError,
          }
        : null,
    workspace,
  });
}

async function callTool(name, args = {}) {
  if (SSH) return SSH.callTool(name, args, USER_ENV);
  switch (name) {
    case "sandbox_info":
      return sandboxInfoResult();
    case "shell_exec":
      if (!args.command) return textResult("command is required.", true);
      return KIND === "connector"
        ? connectorTool(
            "shell_exec",
            { ...args, env: USER_ENV },
            Number(args.timeoutMs ?? DEFAULT_TIMEOUT_MS),
            (result) => Boolean(result?.timedOut) || result?.exitCode !== 0,
          )
        : dockerShell(args);
    case "process_exec":
      return processExec(args);
    case "list_dir":
      return listDir(args);
    case "read_file":
      return readSandboxFile(args);
    case "write_file":
      return writeSandboxFile(args);
    case "download_file":
      return downloadSandboxFile(args);
    case "delete_file":
      return deleteSandboxFile(args);
    default:
      return null;
  }
}

function handleRpc(msg) {
  const { id, method, params } = msg ?? {};
  const isNotification = id === undefined || id === null;
  const ok = (result) =>
    isNotification ? null : { jsonrpc: "2.0", id, result };
  const fail = (code, message) =>
    isNotification ? null : { jsonrpc: "2.0", id, error: { code, message } };

  switch (method) {
    case "initialize":
      return ok({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: NAME, version: VERSION },
      });
    case "notifications/initialized":
    case "initialized":
      return null;
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS });
    case "tools/call":
      return Promise.resolve(callTool(params?.name, params?.arguments)).then(
        (result) =>
          result === null
            ? fail(-32602, `Unknown tool: ${params?.name}`)
            : ok(result),
      );
    default:
      return fail(-32601, `Method not found: ${method}`);
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", name: NAME, kind: KIND }));
    return;
  }
  try {
    if (await handleRuntimeFiles(req, res)) return;
    if (await handleTerminal(req, res)) return;
  } catch (error) {
    sendJson(res, 500, {
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405);
    res.end();
    return;
  }
  readBody(req)
    .then(async (body) => {
      let parsed;
      try {
        parsed = JSON.parse(body || "{}");
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          }),
        );
        return;
      }
      const response = await handleRpc(parsed);
      if (response === null) {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(response));
    })
    .catch((error) =>
      sendJson(res, 400, {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
});

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  SSH?.close();
  for (const session of terminalSessions.values()) session.term.kill();
  server.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

ensureRuntime()
  .then(() => {
    server.listen(Number(process.env.MCP_PORT || 0), "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      process.stdout.write(`LISTENING ${port}\n`);
    });
  })
  .catch((error) => {
    process.stderr.write(
      `sandbox-mcp-server: startup failed: ${error.message}\n`,
    );
    process.exit(1);
  });
