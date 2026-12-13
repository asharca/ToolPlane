// @vitest-environment node
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const CLI_BIN = resolve(process.cwd(), "packages/cli/bin/tp.mjs");

describe("@toolplane/cli", () => {
  it("prints help text cleanly", () => {
    const out = execFileSync(process.execPath, [CLI_BIN, "--help"], {
      encoding: "utf8",
    });
    expect(out).toContain("ToolPlane CLI (@toolplane/cli)");
    expect(out).toContain("tp catalog [domain]");
    expect(out).toContain("tp mcp-server");
  });

  it("responds to MCP initialize and tools/list over stdio", () => {
    const input = [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      }),
    ].join("\n");

    const out = execFileSync(process.execPath, [CLI_BIN, "mcp-server"], {
      encoding: "utf8",
      input: `${input}\n`,
      env: { ...process.env, TOOLPLANE_URL: "http://127.0.0.1:3000" },
    });

    const lines = out
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    expect(lines).toHaveLength(2);
    const init = JSON.parse(lines[0]);
    const list = JSON.parse(lines[1]);
    expect(init.result.serverInfo.name).toBe("toolplane-cli-mcp");
    const toolNames = list.result.tools.map((t: { name: string }) => t.name);
    expect(toolNames).toEqual([
      "tp_workspaces",
      "tp_catalog",
      "tp_resources",
      "tp_execute",
    ]);
  });
});
