import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

const REQUIRED_NODE_VERSION = "26.12.1";
const REQUIRED_ENV_VARS = [
  "DATABASE_URL",
  "AUTH_SECRET",
  "NEXT_PUBLIC_APP_URL",
];

export function parseSemverTuple(version) {
  const cleaned = String(version ?? "")
    .trim()
    .replace(/^v/, "")
    .split(/[-+]/)[0];
  const parts = cleaned.split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length < 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) {
    return null;
  }
  return [parts[0], parts[1], parts[2]];
}

export function compareSemver(actual, minimum) {
  const a = parseSemverTuple(actual);
  const b = parseSemverTuple(minimum);
  if (!a || !b) return -1;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] > b[i]) return 1;
    if (a[i] < b[i]) return -1;
  }
  return 0;
}

export function parsePreflightArgs(argv = process.argv.slice(2)) {
  const args = new Set(argv);
  return {
    json: args.has("--json"),
    strict: args.has("--strict"),
    help: args.has("--help") || args.has("-h"),
  };
}

export function loadDotEnvFile(cwd = process.cwd(), env = process.env) {
  const envPath = join(cwd, ".env");
  if (!existsSync(envPath)) return false;
  const content = readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!Object.hasOwn(env, key) || !env[key]) {
      env[key] = value;
    }
  }
  return true;
}

export function checkNodeVersion(
  actualVersion = process.versions.node,
  requiredVersion = REQUIRED_NODE_VERSION,
) {
  const ok = compareSemver(actualVersion, requiredVersion) >= 0;
  return {
    name: "node",
    ok,
    actual: actualVersion,
    required: `>=${requiredVersion}`,
    message: ok
      ? `Node.js ${actualVersion} satisfies >=${requiredVersion}.`
      : `Node.js ${actualVersion} is below required >=${requiredVersion}.`,
  };
}

export function checkRequiredEnv(env = process.env) {
  const missing = REQUIRED_ENV_VARS.filter(
    (name) => !String(env[name] ?? "").trim(),
  );
  return {
    name: "env",
    ok: missing.length === 0,
    required: REQUIRED_ENV_VARS,
    missing,
    message:
      missing.length === 0
        ? "All required environment variables are set."
        : `Missing required environment variables: ${missing.join(", ")}. Copy .env.example to .env and configure them.`,
  };
}

export async function checkPostgresAndVector(databaseUrl) {
  if (!databaseUrl) {
    return {
      postgres: {
        name: "postgres",
        ok: false,
        message: "Skipped because DATABASE_URL is not set.",
      },
      pgvector: {
        name: "pgvector",
        ok: false,
        version: null,
        message: "Skipped because DATABASE_URL is not set.",
      },
    };
  }

  const client = new pg.Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 3_000,
  });

  try {
    await client.connect();
    await client.query("SELECT 1");
    const ext = await client.query(
      "SELECT extversion FROM pg_extension WHERE extname = 'vector'",
    );
    const version = ext.rows[0]?.extversion ?? null;
    return {
      postgres: {
        name: "postgres",
        ok: true,
        message: "PostgreSQL connection succeeded.",
      },
      pgvector: {
        name: "pgvector",
        ok: Boolean(version),
        version,
        message: version
          ? `pgvector extension v${version} is installed.`
          : "pgvector extension ('vector') is not installed. Run `CREATE EXTENSION IF NOT EXISTS vector;` or `pnpm exec prisma migrate deploy`.",
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      postgres: {
        name: "postgres",
        ok: false,
        message: `PostgreSQL connection failed: ${message}`,
      },
      pgvector: {
        name: "pgvector",
        ok: false,
        version: null,
        message: "pgvector check skipped because PostgreSQL is unreachable.",
      },
    };
  } finally {
    await client.end().catch(() => undefined);
  }
}

export function checkDockerAndRunsc(execFn = execFileSync) {
  try {
    const raw = execFn("docker", ["info", "--format", "{{json .Runtimes}}"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let runtimes = {};
    try {
      const parsed = JSON.parse(String(raw || "{}").trim() || "{}");
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        runtimes = parsed;
      }
    } catch {
      runtimes = {};
    }
    const runtimeNames = Object.keys(runtimes);
    const hasRunsc = Object.hasOwn(runtimes, "runsc");

    return {
      docker: {
        name: "docker",
        ok: true,
        runtimes: runtimeNames,
        message: `Docker daemon is running (runtimes: ${runtimeNames.join(", ") || "default"}).`,
      },
      runsc: {
        name: "runsc",
        ok: hasRunsc,
        message: hasRunsc
          ? "gVisor `runsc` OCI runtime is registered with Docker."
          : "gVisor `runsc` runtime is not registered in Docker. ToolPlane will operate in Restricted Dev Mode (Web/API, ChatAssistant, Remote MCP, and DB unit/integration tests work; Agent gVisor sandbox execution requires `runsc`).",
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      docker: {
        name: "docker",
        ok: false,
        runtimes: [],
        message: `Docker daemon unavailable: ${message}`,
      },
      runsc: {
        name: "runsc",
        ok: false,
        message:
          "gVisor `runsc` unavailable because Docker daemon is not reachable. ToolPlane will operate in Restricted Dev Mode until Docker + `runsc` are configured.",
      },
    };
  }
}

export async function runPreflight(options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  if (options.loadEnv !== false) {
    loadDotEnvFile(cwd, env);
  }

  let requiredNode = REQUIRED_NODE_VERSION;
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
    const match = /(\d+\.\d+\.\d+)/.exec(String(pkg?.engines?.node ?? ""));
    if (match) requiredNode = match[1];
  } catch {
    // Default to REQUIRED_NODE_VERSION
  }

  const nodeCheck = checkNodeVersion(
    options.nodeVersion ?? process.versions.node,
    requiredNode,
  );
  const envCheck = checkRequiredEnv(env);
  const dbChecks = await (
    options.postgresChecker ?? ((url) => checkPostgresAndVector(url))
  )(env.DATABASE_URL);
  const dockerChecks = (options.dockerChecker ?? checkDockerAndRunsc)();

  const checks = [
    nodeCheck,
    envCheck,
    dbChecks.postgres,
    dbChecks.pgvector,
    dockerChecks.docker,
    dockerChecks.runsc,
  ];

  const coreOk =
    nodeCheck.ok && envCheck.ok && dbChecks.postgres.ok && dbChecks.pgvector.ok;
  const sandboxReady = dockerChecks.docker.ok && dockerChecks.runsc.ok;
  const mode = !coreOk ? "blocked" : sandboxReady ? "full" : "restricted_dev";

  const guidance = [];
  if (!dockerChecks.runsc.ok) {
    guidance.push(
      "Restricted Dev Mode: Web/API console, ChatAssistant, Remote MCP, and DB unit/integration tests work without `runsc`, while isolated Agent gVisor sandbox execution remains disabled until `runsc` is installed.",
    );
    guidance.push(
      "Install gVisor `runsc` (https://gvisor.dev/docs/user_guide/install/) and register it in /etc/docker/daemon.json, then verify with `docker run --rm --runtime=runsc hello-world`.",
    );
  }

  return {
    ok: options.strict ? mode === "full" : coreOk,
    mode,
    coreReady: coreOk,
    sandboxReady,
    checks,
    guidance,
  };
}

function printHumanReport(report) {
  process.stdout.write("ToolPlane Environment Preflight\n");
  process.stdout.write("================================\n");
  for (const check of report.checks) {
    const tag = check.ok
      ? "[PASS]"
      : check.name === "docker" || check.name === "runsc"
        ? "[WARN]"
        : "[FAIL]";
    process.stdout.write(`${tag} ${check.name}: ${check.message}\n`);
  }
  process.stdout.write(`\nMode: ${report.mode}\n`);
  if (report.guidance.length) {
    process.stdout.write("\nGuidance:\n");
    for (const line of report.guidance) {
      process.stdout.write(`- ${line}\n`);
    }
  }
}

async function main() {
  const args = parsePreflightArgs();
  if (args.help) {
    process.stdout.write(
      "Usage: node scripts/preflight.mjs [--json] [--strict]\n",
    );
    return;
  }
  const report = await runPreflight({ strict: args.strict });
  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    printHumanReport(report);
  }
  if (!report.ok) {
    process.exitCode = 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
