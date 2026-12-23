import { readFileSync } from "node:fs";
import {
  configPath,
  maskToken,
  readStoredConfig,
  resolveClientConfig,
  ToolPlaneClient,
  ToolPlaneCliError,
  writeStoredConfig,
} from "./client.mjs";
import { runStdioMcpServer } from "./mcp-server.mjs";

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        const val = arg.slice(eq + 1);
        appendFlag(flags, key, val);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          appendFlag(flags, key, next);
          i += 1;
        } else {
          appendFlag(flags, key, true);
        }
      }
    } else if (arg.startsWith("-") && arg.length === 2) {
      const short = arg.slice(1);
      const map = {
        w: "workspace",
        u: "url",
        t: "token",
        f: "file",
        i: "input",
        h: "help",
      };
      const key = map[short] || short;
      const next = argv[i + 1];
      if (key !== "help" && next !== undefined && !next.startsWith("-")) {
        appendFlag(flags, key, next);
        i += 1;
      } else {
        appendFlag(flags, key, true);
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function appendFlag(flags, key, value) {
  if (Object.hasOwn(flags, key)) {
    flags[key] = Array.isArray(flags[key])
      ? [...flags[key], value]
      : [flags[key], value];
  } else {
    flags[key] = value;
  }
}

function flagString(flags, key) {
  const val = flags[key];
  if (Array.isArray(val)) return String(val[val.length - 1]);
  if (typeof val === "string") return val;
  return undefined;
}

function flagBoolean(flags, key) {
  const val = flags[key];
  if (val === true || val === "true" || val === "1") return true;
  if (val === false || val === "false" || val === "0") return false;
  return undefined;
}

function flagNumber(flags, key) {
  const raw = flagString(flags, key);
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new ToolPlaneCliError(`Flag --${key} must be a number.`, {
      code: "invalid_arguments",
    });
  }
  return num;
}

function flagList(flags, key) {
  const val = flags[key];
  if (val === undefined) return undefined;
  const items = Array.isArray(val) ? val : [val];
  return items
    .flatMap((entry) => String(entry).split(","))
    .map((s) => s.trim())
    .filter(Boolean);
}

function readJsonInput(flags) {
  const filePath = flagString(flags, "file");
  const inline = flagString(flags, "input");
  if (filePath && inline) {
    throw new ToolPlaneCliError("Specify either --input or --file, not both.", {
      code: "invalid_arguments",
    });
  }
  let rawText = inline;
  if (filePath) {
    rawText =
      filePath === "-"
        ? readFileSync(0, "utf8")
        : readFileSync(filePath, "utf8");
  }
  if (!rawText) return {};
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Input JSON must be an object.");
    }
    return parsed;
  } catch (error) {
    throw new ToolPlaneCliError(
      `Invalid JSON input: ${error instanceof Error ? error.message : String(error)}`,
      { code: "invalid_json" },
    );
  }
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function helpText() {
  return `ToolPlane CLI (@toolplane/cli) — Full workspace & agent control for humans and AI

Global options:
  -u, --url <url>          ToolPlane base URL (or TOOLPLANE_URL)
  -t, --token <token>      Personal API token (or TOOLPLANE_TOKEN)
  -w, --workspace <slug>   Workspace slug (or TOOLPLANE_WORKSPACE)

Setup & Discovery:
  tp login --url <url> --token <token> [--workspace <slug>]
  tp config show | set [--url ...] [--token ...] [--workspace ...] | clear
  tp doctor                Check URL, health, readiness, auth, and workspace connectivity
  tp workspaces
  tp catalog [domain]      List all backend actions + JSON schemas
  tp call <action> [--input '<json>' | --file <path>]
  tp mcp-server            Run stdio MCP server wrapping full workspace control

Domain shortcuts:
  tp workspace get | resources | update [--name ...] [--default-provider ...] [--default-model ...]
  tp tokens list [--scope personal|scoped] [--include-revoked]
            create --name <n> [--scope personal|scoped] [--deployments id1,id2] [--agents id1,id2]
                   [--tool-mode all|readonly|allowlist] [--allowed-tools t1,t2] [--rpm <n>] [--expires-days <n>]
            revoke <tokenId>
  tp agents list | get <id> | create --name <n> [--provider <id>] [--model <m>] [--prompt <p>] [--publish]
            update <id> [--name ...] [--provider ...] [--model ...] [--prompt ...] [--publish]
            clone <id> [--name ...] | delete <id>
            preview <id> | publish <id> | rollback <id> --revision <revId> | revisions <id>
            tools-get <id> | tools-set <id> --tools a,b [--publish]
            chat <id> --message <text> [--conversation <id>]
  tp providers list | get <id> | create --name <n> --format <f> --base-url <u> --api-key <k> | delete <id>
  tp mcp list | get <id> | inspect <id> | create --file <mcp.json> | start|stop|restart|rebuild <id> | delete <id>
  tp plugins sources | catalog | installs | install <listingId> | update <installId> | remove <installId>
  tp skills list | get <id> | create --name <n> [--description <d>] [--content <md>] | delete <id>
  tp sandboxes list | get <id> | rename <id> --name <n> | start|stop|restart <id> | delete <id>
  tp knowledge list | get <id> | create --name <n> --provider <id> --embedding-model <m> | search <id> --query <q> | delete <id>
  tp assistants list | create --input '<json>' | update <id> --input '<json>' | delete <id>
  tp logs runs [--agent <id>] [--limit 25] | mcp [--deployment <id>] [--limit 25]

Note: Every action exposed by \`tp catalog\` can be invoked directly via \`tp call <action> --input '<json>'\`.
`;
}

function buildInputWithJsonFallback(flags, extra = {}) {
  const base = readJsonInput(flags);
  const merged = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined) merged[k] = v;
  }
  return merged;
}

async function dispatchDomain(client, domain, sub, rest, flags) {
  const exec = async (action, input = {}) => {
    const res = await client.execute(action, input);
    printJson(res?.result ?? res);
  };

  if (domain === "workspace") {
    switch (sub) {
      case "get":
        return exec("workspace.get");
      case "resources":
        return exec("workspace.resources");
      case "update":
        return exec(
          "workspace.update",
          buildInputWithJsonFallback(flags, {
            name: flagString(flags, "name"),
            defaultModelProviderId: flagString(flags, "default-provider"),
            defaultModel: flagString(flags, "default-model"),
            titleModelProviderId: flagString(flags, "title-provider"),
            titleModel: flagString(flags, "title-model"),
            modelRetryAttempts: flagNumber(flags, "retry-attempts"),
          }),
        );
      case "members":
        return exec("workspace.members.list");
      default:
        throw new ToolPlaneCliError(
          `Unknown workspace subcommand: ${sub || "(missing)"}`,
        );
    }
  }

  if (domain === "agents") {
    const id = rest[0];
    switch (sub) {
      case "list":
        return exec("agents.list");
      case "get":
        return exec("agents.get", { agentId: id });
      case "create":
        return exec(
          "agents.create",
          buildInputWithJsonFallback(flags, {
            name: flagString(flags, "name"),
            description: flagString(flags, "description"),
            systemPrompt: flagString(flags, "prompt"),
            providerId: flagString(flags, "provider"),
            model: flagString(flags, "model"),
            maxSteps: flagNumber(flags, "max-steps"),
            deploymentIds: flagList(flags, "deployments"),
            installedSkillIds: flagList(flags, "skills"),
            toolkitIds: flagList(flags, "toolkits"),
            knowledgeBaseIds: flagList(flags, "knowledge-bases"),
            optionalBuiltinTools: flagList(flags, "optional-tools"),
            disabledBuiltinTools: flagList(flags, "disabled-tools"),
            publish: flagBoolean(flags, "publish"),
          }),
        );
      case "update":
        return exec(
          "agents.update",
          buildInputWithJsonFallback(flags, {
            agentId: id,
            name: flagString(flags, "name"),
            description: flagString(flags, "description"),
            systemPrompt: flagString(flags, "prompt"),
            providerId: flagString(flags, "provider"),
            model: flagString(flags, "model"),
            maxSteps: flagNumber(flags, "max-steps"),
            deploymentIds: flagList(flags, "deployments"),
            installedSkillIds: flagList(flags, "skills"),
            toolkitIds: flagList(flags, "toolkits"),
            knowledgeBaseIds: flagList(flags, "knowledge-bases"),
            optionalBuiltinTools: flagList(flags, "optional-tools"),
            disabledBuiltinTools: flagList(flags, "disabled-tools"),
            publish: flagBoolean(flags, "publish"),
          }),
        );
      case "clone":
        return exec("agents.clone", {
          agentId: id,
          ...(flagString(flags, "name")
            ? { name: flagString(flags, "name") }
            : {}),
        });
      case "delete":
        return exec("agents.delete", { agentId: id });
      case "preview":
        return exec("agents.revisions.preview", { agentId: id });
      case "publish":
        return exec("agents.revisions.publish", {
          agentId: id,
          ...(flagString(flags, "expected-revision") !== undefined
            ? { expectedRevisionId: flagString(flags, "expected-revision") }
            : {}),
        });
      case "rollback":
        return exec("agents.revisions.rollback", {
          agentId: id,
          revisionId: flagString(flags, "revision"),
        });
      case "revisions":
        return exec("agents.revisions.list", { agentId: id });
      case "tools-get":
        return exec("agents.optional_builtin_tools.get", { agentId: id });
      case "tools-set":
        return exec("agents.optional_builtin_tools.set", {
          agentId: id,
          optionalBuiltinTools: flagList(flags, "tools") ?? [],
          publish: flagBoolean(flags, "publish") ?? false,
        });
      case "chat":
        return exec("agents.chat.send", {
          agentId: id,
          message: flagString(flags, "message"),
          ...(flagString(flags, "conversation")
            ? { conversationId: flagString(flags, "conversation") }
            : {}),
        });
      default:
        throw new ToolPlaneCliError(
          `Unknown agents subcommand: ${sub || "(missing)"}`,
        );
    }
  }

  if (domain === "providers") {
    const id = rest[0];
    switch (sub) {
      case "list":
        return exec("providers.list");
      case "get":
        return exec("providers.get", { providerId: id });
      case "create":
        return exec(
          "providers.create",
          buildInputWithJsonFallback(flags, {
            name: flagString(flags, "name"),
            format: flagString(flags, "format"),
            baseUrl: flagString(flags, "base-url"),
            apiKey: flagString(flags, "api-key"),
            models: flagList(flags, "models"),
          }),
        );
      case "update":
        return exec(
          "providers.update",
          buildInputWithJsonFallback(flags, {
            providerId: id,
            name: flagString(flags, "name"),
            format: flagString(flags, "format"),
            baseUrl: flagString(flags, "base-url"),
            apiKey: flagString(flags, "api-key"),
          }),
        );
      case "delete":
        return exec("providers.delete", { providerId: id });
      default:
        throw new ToolPlaneCliError(
          `Unknown providers subcommand: ${sub || "(missing)"}`,
        );
    }
  }

  if (domain === "mcp") {
    const id = rest[0];
    switch (sub) {
      case "list":
        return exec("mcp.list");
      case "get":
        return exec("mcp.get", { deploymentId: id });
      case "inspect":
        return exec("mcp.inspect_tools", { deploymentId: id });
      case "create": {
        const configFile = flagString(flags, "config-file");
        const configText = configFile
          ? readFileSync(configFile, "utf8")
          : flagString(flags, "config");
        return exec(
          "mcp.create",
          buildInputWithJsonFallback(flags, {
            configText,
            allowUnsafeHttp: flagBoolean(flags, "allow-http"),
            autoStart: flagBoolean(flags, "auto-start"),
          }),
        );
      }
      case "rename":
        return exec("mcp.rename", {
          deploymentId: id,
          name: flagString(flags, "name"),
        });
      case "start":
      case "stop":
      case "restart":
      case "rebuild":
        return exec("mcp.lifecycle", { deploymentId: id, action: sub });
      case "delete":
        return exec("mcp.delete", { deploymentId: id });
      default:
        throw new ToolPlaneCliError(
          `Unknown mcp subcommand: ${sub || "(missing)"}`,
        );
    }
  }

  if (domain === "plugins") {
    const id = rest[0];
    switch (sub) {
      case "sources":
        return exec("plugins.sources.list");
      case "catalog":
        return exec("plugins.catalog.list", buildInputWithJsonFallback(flags));
      case "installs":
        return exec("plugins.installs.list");
      case "install":
        return exec(
          "plugins.installs.install",
          buildInputWithJsonFallback(flags, { listingId: id }),
        );
      case "update":
        return exec("plugins.installs.update", { installId: id });
      case "remove":
        return exec("plugins.installs.remove", { installId: id });
      default:
        throw new ToolPlaneCliError(
          `Unknown plugins subcommand: ${sub || "(missing)"}`,
        );
    }
  }

  if (domain === "skills") {
    const id = rest[0];
    switch (sub) {
      case "list":
        return exec("skills.list");
      case "get":
        return exec("skills.get", { installId: id });
      case "create":
        return exec(
          "skills.create",
          buildInputWithJsonFallback(flags, {
            name: flagString(flags, "name"),
            description: flagString(flags, "description"),
            content: flagString(flags, "content"),
          }),
        );
      case "update":
        return exec(
          "skills.update",
          buildInputWithJsonFallback(flags, {
            installId: id,
            name: flagString(flags, "name"),
            description: flagString(flags, "description"),
            content: flagString(flags, "content"),
          }),
        );
      case "import-github":
        return exec("skills.import_github", {
          source: id || flagString(flags, "source"),
        });
      case "delete":
        return exec("skills.delete", { installId: id });
      default:
        throw new ToolPlaneCliError(
          `Unknown skills subcommand: ${sub || "(missing)"}`,
        );
    }
  }

  if (domain === "sandboxes") {
    const id = rest[0];
    switch (sub) {
      case "list":
        return exec("sandboxes.list");
      case "get":
        return exec("sandboxes.get", { sandboxId: id });
      case "rename":
        return exec("sandboxes.rename", {
          sandboxId: id,
          name: flagString(flags, "name"),
        });
      case "start":
      case "stop":
      case "restart":
        return exec("sandboxes.lifecycle", { sandboxId: id, action: sub });
      case "delete":
        return exec("sandboxes.delete", { sandboxId: id });
      default:
        throw new ToolPlaneCliError(
          `Unknown sandboxes subcommand: ${sub || "(missing)"}`,
        );
    }
  }

  if (domain === "knowledge") {
    const id = rest[0];
    switch (sub) {
      case "list":
        return exec("knowledge.list");
      case "get":
        return exec("knowledge.get", { knowledgeBaseId: id });
      case "create":
        return exec(
          "knowledge.create",
          buildInputWithJsonFallback(flags, {
            name: flagString(flags, "name"),
            providerId: flagString(flags, "provider"),
            embeddingModel: flagString(flags, "embedding-model"),
          }),
        );
      case "search":
        return exec("knowledge.search", {
          knowledgeBaseId: id,
          query: flagString(flags, "query"),
        });
      case "delete":
        return exec("knowledge.delete", { knowledgeBaseId: id });
      default:
        throw new ToolPlaneCliError(
          `Unknown knowledge subcommand: ${sub || "(missing)"}`,
        );
    }
  }

  if (domain === "assistants") {
    const id = rest[0];
    switch (sub) {
      case "list":
        return exec("assistants.list");
      case "create":
        return exec("assistants.create", buildInputWithJsonFallback(flags));
      case "update":
        return exec(
          "assistants.update",
          buildInputWithJsonFallback(flags, { assistantId: id }),
        );
      case "delete":
        return exec("assistants.delete", { assistantId: id });
      default:
        throw new ToolPlaneCliError(
          `Unknown assistants subcommand: ${sub || "(missing)"}`,
        );
    }
  }

  if (domain === "tokens") {
    const id = rest[0];
    switch (sub) {
      case "list": {
        const res = await client.listTokens(
          {
            scopeKind: flagString(flags, "scope"),
            includeRevoked: flagBoolean(flags, "include-revoked") ?? false,
          },
          flagString(flags, "workspace"),
        );
        printJson(res);
        return;
      }
      case "create": {
        const payload = buildInputWithJsonFallback(flags, {
          name: flagString(flags, "name"),
          scopeKind: flagString(flags, "scope"),
          deploymentIds: flagList(flags, "deployments"),
          agentIds: flagList(flags, "agents"),
          toolMode: flagString(flags, "tool-mode"),
          allowedTools: flagList(flags, "allowed-tools"),
          rpmLimit: flagNumber(flags, "rpm"),
          expiresInDays: flagNumber(flags, "expires-days"),
          expiresAt: flagString(flags, "expires-at"),
        });
        const res = await client.createToken(
          payload,
          flagString(flags, "workspace"),
        );
        printJson(res);
        return;
      }
      case "revoke": {
        const tokenId = id || flagString(flags, "id");
        const res = await client.revokeToken(
          tokenId,
          flagString(flags, "workspace"),
        );
        printJson(res);
        return;
      }
      default:
        throw new ToolPlaneCliError(
          `Unknown tokens subcommand: ${sub || "(missing)"}`,
        );
    }
  }

  if (domain === "logs") {
    switch (sub) {
      case "runs":
        return exec("logs.agent_runs", {
          limit: flagNumber(flags, "limit") ?? 25,
          ...(flagString(flags, "agent")
            ? { agentId: flagString(flags, "agent") }
            : {}),
        });
      case "mcp":
        return exec("logs.mcp_calls", {
          limit: flagNumber(flags, "limit") ?? 25,
          ...(flagString(flags, "deployment")
            ? { deploymentId: flagString(flags, "deployment") }
            : {}),
        });
      default:
        throw new ToolPlaneCliError(
          `Unknown logs subcommand: ${sub || "(missing)"}`,
        );
    }
  }

  throw new ToolPlaneCliError(
    `Unknown command: ${domain}. Run \`tp --help\` or \`tp catalog\`.`,
  );
}

async function runDoctor(client, config) {
  const checks = [];
  checks.push({
    name: "config",
    ok: Boolean(config.url),
    url: config.url || null,
    tokenConfigured: Boolean(config.token),
    tokenPreview: maskToken(config.token),
    workspace: config.workspace || null,
    ...(config.url ? {} : { message: "Missing ToolPlane URL." }),
  });

  let healthOk = false;
  if (config.url) {
    try {
      const health = await client.probePublicJson("/api/v1/health");
      healthOk = health.ok;
      checks.push({
        name: "health",
        ok: health.ok,
        status: health.status,
        detail: health.body,
      });
    } catch (error) {
      checks.push({
        name: "health",
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      });
    }

    try {
      const readiness = await client.probePublicJson("/api/v1/readiness");
      checks.push({
        name: "readiness",
        ok: readiness.ok,
        status: readiness.status,
        detail: readiness.body,
      });
    } catch (error) {
      checks.push({
        name: "readiness",
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  let authOk = false;
  if (config.url && config.token && healthOk) {
    try {
      const workspacesRes = await client.listWorkspaces();
      const workspaces = workspacesRes?.workspaces ?? [];
      authOk = true;
      checks.push({
        name: "auth",
        ok: true,
        workspaceCount: workspaces.length,
        workspaces: workspaces.map((w) => ({
          id: w.id,
          slug: w.slug,
          name: w.name,
        })),
      });
    } catch (error) {
      checks.push({
        name: "auth",
        ok: false,
        code: error instanceof ToolPlaneCliError ? error.code : "auth_error",
        status: error instanceof ToolPlaneCliError ? error.status : 0,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  } else {
    checks.push({
      name: "auth",
      ok: false,
      skipped: true,
      message: !config.token
        ? "Missing TOOLPLANE_TOKEN."
        : "Skipped because server health check failed.",
    });
  }

  if (authOk && config.workspace) {
    try {
      const wsRes = await client.execute("workspace.get");
      const ws = wsRes?.result ?? wsRes;
      checks.push({
        name: "workspace",
        ok: true,
        slug: ws?.slug ?? config.workspace,
        workspaceName: ws?.name ?? null,
        counts: ws?._count ?? null,
      });
    } catch (error) {
      checks.push({
        name: "workspace",
        ok: false,
        code:
          error instanceof ToolPlaneCliError ? error.code : "workspace_error",
        status: error instanceof ToolPlaneCliError ? error.status : 0,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  } else if (config.workspace) {
    checks.push({
      name: "workspace",
      ok: false,
      skipped: true,
      message: "Skipped because authentication failed.",
    });
  }

  const ok = checks.every((c) => c.ok);
  printJson({ ok, checks });
  if (!ok) {
    process.exitCode = 1;
  }
}

export async function runCli(argv = process.argv.slice(2)) {
  const { positionals, flags } = parseArgs(argv);
  const [cmd, sub, ...rest] = positionals;

  if (!cmd || flags.help || cmd === "help") {
    process.stdout.write(helpText());
    return;
  }

  if (cmd === "config") {
    const current = readStoredConfig();
    if (!sub || sub === "show") {
      const resolved = resolveClientConfig({
        url: flagString(flags, "url"),
        token: flagString(flags, "token"),
        workspace: flagString(flags, "workspace"),
      });
      printJson({
        configFile: configPath(),
        url: resolved.url || null,
        token: maskToken(resolved.token),
        workspace: resolved.workspace || null,
      });
      return;
    }
    if (sub === "set") {
      const next = {
        ...current,
        ...(flagString(flags, "url")
          ? { url: flagString(flags, "url").replace(/\/+$/, "") }
          : {}),
        ...(flagString(flags, "token")
          ? { token: flagString(flags, "token") }
          : {}),
        ...(flagString(flags, "workspace")
          ? { workspace: flagString(flags, "workspace") }
          : {}),
      };
      writeStoredConfig(next);
      printJson({ saved: true, configFile: configPath() });
      return;
    }
    if (sub === "clear") {
      writeStoredConfig({});
      printJson({ cleared: true, configFile: configPath() });
      return;
    }
    throw new ToolPlaneCliError(`Unknown config subcommand: ${sub}`);
  }

  const resolvedConfig = resolveClientConfig({
    url: flagString(flags, "url"),
    token: flagString(flags, "token"),
    workspace: flagString(flags, "workspace"),
  });
  const client = new ToolPlaneClient(resolvedConfig);

  if (cmd === "doctor") {
    await runDoctor(client, resolvedConfig);
    return;
  }

  if (cmd === "login") {
    const data = await client.listWorkspaces();
    const workspaces = data?.workspaces ?? [];
    const selectedWorkspace =
      resolvedConfig.workspace || workspaces[0]?.slug || "";
    writeStoredConfig({
      url: resolvedConfig.url,
      token: resolvedConfig.token,
      ...(selectedWorkspace ? { workspace: selectedWorkspace } : {}),
    });
    printJson({
      authenticated: true,
      url: resolvedConfig.url,
      defaultWorkspace: selectedWorkspace || null,
      workspaces: workspaces.map((w) => ({
        id: w.id,
        slug: w.slug,
        name: w.name,
      })),
    });
    return;
  }

  if (cmd === "mcp-server") {
    await runStdioMcpServer(client);
    return;
  }

  if (cmd === "workspaces") {
    printJson(await client.listWorkspaces());
    return;
  }

  if (cmd === "catalog") {
    printJson(await client.getCatalog(sub));
    return;
  }

  if (cmd === "call") {
    if (!sub) {
      throw new ToolPlaneCliError(
        "Usage: tp call <action> [--input '<json>' | --file <path>]",
      );
    }
    const input = readJsonInput(flags);
    const res = await client.execute(sub, input);
    printJson(res?.result ?? res);
    return;
  }

  await dispatchDomain(client, cmd, sub, rest, flags);
}
