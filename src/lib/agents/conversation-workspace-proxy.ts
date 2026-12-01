import { posix } from "node:path";
import {
  beginAgentConversationSandboxAccess,
  ensureAgentConversationSandbox,
} from "@/lib/agents/conversation-sandbox";
import { logSystemEvent } from "@/lib/observability/system";
import { runtimeCanOperate } from "@/lib/runtime/ownership-state";
import { withSandboxResponseLifetime } from "@/lib/sandboxes/response-access";

/**
 * `POST …/sandbox/wake`: start the session's own sandbox after it idled out,
 * so its files, terminal and browser panels can attach. The route has already
 * authorized the caller and the session's pinned revision; starting rechecks
 * the revision, mapping and environment credentials exactly as a turn does.
 */
export async function wakeConversationWorkspace(
  req: Request,
  identity: { workspaceId: string; agentId: string; conversationId: string },
) {
  if (req.method !== "POST")
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  if (!runtimeCanOperate())
    return Response.json(
      { error: "SANDBOX_RUNTIME_UNAVAILABLE" },
      { status: 503 },
    );
  try {
    await ensureAgentConversationSandbox(identity);
    return Response.json({ running: true });
  } catch (error) {
    logSystemEvent("work.sandbox_wake_failed", {
      domain: "agent",
      workspaceId: identity.workspaceId,
      error,
    });
    return Response.json({ error: "SANDBOX_WAKE_FAILED" }, { status: 409 });
  }
}

export async function proxyConversationWorkspace(
  req: Request,
  path: string[],
  resolve: () => Promise<{
    port: number;
    sandboxId: string;
    workspaceRoot: string;
  } | null>,
) {
  const targetPath =
    path[0] === "rpc" && path.length === 1
      ? "/"
      : path[0] === "terminal"
        ? `/terminal/session${path.length > 1 ? `/${path.slice(1).map(encodeURIComponent).join("/")}` : ""}`
        : null;
  if (!targetPath)
    return Response.json({ error: "Not found" }, { status: 404 });
  const target = await resolve();
  if (!target)
    return Response.json(
      { error: "Conversation workspace is unavailable" },
      { status: 404 },
    );
  let body = ["GET", "DELETE"].includes(req.method)
    ? undefined
    : await req.text();
  if (body && Buffer.byteLength(body) > 1_000_000)
    return Response.json({ error: "Request too large" }, { status: 413 });
  if (body) {
    try {
      const payload = JSON.parse(body);
      const scopedPath = (value: unknown) => {
        if (value !== undefined && typeof value !== "string")
          throw new Error("Invalid path");
        const relative = String(value ?? ".").replace(
          /^\/workspace(?:\/|$)/,
          "",
        );
        const normalized = posix.normalize(relative || ".");
        if (
          posix.isAbsolute(normalized) ||
          normalized === ".." ||
          normalized.startsWith("../")
        )
          throw new Error("Invalid path");
        return posix.relative(
          "/workspace",
          posix.join(target.workspaceRoot, normalized),
        );
      };
      if (
        path[0] === "terminal" &&
        path.length === 1 &&
        req.method === "POST"
      ) {
        payload.cwd = scopedPath(payload.cwd);
      } else if (path[0] === "rpc" && payload.method === "tools/call") {
        const params = payload.params;
        const args = params.arguments ?? {};
        if (
          [
            "list_dir",
            "read_file",
            "download_file",
            "write_file",
            "delete_file",
          ].includes(params.name)
        ) {
          const scoped = scopedPath(args.path);
          const root = posix.relative("/workspace", target.workspaceRoot);
          // Runtime state (Pi sessions, Agent HOME logins) is never a user file.
          if (scoped.split("/").includes(".toolplane"))
            throw new Error("Invalid path");
          params.arguments = { ...args, path: scoped, root };
        } else if (["shell_exec", "process_exec"].includes(params.name))
          params.arguments = { ...args, cwd: scopedPath(args.cwd) };
      }
      body = JSON.stringify(payload);
    } catch {
      return Response.json(
        { error: "Invalid workspace request" },
        { status: 400 },
      );
    }
  }
  const release = beginAgentConversationSandboxAccess(target.sandboxId);
  let timer: NodeJS.Timeout | undefined;
  const revoked = new AbortController();
  const signal = AbortSignal.any([req.signal, revoked.signal]);
  const done = () => {
    clearInterval(timer);
    release();
  };
  try {
    return await withSandboxResponseLifetime(signal, done, async () => {
      const stream = req.method === "GET" && path.at(-1) === "stream";
      const upstream = await fetch(
        `http://127.0.0.1:${target.port}${targetPath}`,
        {
          method: req.method,
          headers: {
            accept: req.headers.get("accept") ?? "*/*",
            ...(body !== undefined
              ? {
                  "content-type":
                    req.headers.get("content-type") ?? "application/json",
                }
              : {}),
          },
          body,
          cache: "no-store",
          signal: stream
            ? signal
            : AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        },
      );
      if (stream && upstream.body && !signal.aborted) {
        let checking = false;
        const revalidate = async () => {
          if (checking || signal.aborted) return;
          checking = true;
          try {
            const current = await resolve();
            if (
              current?.sandboxId === target.sandboxId &&
              current.port === target.port &&
              current.workspaceRoot === target.workspaceRoot
            )
              return;
          } catch {
            // Authorization or mapping failures revoke the existing stream too.
          } finally {
            checking = false;
          }
          revoked.abort();
        };
        timer = setInterval(() => void revalidate(), 15_000);
        timer.unref?.();
      }
      return new Response(upstream.body, {
        status: upstream.status,
        headers: {
          "content-type":
            upstream.headers.get("content-type") ?? "application/json",
          ...(stream
            ? {
                "cache-control": "no-cache, no-transform",
                "x-accel-buffering": "no",
              }
            : {}),
        },
      });
    });
  } catch {
    return Response.json(
      { error: "Conversation workspace is unreachable" },
      { status: 502 },
    );
  }
}
