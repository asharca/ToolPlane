import "server-only";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import {
  type ExternalSandboxAccess,
  isExternalSandboxAccess,
  narrowExternalSandboxAccess,
} from "@/lib/sandboxes/external";
import type { AgentRevisionConfig } from "./revision-types";
import { runtimeExternalSandboxProxyUrl } from "./runtime-access";

// The proxy waits up to 180 seconds for a sandbox reply.
const EXTERNAL_SANDBOX_TIMEOUT_MS = 190_000;

/**
 * The Agent's dedicated computer while "work in the computer" is on: a live
 * full-access attachment, never a revision pin, so toggling applies to every
 * session on its next turn.
 */
export async function liveAgentComputerId(
  workspaceId: string,
  agentId: string,
  client: Pick<Prisma.TransactionClient, "agent"> = db,
): Promise<string | null> {
  const agent = await client.agent.findFirst({
    where: { id: agentId, workspaceId },
    select: {
      computerSandboxId: true,
      externalSandboxes: {
        where: { access: "full", sandbox: { workspaceId } },
        select: { sandboxId: true },
      },
    },
  });
  const id = agent?.computerSandboxId;
  return id && agent.externalSandboxes.some((row) => row.sandboxId === id)
    ? id
    : null;
}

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
  if (!ids.length) return { attached: [], computer: null };
  const live = await db.agentExternalSandbox.findMany({
    where: {
      agentId: input.agentId,
      sandboxId: { in: ids },
      sandbox: { workspaceId: input.workspaceId },
    },
    select: {
      sandboxId: true,
      access: true,
      sandbox: { select: { name: true, kind: true, deploymentId: true } },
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
  };
}
