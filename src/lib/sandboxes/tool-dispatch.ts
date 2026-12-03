import "server-only";
import {
  CallToolResultSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { listMcpTools, mcpRpc } from "@/lib/process/mcp-client";
import { effectiveStatus } from "@/lib/process/supervisor";
import { beginWorkspaceOperation } from "@/lib/workspace/operation-gate";
import { withSandboxExecutionLease } from "@/lib/agents/sandbox-execution-gate";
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
        return sandboxToolError(
          "Sandbox unavailable or grant revoked. No command was submitted.",
        );
    }
    return await withSandboxExecutionLease(sandbox.id, async () => {
      const setup =
        sandbox.kind === "vm" ? computerSetupProgress(sandbox.id) : null;
      if (setup?.blocking) {
        const progress = setup.total
          ? ` (${setup.current}/${setup.total}: ${setup.name})`
          : "";
        return sandboxToolError(
          `The computer is running its setup scripts${progress}. Retry in a minute. No command was submitted.`,
        );
      }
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
