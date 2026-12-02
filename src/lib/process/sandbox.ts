// Isolation policy for custom MCP servers. Every custom source runs in its own
// throwaway container: no capabilities, no privilege escalation, a read-only
// root fs (writable tmpfs and an optional per-deployment workspace), capped resources,
// and a dedicated network off the app/db network. Only MCP env enters it.

export type McpNetwork = "isolated" | "none";

// Dedicated bridge network for MCP containers — present egress to the internet
// but not on the app/db compose network. `ensureSandboxNetwork()` creates it.
export const MCP_NETWORK = "mcp-sandbox";

export const MCP_RUNTIME_IMAGE =
  process.env.MCP_RUNTIME_IMAGE ||
  "ghcr.io/asharca/toolplane-mcp-runtime:latest";

export function isPackagedStdioCommand(command: string): boolean {
  return (
    command === "npx" ||
    command === "uvx" ||
    command === "uv" ||
    command === "docker"
  );
}

export const SANDBOX = {
  memory: "512m",
  cpus: "1",
  pids: 256,
  tmpfs: "/tmp:rw,exec,size=256m",
} as const;

// npm/github packages run inside Node; PyPI packages inside the uv image (uv +
// a managed Python). docker-source MCPs use the user's own image.
export const WRAP_IMAGE = {
  npm: "node:26-bookworm-slim",
  npmGit: "node:26-bookworm",
  github: "node:26-bookworm-slim",
  pypi: "ghcr.io/astral-sh/uv:python3.13-bookworm-slim",
  pypiGit: "ghcr.io/astral-sh/uv:python3.13-bookworm",
} as const;

// `--read-only` means npm/uv can't write their default cache dirs, so redirect
// them (and HOME) onto the writable tmpfs.
export const CACHE_ENV = {
  npm: { npm_config_cache: "/tmp/.npm", HOME: "/tmp" },
  pypi: { UV_CACHE_DIR: "/tmp/.uv", XDG_CACHE_HOME: "/tmp", HOME: "/tmp" },
} as const;

export function sandboxFlags(network: McpNetwork): string[] {
  return [
    "-i",
    "--rm",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--read-only",
    "--tmpfs",
    SANDBOX.tmpfs,
    "--pids-limit",
    String(SANDBOX.pids),
    "--memory",
    SANDBOX.memory,
    "--cpus",
    SANDBOX.cpus,
    "--network",
    network === "none" ? "none" : MCP_NETWORK,
  ];
}

export function envFlags(env: Record<string, string>): string[] {
  return Object.keys(env).flatMap((key) => ["-e", key]);
}

export const AGENT_SANDBOX_SESSION_MCP_LABEL = "toolplane.session-sandbox";

export type AgentSandboxWorkspaceMount = {
  sandboxId: string;
  volume: string;
  user: string;
  workspaceRoot: string;
};

/**
 * Mount an Agent session's /workspace volume into an isolated MCP container
 * without joining the sandbox's network or PID namespaces, and mask
 * /workspace/.toolplane read-only so Pi state and agent-home stay hidden.
 */
export function agentSandboxWorkspaceArgs(
  args: string[],
  imageIndex: number,
  companion: AgentSandboxWorkspaceMount,
  keepWorkdir: boolean,
): string[] {
  if (args[0] !== "run" || imageIndex < 1)
    throw new Error("MCP_SESSION_RECIPE_UNSUPPORTED");
  if (
    companion.workspaceRoot !== "/workspace" &&
    !companion.workspaceRoot.startsWith("/workspace/")
  )
    throw new Error("MCP_SESSION_RECIPE_UNSUPPORTED");
  if (
    !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(companion.sandboxId) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(companion.volume) ||
    !/^\d+:\d+$/.test(companion.user)
  )
    throw new Error("MCP_SANDBOX_UNAVAILABLE");
  const prefixFlags = args.slice(1, imageIndex);
  const hasExplicitWorkdir = prefixFlags.some(
    (arg) =>
      arg === "--workdir" || arg.startsWith("--workdir=") || arg === "-w",
  );
  return [
    "run",
    ...prefixFlags,
    "--label",
    `${AGENT_SANDBOX_SESSION_MCP_LABEL}=${companion.sandboxId}`,
    "--mount",
    `type=volume,src=${companion.volume},dst=/workspace`,
    "--mount",
    "type=tmpfs,dst=/workspace/.toolplane,readonly,tmpfs-size=1048576",
    "--user",
    companion.user,
    ...(!keepWorkdir && !hasExplicitWorkdir
      ? ["--workdir", companion.workspaceRoot]
      : []),
    ...["CHOWN", "DAC_OVERRIDE", "FOWNER"].flatMap((cap) => ["--cap-add", cap]),
    ...args.slice(imageIndex),
  ];
}
