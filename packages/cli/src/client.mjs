import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export class ToolPlaneCliError extends Error {
  constructor(message, { code = "cli_error", status = 0, details } = {}) {
    super(message);
    this.name = "ToolPlaneCliError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function configPath() {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "toolplane", "config.json");
}

export function readStoredConfig() {
  const file = configPath();
  if (!existsSync(file)) return {};
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

export function writeStoredConfig(next) {
  const file = configPath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Best-effort on platforms where chmod is a no-op.
  }
}

export function resolveClientConfig(overrides = {}) {
  const stored = readStoredConfig();
  const url = (overrides.url || process.env.TOOLPLANE_URL || stored.url || "")
    .trim()
    .replace(/\/+$/, "");
  const token = (
    overrides.token ||
    process.env.TOOLPLANE_TOKEN ||
    stored.token ||
    ""
  ).trim();
  const workspace = (
    overrides.workspace ||
    process.env.TOOLPLANE_WORKSPACE ||
    stored.workspace ||
    ""
  ).trim();
  return { url, token, workspace };
}

export function maskToken(token) {
  if (!token) return null;
  if (token.length <= 10) return "***";
  return `${token.slice(0, 8)}...${token.slice(-4)}`;
}

export class ToolPlaneClient {
  constructor(config) {
    this.url = config.url;
    this.token = config.token;
    this.workspace = config.workspace;
  }

  requireAuth() {
    if (!this.url) {
      throw new ToolPlaneCliError(
        "Missing ToolPlane URL. Set TOOLPLANE_URL, pass --url, or run `tp login`.",
        { code: "missing_url" },
      );
    }
    if (!this.token) {
      throw new ToolPlaneCliError(
        "Missing personal API token. Set TOOLPLANE_TOKEN, pass --token, or run `tp login`.",
        { code: "missing_token" },
      );
    }
  }

  requireWorkspace(workspaceOverride) {
    const slug = (workspaceOverride || this.workspace || "").trim();
    if (!slug) {
      throw new ToolPlaneCliError(
        "Missing workspace slug. Set TOOLPLANE_WORKSPACE, pass --workspace/-w, or run `tp config set --workspace <slug>`.",
        { code: "missing_workspace" },
      );
    }
    return slug;
  }

  async request(method, path, body) {
    this.requireAuth();
    const endpoint = `${this.url}${path}`;
    const headers = {
      authorization: `Bearer ${this.token}`,
      accept: "application/json",
    };
    let payload;
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetch(endpoint, { method, headers, body: payload });
    } catch (error) {
      throw new ToolPlaneCliError(
        `Request to ${endpoint} failed: ${error instanceof Error ? error.message : String(error)}`,
        { code: "network_error" },
      );
    }
    const text = await response.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
    }
    if (!response.ok) {
      const message =
        parsed && typeof parsed === "object"
          ? parsed.message || parsed.error || `HTTP ${response.status}`
          : `HTTP ${response.status}`;
      const code =
        parsed && typeof parsed === "object" && typeof parsed.error === "string"
          ? parsed.error
          : `http_${response.status}`;
      throw new ToolPlaneCliError(String(message), {
        code,
        status: response.status,
        details: parsed?.details,
      });
    }
    return parsed;
  }

  listWorkspaces() {
    return this.request("GET", "/api/v1/workspaces");
  }

  getCatalog(domain, workspaceOverride) {
    const slug = encodeURIComponent(this.requireWorkspace(workspaceOverride));
    const query = domain ? `?domain=${encodeURIComponent(domain)}` : "";
    return this.request("GET", `/api/v1/workspaces/${slug}/control${query}`);
  }

  execute(action, input = {}, workspaceOverride) {
    const slug = encodeURIComponent(this.requireWorkspace(workspaceOverride));
    return this.request("POST", `/api/v1/workspaces/${slug}/control`, {
      action,
      input,
    });
  }

  listTokens(options = {}, workspaceOverride) {
    const slug = encodeURIComponent(this.requireWorkspace(workspaceOverride));
    const params = new URLSearchParams();
    if (options.scopeKind) params.set("scopeKind", options.scopeKind);
    if (options.includeRevoked) params.set("includeRevoked", "true");
    const qs = params.toString();
    return this.request(
      "GET",
      `/api/v1/workspaces/${slug}/tokens${qs ? `?${qs}` : ""}`,
    );
  }

  createToken(input = {}, workspaceOverride) {
    const slug = encodeURIComponent(this.requireWorkspace(workspaceOverride));
    return this.request("POST", `/api/v1/workspaces/${slug}/tokens`, input);
  }

  revokeToken(tokenId, workspaceOverride) {
    if (!tokenId) {
      throw new ToolPlaneCliError("Missing tokenId.", {
        code: "invalid_arguments",
      });
    }
    const slug = encodeURIComponent(this.requireWorkspace(workspaceOverride));
    return this.request(
      "DELETE",
      `/api/v1/workspaces/${slug}/tokens/${encodeURIComponent(tokenId)}`,
    );
  }

  async probePublicJson(path) {
    if (!this.url) {
      throw new ToolPlaneCliError(
        "Missing ToolPlane URL. Set TOOLPLANE_URL, pass --url, or run `tp login`.",
        { code: "missing_url" },
      );
    }
    const endpoint = `${this.url}${path}`;
    const response = await fetch(endpoint, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    const text = await response.text();
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = { raw: text };
      }
    }
    return {
      ok: response.ok,
      status: response.status,
      body,
    };
  }
}
