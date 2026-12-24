import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDualClockWatchdog } from "../../scripts/mcp-common-watchdog.mjs";
import { sessionHttp } from "../../scripts/mcp-session-http.mjs";
import {
  CallWatchdogTimeoutError,
  consumeMcpSseStream,
  createCallWatchdog,
  extractMcpProgressNotification,
} from "@/lib/process/call-watchdog";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("dual-clock watchdog & progress renewal", () => {
  it("expires on idle timeout when no progress arrives", async () => {
    const watchdog = createDualClockWatchdog(45, 300, { label: "idle-test" });
    await expect(watchdog.race(sleep(200))).rejects.toMatchObject({
      code: "MCP_IDLE_TIMEOUT",
      timeoutKind: "idle",
    });
    expect(watchdog.signal.aborted).toBe(true);
  });

  it("renews idle clock on progress and enforces max ceiling", async () => {
    const watchdog = createDualClockWatchdog(60, 170, { label: "renew-test" });
    const timer = setInterval(() => {
      watchdog.progress();
    }, 30);
    cleanups.push(() => clearInterval(timer));

    // After 100ms (past 60ms idle), watchdog is still alive because progress renewed it.
    await sleep(100);
    expect(watchdog.isDone).toBe(false);
    expect(watchdog.signal.aborted).toBe(false);

    // Beyond 170ms max ceiling, progress cannot extend past hard max.
    await expect(watchdog.race(sleep(200))).rejects.toMatchObject({
      code: "MCP_MAX_TIMEOUT",
      timeoutKind: "max",
    });
    clearInterval(timer);
  });

  it("createCallWatchdog aborts with CallWatchdogTimeoutError on idle and max", async () => {
    const idleReasons: string[] = [];
    const idleDog = createCallWatchdog({
      idleTimeoutMs: 40,
      maxTimeoutMs: 250,
      label: "ts-idle",
      onTimeout: (r) => idleReasons.push(r),
    });
    await sleep(80);
    expect(idleDog.timedOut).toBe("idle");
    expect(idleReasons).toEqual(["idle"]);
    expect(idleDog.signal.reason).toBeInstanceOf(CallWatchdogTimeoutError);
    expect((idleDog.signal.reason as CallWatchdogTimeoutError).kind).toBe(
      "idle",
    );

    const maxDog = createCallWatchdog({
      idleTimeoutMs: 60,
      maxTimeoutMs: 140,
      label: "ts-max",
    });
    const pinger = setInterval(() => {
      maxDog.progress();
    }, 25);
    cleanups.push(() => clearInterval(pinger));
    await sleep(90);
    expect(maxDog.isDone).toBe(false);
    await sleep(90);
    clearInterval(pinger);
    expect(maxDog.timedOut).toBe("max");
    expect((maxDog.signal.reason as CallWatchdogTimeoutError).kind).toBe("max");
  });

  it("consumes MCP SSE progress notifications and final response frames", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              method: "notifications/progress",
              params: {
                progressToken: "tok-1",
                progress: 1,
                total: 2,
                message: "step 1",
              },
            })}\n\n`,
          ),
        );
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              jsonrpc: "2.0",
              id: 7,
              result: { content: [{ type: "text", text: "ok" }] },
            })}\n\n`,
          ),
        );
        controller.close();
      },
    });

    const messages: unknown[] = [];
    await consumeMcpSseStream(stream, {
      onMessage: (msg) => {
        messages.push(msg);
      },
    });
    expect(messages).toHaveLength(2);
    expect(extractMcpProgressNotification(messages[0])).toEqual({
      progressToken: "tok-1",
      progress: 1,
      total: 2,
      message: "step 1",
    });
    expect(extractMcpProgressNotification(messages[1])).toBeNull();
  });

  it("renews sessionHttp call idle timeout on notifications/progress up to maxCallLifetimeMs", async () => {
    const server = createServer((req, res) => {
      void sessionHttp(
        req,
        res,
        async ({ onmessage }: { onmessage: (msg: unknown) => void }) => ({
          async send(msg: {
            id?: string | number;
            method?: string;
            params?: { name?: string; _meta?: { progressToken?: string } };
          }) {
            if (msg.method === "initialize") {
              onmessage({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: "2025-06-18",
                  capabilities: {},
                  serverInfo: { name: "mock-session", version: "1.0.0" },
                },
              });
              return;
            }
            if (msg.method === "tools/call") {
              const mode = msg.params?.name;
              const token = msg.params?._meta?.progressToken;
              if (mode === "with_progress") {
                let tick = 0;
                const iv = setInterval(() => {
                  tick += 1;
                  onmessage({
                    jsonrpc: "2.0",
                    method: "notifications/progress",
                    params: {
                      progressToken: token,
                      progress: tick,
                      total: 4,
                      message: `tick ${tick}`,
                    },
                  });
                  if (tick >= 4) {
                    clearInterval(iv);
                    onmessage({
                      jsonrpc: "2.0",
                      id: msg.id,
                      result: { ok: true },
                    });
                  }
                }, 40);
                cleanups.push(() => clearInterval(iv));
              }
            }
          },
          async close() {},
        }),
        { idleTimeoutMs: 110, maxCallLifetimeMs: 320 },
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const ownerHeader = { "X-ToolPlane-MCP-Owner": "owner-1" };

    const initRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        ...ownerHeader,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id") ?? "";
    expect(sessionId).not.toBe("");

    // Progress call lasts ~160ms (> 110ms idle) and completes cleanly.
    const progressRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        ...ownerHeader,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "Mcp-Session-Id": sessionId,
        "Mcp-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "with_progress",
          arguments: {},
          _meta: { progressToken: "prog-session-1" },
        },
      }),
    });
    expect(progressRes.status).toBe(200);
    const progressBody = await progressRes.text();
    expect(progressBody).toContain('"ok":true');
    expect(progressBody).toContain("notifications/progress");

    // Silent call exceeds 110ms idle timeout -> JSON-RPC timeout error.
    const silentRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        ...ownerHeader,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "Mcp-Session-Id": sessionId,
        "Mcp-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "silent_hang", arguments: {} },
      }),
    });
    expect(silentRes.status).toBe(200);
    const silentBody = await silentRes.text();
    expect(silentBody).toContain("MCP_REQUEST_TIMEOUT");
  });

  it("sessionHttp does NOT renew idle timer when notifications/progress has a mismatched progressToken", async () => {
    const server = createServer((req, res) => {
      void sessionHttp(
        req,
        res,
        async ({ onmessage }: { onmessage: (msg: unknown) => void }) => {
          const timers: Array<ReturnType<typeof setInterval>> = [];
          return {
            async send(msg: {
              id?: string | number;
              method?: string;
              params?: { name?: string };
            }) {
              if (msg.method === "initialize") {
                onmessage({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    protocolVersion: "2025-06-18",
                    capabilities: {},
                    serverInfo: { name: "mock-session", version: "1.0.0" },
                  },
                });
                return;
              }
              if (msg.method === "tools/call") {
                const iv = setInterval(() => {
                  // Emit progress for a DIFFERENT token than the call's token!
                  onmessage({
                    jsonrpc: "2.0",
                    method: "notifications/progress",
                    params: {
                      progressToken: "mismatched-token",
                      progress: 1,
                      total: 10,
                    },
                  });
                }, 30);
                timers.push(iv);
                cleanups.push(() => clearInterval(iv));
              }
            },
            async close() {
              for (const iv of timers) clearInterval(iv);
            },
          };
        },
        { idleTimeoutMs: 110, maxCallLifetimeMs: 400 },
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const ownerHeader = { "X-ToolPlane-MCP-Owner": "owner-mismatch" };

    const initRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        ...ownerHeader,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
        },
      }),
    });
    const sessionId = initRes.headers.get("mcp-session-id") ?? "";

    const callRes = await fetch(baseUrl, {
      method: "POST",
      headers: {
        ...ownerHeader,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "Mcp-Session-Id": sessionId,
        "Mcp-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "mismatch_call",
          arguments: {},
          _meta: { progressToken: "expected-token" },
        },
      }),
    });
    expect(callRes.status).toBe(200);
    const body = await callRes.text();
    expect(body).toContain("MCP_REQUEST_TIMEOUT");
  });

  it("mcp-stdio-bridge renews idle timeout on child notifications/progress and streams SSE", async () => {
    const childScript = `
      let buf = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        buf += chunk;
        const lines = buf.split("\\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const req = JSON.parse(line);
          if (req.method === "initialize") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "stdio-mock", version: "1.0.0" } } }) + "\\n");
          } else if (req.method === "tools/call" && req.params?.name === "slow_with_progress") {
            const token = req.params?._meta?.progressToken;
            let count = 0;
            const t = setInterval(() => {
              count += 1;
              process.stdout.write(JSON.stringify({
                jsonrpc: "2.0",
                method: "notifications/progress",
                params: { progressToken: token, progress: count, total: 3, message: "working " + count }
              }) + "\\n");
              if (count >= 3) {
                clearInterval(t);
                process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: "finished" }] } }) + "\\n");
              }
            }, 55);
          }
        }
      });
    `;

    const bridgePath = resolve(process.cwd(), "scripts/mcp-stdio-bridge.mjs");
    const proc = spawn(process.execPath, [bridgePath], {
      env: {
        ...process.env,
        MCP_COMMAND: process.execPath,
        MCP_ARGS: JSON.stringify(["-e", childScript]),
        MCP_PORT: "0",
        MCP_CALL_IDLE_TIMEOUT_MS: "130",
        MCP_CALL_MAX_TIMEOUT_MS: "1000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    cleanups.push(async () => {
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
        await once(proc, "exit").catch(() => undefined);
      }
    });

    const port = await new Promise<number>((resolvePort, rejectPort) => {
      let stdoutBuf = "";
      let stderrBuf = "";
      const timer = setTimeout(
        () => rejectPort(new Error(`Bridge startup timed out: ${stderrBuf}`)),
        4000,
      );
      proc.stdout.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        const match = /LISTENING\s+(\d+)/.exec(stdoutBuf);
        if (match) {
          clearTimeout(timer);
          resolvePort(Number(match[1]));
        }
      });
      proc.stderr.on("data", (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8");
      });
      proc.once("exit", (code) => {
        clearTimeout(timer);
        rejectPort(new Error(`Bridge exited (${code}): ${stderrBuf}`));
      });
    });

    const url = `http://127.0.0.1:${port}`;

    // 1. slow_with_progress (~165ms > 130ms idle) succeeds and emits SSE notifications/progress frames.
    const sseRes = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "X-ToolPlane-Stream-Progress": "true",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "slow_with_progress",
          arguments: {},
          _meta: { progressToken: "stdio-tok-1" },
        },
      }),
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    expect(sseRes.body).toBeTruthy();

    const frames: unknown[] = [];
    if (sseRes.body) {
      await consumeMcpSseStream(sseRes.body, {
        onMessage: (m) => {
          frames.push(m);
        },
      });
    }
    const progressFrames = frames
      .map((f) => extractMcpProgressNotification(f))
      .filter((x) => x !== null);
    expect(progressFrames.length).toBe(3);
    expect(progressFrames[2]?.progress).toBe(3);
    expect(frames.at(-1)).toMatchObject({
      jsonrpc: "2.0",
      id: 10,
      result: { content: [{ type: "text", text: "finished" }] },
    });

    // 2. silent_slow hits the 130ms idle timeout -> JSON-RPC idle timeout error.
    const timeoutRes = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "silent_slow",
          arguments: {},
          _meta: { progressToken: "stdio-tok-2" },
        },
      }),
    });
    expect(timeoutRes.status).toBe(200);
    const timeoutJson = (await timeoutRes.json()) as {
      error?: { message?: string };
    };
    expect(timeoutJson.error?.message).toBe("timeout: tools/call");
  });
});
