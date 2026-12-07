import "server-only";
import { db } from "@/lib/db";
import {
  type ExternalSandboxAccess,
  isExternalSandboxAccess,
  narrowExternalSandboxAccess,
} from "@/lib/sandboxes/external";
import { canAutoRecoverVm } from "@/lib/sandboxes/vm/lifecycle";
import { liveAgentComputerId } from "./computer-link";
import type { AgentRevisionConfig } from "./revision-types";
import {
  runtimeExternalSandboxFilesUrl,
  runtimeExternalSandboxProxyUrl,
} from "./runtime-access";

export { liveAgentComputerId };

// Align with the runtime RPC route (maxDuration = 360) and mcp-extension limit (310s).
const EXTERNAL_SANDBOX_TIMEOUT_MS = 300_000;

/**
 * Session MCP servers for the revision's attached sandboxes that are still
 * attached, in pinned order, plus the live dedicated computer. Access is
 * enforced per call by the runtime proxy.
 */
export async function resolveSessionExternalSandboxes(input: {
  workspaceId: string;
  agentId: string;
  pinned: AgentRevisionConfig["externalSandboxes"];
}) {
  const computerId = await liveAgentComputerId(
    input.workspaceId,
    input.agentId,
  );
  // Older revisions pinned the computer; it now follows the live switch only.
  const pinned = input.pinned.filter((entry) => entry.sandboxId !== computerId);
  const ids = pinned.map((entry) => entry.sandboxId);
  if (computerId) ids.push(computerId);
  if (!ids.length) return { attached: [], computer: null, computerState: null };
  const live = await db.agentExternalSandbox.findMany({
    where: {
      agentId: input.agentId,
      sandboxId: { in: ids },
      sandbox: { workspaceId: input.workspaceId },
    },
    select: {
      sandboxId: true,
      access: true,
      sandbox: {
        select: {
          name: true,
          kind: true,
          config: true,
          deploymentId: true,
          deployment: { select: { status: true } },
          sshServer: { select: { sandboxId: true } },
        },
      },
    },
  });
  const server = (
    row: (typeof live)[number],
    access: ExternalSandboxAccess,
  ) => {
    const { name, kind, deploymentId } = row.sandbox;
    return {
      sandboxId: row.sandboxId,
      name,
      kind,
      access,
      deploymentId,
      url: runtimeExternalSandboxProxyUrl(row.sandboxId),
      filesUrl: runtimeExternalSandboxFilesUrl(row.sandboxId),
      label: `external sandbox ${JSON.stringify(name)} (${kind}, ${access})`,
      timeoutMs: EXTERNAL_SANDBOX_TIMEOUT_MS,
    };
  };
  const attached = pinned.flatMap((entry) => {
    const row = live.find((item) => item.sandboxId === entry.sandboxId);
    if (!row || !isExternalSandboxAccess(row.access)) return [];
    return [server(row, narrowExternalSandboxAccess(entry.access, row.access))];
  });
  const computerRow = live.find(
    (row) => row.sandboxId === computerId && row.access === "full",
  );
  return {
    attached,
    computer: computerRow ? server(computerRow, "full") : null,
    computerState: computerRow
      ? {
          status: computerRow.sandbox.deployment.status,
          autoRecoverable:
            Boolean(computerRow.sandbox.sshServer) &&
            canAutoRecoverVm({
              id: computerRow.sandboxId,
              config: computerRow.sandbox.config,
            }),
        }
      : null,
  };
}
