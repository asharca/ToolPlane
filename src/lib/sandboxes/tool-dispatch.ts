import "server-only";
import {
  CallToolResultSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { listMcpTools, mcpRpc } from "@/lib/process/mcp-client";
import { effectiveStatus, livePort } from "@/lib/process/supervisor";
import { beginWorkspaceOperation } from "@/lib/workspace/operation-gate";
import {
  acquireSandboxExecutionLease,
  withSandboxExecutionLease,
} from "@/lib/agents/sandbox-execution-gate";
import { withSandboxResponseLifetime } from "./response-access";
import {
  isMcpToolExposedToAi,
  mcpToolPolicyFromStored,
  type StoredMcpToolPolicy,
} from "@/lib/workspace/mcp-tool-exposure";
import { isSandboxMcpTool } from "./mcp-policy";
import { db } from "@/lib/db";
import { enqueueSandboxOperation } from "./lifecycle";
import { beginAgentConversationSandboxAccess } from "./activity";
import {
  canAutoRecoverVm,
  recordVmAutoRecoveryFailure,
  runVmLifecycle,
} from "./vm/lifecycle";
import { computerSetupProgress } from "./vm/setup";
import { sandboxToolCatalog } from "../../../scripts/sandbox-tool-catalog.mjs";
import { vmScreenUserControlled } from "./connector-broker";

/** Below the agent runtime's sandbox proxy timeout, so the wait reports itself. */
const USER_CONTROL_WAIT_MS = 150_000;

/** Sandbox row shape needed to list or invoke its runtime tools. */
export type DispatchableSandbox = {
  id: string;
  kind?: string;
  config?: unknown;
  workspaceId: string;
  deploymentId: string;
  deployment: StoredMcpToolPolicy & { status: string };
};

export const sandboxToolError = (message: string): CallToolResult => ({
  content: [{ type: "text", text: message }],
  isError: true,
});

const unconfirmedReply = () =>
  sandboxToolError(
    "Sandbox reply unavailable. The operation may have executed; inspect state before retrying. Do not retry mutations blindly.",
  );

function running(sandbox: DispatchableSandbox): boolean {
  return (
    effectiveStatus(sandbox.deploymentId, sandbox.deployment.status) ===
    "running"
  );
}

function permitted(
  sandbox: DispatchableSandbox,
  allowed: readonly string[],
  name: string,
): boolean {
  return (
    isSandboxMcpTool(name) &&
    allowed.includes(name) &&
    isMcpToolExposedToAi(mcpToolPolicyFromStored(sandbox.deployment), name)
  );
}

/** Listing never powers on a guest. Its static schemas match the live bridge. */
export async function listSandboxTools(
  sandbox: DispatchableSandbox,
  allowed: readonly string[],
  signal?: AbortSignal,
) {
  if (!running(sandbox)) {
    const status = sandbox.deployment.status;
    if (
      sandbox.kind === "vm" &&
      (["stopped", "provisioning"].includes(status) ||
        (status === "error" && canAutoRecoverVm(sandbox)))
    )
      return sandboxToolCatalog(sandbox.kind).filter((tool) =>
        permitted(sandbox, allowed, tool.name),
      );
    return [];
  }
  // Sandbox runtime catalogs are fixed code, never persisted per deployment.
  const tools = await listMcpTools(sandbox.deploymentId, {
    signal,
    persistCatalog: false,
  });
  return tools.filter((tool) => permitted(sandbox, allowed, tool.name));
}

async function ensureSandboxRunningForDispatch(
  sandbox: DispatchableSandbox,
  allowed: readonly string[],
  name: string,
  authorizeWake?: () => Promise<boolean>,
): Promise<string | null> {
  if (!permitted(sandbox, allowed, name)) return "Tool not authorized.";
  if (sandbox.kind === "vm" && sandbox.deployment.status === "provisioning")
    return "The computer is still being created. Retry shortly. No command was submitted.";
  const wake =
    sandbox.kind === "vm" &&
    authorizeWake &&
    (sandbox.deployment.status === "stopped" ||
      (sandbox.deployment.status === "error" && canAutoRecoverVm(sandbox)))
      ? authorizeWake
      : undefined;
  if (!running(sandbox) && !wake) {
    if (sandbox.kind === "vm" && sandbox.deployment.status === "error")
      return "The dedicated computer is offline or in an error state and could not be woken. No command was submitted.";
    return "Sandbox is stopped, unavailable or under maintenance. No command was submitted.";
  }
  if (wake && !running(sandbox)) {
    const ready = await enqueueSandboxOperation(
      sandbox.workspaceId,
      sandbox.id,
      async () => {
        const current = await db.sandbox.findFirst({
          where: {
            id: sandbox.id,
            workspaceId: sandbox.workspaceId,
            kind: "vm",
          },
          include: {
            deployment: true,
            sshServer: { select: { sandboxId: true } },
          },
        });
        if (!current || !permitted(current, allowed, name) || !(await wake()))
          return false;
        if (current.deployment.status === "stopped") {
          await runVmLifecycle(current, "start");
        } else if (current.deployment.status === "error") {
          if (!current.sshServer || !canAutoRecoverVm(current)) return false;
          try {
            await runVmLifecycle(current, "start");
          } catch {
            recordVmAutoRecoveryFailure(current.id);
            return false;
          }
        } else if (!running(current)) {
          return false;
        }
        return true;
      },
    );
    if (!ready || !(await wake()))
      return "Sandbox unavailable or grant revoked. No command was submitted.";
  }
  return null;
}

function vmSetupBlockingError(sandbox: DispatchableSandbox): string | null {
  const setup =
    sandbox.kind === "vm" ? computerSetupProgress(sandbox.id) : null;
  if (!setup?.blocking) return null;
  const progress = setup.total
    ? ` (${setup.current}/${setup.total}: ${setup.name})`
    : "";
  return `The computer is running its setup scripts${progress}. Retry in a minute. No command was submitted.`;
}

/** Stream one binary sandbox file transfer under the same permission, wake, lease, and access invariants as tool RPCs. */
export async function dispatchSandboxFileTransfer(options: {
  sandbox: DispatchableSandbox;
  allowed: readonly string[];
  direction: "pull" | "push";
  path: string;
  maxBytes: number;
  req: Request;
  authorizeWake?: () => Promise<boolean>;
}): Promise<Response> {
  const { sandbox, allowed, direction, path, maxBytes, req, authorizeWake } =
    options;
  const toolName = direction === "pull" ? "download_file" : "write_file";
  if (!permitted(sandbox, allowed, toolName))
    return Response.json({ error: "Tool not authorized." }, { status: 403 });

  const releaseWorkspace = beginWorkspaceOperation(sandbox.workspaceId);
  if (!releaseWorkspace)
    return Response.json(
      { error: "Workspace is unavailable. No command was submitted." },
      { status: 503 },
    );

  let releaseLease: (() => void) | undefined;
  let releaseVmAccess: (() => void) | undefined;
  let released = false;
  const releaseAll = () => {
    if (released) return;
    released = true;
    try {
      releaseVmAccess?.();
    } finally {
      try {
        releaseLease?.();
      } finally {
        releaseWorkspace();
      }
    }
  };

  try {
    const unavailable = await ensureSandboxRunningForDispatch(
      sandbox,
      allowed,
      toolName,
      authorizeWake,
    );
    if (unavailable) {
      releaseAll();
      return Response.json({ error: unavailable }, { status: 503 });
    }
    try {
      releaseLease = acquireSandboxExecutionLease(sandbox.id);
    } catch {
      releaseAll();
      return Response.json(
        { error: "Sandbox is busy or unavailable. No command was submitted." },
        { status: 409 },
      );
    }
    const setupError = vmSetupBlockingError(sandbox);
    if (setupError) {
      releaseAll();
      return Response.json({ error: setupError }, { status: 503 });
    }
    if (sandbox.kind === "vm") {
      try {
        releaseVmAccess = beginAgentConversationSandboxAccess(sandbox.id);
      } catch {
        releaseAll();
        return Response.json(
          { error: "Sandbox lifecycle operation is in progress." },
          { status: 503 },
        );
      }
    }
    const port = livePort(sandbox.deploymentId);
    if (!port) {
      releaseAll();
      return Response.json(
        { error: "Sandbox is not running." },
        { status: 503 },
      );
    }
    const upstreamUrl = new URL(
      `http://127.0.0.1:${port}/files/${direction === "pull" ? "download" : "upload"}`,
    );
    upstreamUrl.searchParams.set("path", path);
    const signal = AbortSignal.any([
      req.signal,
      AbortSignal.timeout(15 * 60_000),
    ]);
    return await withSandboxResponseLifetime(
      req.signal,
      releaseAll,
      async () => {
        try {
          const contentLength = req.headers.get("content-length");
          const announcedSize = req.headers.get("x-toolplane-announced-size");
          const init: RequestInit & { duplex: "half" } =
            direction === "pull"
              ? {
                  method: "GET",
                  headers: {
                    "x-toolplane-max-download-bytes": String(maxBytes),
                  },
                  duplex: "half",
                  cache: "no-store",
                  signal,
                }
              : {
                  method: "POST",
                  headers: {
                    "content-type": "application/octet-stream",
                    "x-toolplane-max-upload-bytes": String(maxBytes),
                    "x-toolplane-allow-empty": "1",
                    ...(contentLength
                      ? { "content-length": contentLength }
                      : {}),
                    ...(announcedSize
                      ? { "x-toolplane-announced-size": announcedSize }
                      : {}),
                  },
                  body: req.body ?? new Uint8Array(0),
                  duplex: "half",
                  cache: "no-store",
                  signal,
                };
          const upstream = await fetch(upstreamUrl, init);
          const headers = new Headers();
          const upstreamType = upstream.headers.get("content-type");
          if (upstreamType) headers.set("content-type", upstreamType);
          const upstreamLength = upstream.headers.get("content-length");
          if (upstreamLength) headers.set("content-length", upstreamLength);
          const fileSize = upstream.headers.get("x-toolplane-file-size");
          if (fileSize) headers.set("x-toolplane-file-size", fileSize);
          return new Response(upstream.body, {
            status: upstream.status,
            headers,
          });
        } catch (error) {
          return Response.json(
            {
              error:
                error instanceof Error && error.name === "TimeoutError"
                  ? "Sandbox file transfer timed out."
                  : "Sandbox file storage is unreachable.",
            },
            {
              status:
                error instanceof Error && error.name === "TimeoutError"
                  ? 504
                  : 502,
            },
          );
        }
      },
    );
  } catch (error) {
    releaseAll();
    throw error;
  }
}

/** Invoke one authorized sandbox tool once; never retried after dispatch. */
export async function callSandboxTool(
  sandbox: DispatchableSandbox,
  allowed: readonly string[],
  name: string,
  args: Record<string, unknown>,
  authorizeWake?: () => Promise<boolean>,
  resolveExtraEnv?: () => Promise<Record<string, string> | undefined>,
): Promise<CallToolResult> {
  if (!permitted(sandbox, allowed, name))
    return sandboxToolError("Tool not authorized.");
  if (sandbox.kind === "vm" && sandbox.deployment.status === "provisioning")
    return sandboxToolError(
      "The computer is still being created. Retry shortly. No command was submitted.",
    );
  const wake =
    sandbox.kind === "vm" &&
    authorizeWake &&
    (sandbox.deployment.status === "stopped" ||
      (sandbox.deployment.status === "error" && canAutoRecoverVm(sandbox)))
      ? authorizeWake
      : undefined;
  if (!running(sandbox) && !wake) {
    if (sandbox.kind === "vm" && sandbox.deployment.status === "error")
      return sandboxToolError(
        "The dedicated computer is offline or in an error state and could not be woken. No command was submitted.",
      );
    return sandboxToolError(
      "Sandbox is stopped, unavailable or under maintenance. No command was submitted.",
    );
  }
  // Agent input waits while a person drives the computer's screen.
  if (
    sandbox.kind === "vm" &&
    name === "computer" &&
    args.action !== "screenshot"
  ) {
    const deadline = Date.now() + USER_CONTROL_WAIT_MS;
    while (vmScreenUserControlled(sandbox.id)) {
      if (Date.now() >= deadline)
        return sandboxToolError(
          "The user is still controlling the computer's screen. No input was sent; take a screenshot and retry after they hand it back.",
        );
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
  const release = beginWorkspaceOperation(sandbox.workspaceId);
  if (!release)
    return sandboxToolError(
      "Workspace is unavailable. No command was submitted.",
    );
  let dispatchAttempted = false;
  try {
    const unavailable = await ensureSandboxRunningForDispatch(
      sandbox,
      allowed,
      name,
      authorizeWake,
    );
    if (unavailable) return sandboxToolError(unavailable);
    return await withSandboxExecutionLease(sandbox.id, async () => {
      const setupError = vmSetupBlockingError(sandbox);
      if (setupError) return sandboxToolError(setupError);
      const extraSandboxEnv = resolveExtraEnv
        ? await resolveExtraEnv()
        : undefined;
      const endAccess =
        sandbox.kind === "vm"
          ? beginAgentConversationSandboxAccess(sandbox.id)
          : undefined;
      try {
        // Never retry a possibly submitted operation when the reply is lost.
        dispatchAttempted = true;
        const result = await mcpRpc(
          sandbox.deploymentId,
          "tools/call",
          { name, arguments: args },
          180_000,
          {
            maxRequestBytes: 4_000_000,
            maxResponseBytes: 8_000_000,
            ...(extraSandboxEnv && Object.keys(extraSandboxEnv).length
              ? { extraSandboxEnv }
              : {}),
          },
        );
        const parsed = CallToolResultSchema.safeParse(result);
        return parsed.success ? parsed.data : unconfirmedReply();
      } finally {
        endAccess?.();
      }
    });
  } catch {
    // Only pre-dispatch rejection can safely promise no command was sent.
    // Never expose raw transport errors, credentials or remote paths.
    return dispatchAttempted
      ? unconfirmedReply()
      : sandboxToolError(
          "Sandbox is busy or unavailable. No command was submitted.",
        );
  } finally {
    release();
  }
}
