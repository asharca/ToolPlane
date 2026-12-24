// @vitest-environment node
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkDockerAndRunsc,
  checkNodeVersion,
  checkRequiredEnv,
  compareSemver,
  runPreflight,
} from "../../scripts/preflight.mjs";

const PREFLIGHT_SCRIPT = resolve(process.cwd(), "scripts/preflight.mjs");

describe("Environment preflight script", () => {
  it("compares semver versions accurately", () => {
    expect(compareSemver("26.12.1", "26.12.1")).toBe(0);
    expect(compareSemver("26.13.0", "26.12.1")).toBe(1);
    expect(compareSemver("26.12.0", "26.12.1")).toBe(-1);
    expect(checkNodeVersion("26.12.1", "26.12.1").ok).toBe(true);
    expect(checkNodeVersion("24.0.0", "26.12.1").ok).toBe(false);
  });

  it("checks required environment variables", () => {
    const missing = checkRequiredEnv({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://localhost/db",
    });
    expect(missing.ok).toBe(false);
    expect(missing.missing).toEqual(["AUTH_SECRET", "NEXT_PUBLIC_APP_URL"]);

    const complete = checkRequiredEnv({
      NODE_ENV: "test",
      DATABASE_URL: "postgres://localhost/db",
      AUTH_SECRET: "secret",
      NEXT_PUBLIC_APP_URL: "http://127.0.0.1:3000",
    });
    expect(complete.ok).toBe(true);
    expect(complete.missing).toEqual([]);
  });

  it("reports Restricted Dev Mode when runsc is absent without inventing fake env vars", async () => {
    const dockerWithoutRunsc = checkDockerAndRunsc((() =>
      JSON.stringify({
        runc: { path: "runc" },
      })) as unknown as Parameters<typeof checkDockerAndRunsc>[0]);
    expect(dockerWithoutRunsc.docker.ok).toBe(true);
    expect(dockerWithoutRunsc.runsc.ok).toBe(false);

    const report = await runPreflight({
      loadEnv: false,
      nodeVersion: "26.12.1",
      env: {
        NODE_ENV: "test",
        DATABASE_URL: "postgres://mcp:mcp@127.0.0.1:5433/toolplane",
        AUTH_SECRET: "test-secret",
        NEXT_PUBLIC_APP_URL: "http://127.0.0.1:3000",
      },
      postgresChecker: async () => ({
        postgres: { name: "postgres", ok: true, message: "ok" },
        pgvector: {
          name: "pgvector",
          ok: true,
          version: "0.8.0",
          message: "ok",
        },
      }),
      dockerChecker: () => dockerWithoutRunsc,
    });

    expect(report.mode).toBe("restricted_dev");
    expect(report.ok).toBe(true);
    expect(report.coreReady).toBe(true);
    expect(report.sandboxReady).toBe(false);
    const joinedGuidance = report.guidance.join("\n");
    expect(joinedGuidance).toContain("Restricted Dev Mode");
    expect(joinedGuidance).not.toContain("TOOLPLANE_DEV_ALLOW_RUNC");
  });

  it("reports full mode when Docker + runsc + pgvector are ready and strict fails in restricted mode", async () => {
    const full = await runPreflight({
      loadEnv: false,
      strict: true,
      nodeVersion: "26.12.1",
      env: {
        NODE_ENV: "test",
        DATABASE_URL: "postgres://mcp:mcp@127.0.0.1:5433/toolplane",
        AUTH_SECRET: "test-secret",
        NEXT_PUBLIC_APP_URL: "http://127.0.0.1:3000",
      },
      postgresChecker: async () => ({
        postgres: { name: "postgres", ok: true, message: "ok" },
        pgvector: {
          name: "pgvector",
          ok: true,
          version: "0.8.0",
          message: "ok",
        },
      }),
      dockerChecker: () =>
        checkDockerAndRunsc((() =>
          JSON.stringify({
            runc: { path: "runc" },
            runsc: { path: "/usr/bin/runsc" },
          })) as unknown as Parameters<typeof checkDockerAndRunsc>[0]),
    });

    expect(full.mode).toBe("full");
    expect(full.ok).toBe(true);
    expect(full.sandboxReady).toBe(true);

    const strictMissing = await runPreflight({
      loadEnv: false,
      strict: true,
      nodeVersion: "26.12.1",
      env: {
        NODE_ENV: "test",
        DATABASE_URL: "postgres://mcp:mcp@127.0.0.1:5433/toolplane",
        AUTH_SECRET: "test-secret",
        NEXT_PUBLIC_APP_URL: "http://127.0.0.1:3000",
      },
      postgresChecker: async () => ({
        postgres: { name: "postgres", ok: true, message: "ok" },
        pgvector: {
          name: "pgvector",
          ok: true,
          version: "0.8.0",
          message: "ok",
        },
      }),
      dockerChecker: () =>
        checkDockerAndRunsc(() => {
          throw new Error("docker socket unreachable");
        }),
    });
    expect(strictMissing.mode).toBe("restricted_dev");
    expect(strictMissing.ok).toBe(false);
  });

  it("prints help output cleanly via CLI", () => {
    const out = execFileSync(process.execPath, [PREFLIGHT_SCRIPT, "--help"], {
      encoding: "utf8",
    });
    expect(out).toContain("--json");
    expect(out).toContain("--strict");
  });
});
