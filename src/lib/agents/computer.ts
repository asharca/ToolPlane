import "server-only";
import {
  sandboxDisplayStatus,
  vmFromConfig,
} from "@/components/dashboard/sandboxes/vm";
import { getAgentComputerDefaults } from "@/lib/admin/settings";
import { db } from "@/lib/db";
import { effectiveStatus } from "@/lib/process/supervisor";
import { enqueueSandboxOperation } from "@/lib/sandboxes/lifecycle";
import {
  RuntimeUnavailableError,
  runtimeCanOperate,
} from "@/lib/runtime/ownership-state";
import type { SetupRunStatus } from "@/lib/sandboxes/vm/computer-contract";
import { storedVmResources, VmError } from "@/lib/sandboxes/vm/config";
import { vmHostConfigured } from "@/lib/sandboxes/vm/libvirt";
import { runVmLifecycle } from "@/lib/sandboxes/vm/lifecycle";
import {
  createVmSandbox,
  VmCreationError,
} from "@/lib/sandboxes/vm/management";
import {
  resolveWorkspaceScope,
  workspaceScopeWhere,
  type WorkspaceScope,
} from "@/lib/workspace/scope";
import { isManageableAgent } from "./action-access";
import { withAgentDraftLease } from "./agent-execution-gate";
import type {
  AGENT_COMPUTER_ERRORS,
  AgentComputer,
  AgentComputerState,
} from "./computer-types";

export class AgentComputerError extends Error {
  constructor(readonly code: (typeof AGENT_COMPUTER_ERRORS)[number]) {
    super(code);
  }
}

/** The Agent's computer as shown in settings and the work sidebar; null before the first enable. */
export async function agentComputerView(
  workspaceId: string,
  agentId: string,
): Promise<AgentComputer | null> {
  const agent = await db.agent.findFirst({
    where: { id: agentId, workspaceId },
    select: {
      computerSandboxId: true,
      computerSandbox: {
        select: {
          id: true,
          name: true,
          workspaceId: true,
          config: true,
          deploymentId: true,
          deployment: { select: { status: true } },
          _count: { select: { setupEntries: true } },
          setupRuns: {
            orderBy: { startedAt: "desc" },
            take: 1,
            select: { status: true },
          },
        },
      },
      externalSandboxes: {
        where: { access: "full" },
        select: { sandboxId: true },
      },
    },
  });
  const sandbox = agent?.computerSandbox;
  if (!sandbox || sandbox.workspaceId !== workspaceId) return null;
  const config = sandbox.config as { vm?: unknown } | null;
  const vm = storedVmResources.safeParse(config?.vm);
  if (!vm.success) return null;
  const status = sandboxDisplayStatus(
    "vm",
    sandbox.deployment.status,
    (dbStatus) => effectiveStatus(sandbox.deploymentId, dbStatus),
  );
  return {
    sandboxId: sandbox.id,
    name: sandbox.name,
    status,
    failureCode:
      status === "error"
        ? (vmFromConfig(sandbox.config)?.failureCode ?? null)
        : null,
    cpus: vm.data.cpus,
    memoryGiB: vm.data.memoryMiB / 1024,
    diskGiB: vm.data.diskGiB,
    enabled: agent.externalSandboxes.some(
      (row) => row.sandboxId === sandbox.id,
    ),
    setup: {
      entries: sandbox._count.setupEntries,
      latestStatus:
        (sandbox.setupRuns[0]?.status as SetupRunStatus | undefined) ?? null,
    },
  };
}

async function viewerAccess(scope: WorkspaceScope, agentId: string) {
  const [manage, resources] = await Promise.all([
    resolveWorkspaceScope({ id: scope.id }, scope.actorUserId, "agents"),
    resolveWorkspaceScope({ id: scope.id }, scope.actorUserId, "resources"),
  ]);
  const canManage =
    Boolean(manage) && (await isManageableAgent(scope.id, agentId));
  const manager = Boolean(resources && resources.role !== "member");
  return {
    canManage,
    resources: canManage && manager ? resources : null,
    // The VM screen route admits workspace owners and admins only.
    screen: manager,
  };
}

export async function getAgentComputerState(
  scope: WorkspaceScope,
  agentId: string,
): Promise<AgentComputerState> {
  const [access, computer] = await Promise.all([
    viewerAccess(scope, agentId),
    agentComputerView(scope.id, agentId),
  ]);
  return {
    available: vmHostConfigured(),
    canManage: access.canManage,
    canCreate: Boolean(access.resources),
    canViewScreen: access.screen,
    computer,
  };
}

/**
 * Turn "work in the dedicated computer" on or off. It is a live full-access
 * attachment, not a revision pin, so every session sees the change on its next
 * turn. Turning it on boots the computer (the first enable creates it from the
 * admin defaults); turning it off keeps the computer and its disks.
 */
export async function setAgentComputerEnabled(
  scope: WorkspaceScope,
  agentId: string,
  enabled: boolean,
): Promise<AgentComputerState> {
  const access = await viewerAccess(scope, agentId);
  if (!access.canManage)
    throw new AgentComputerError("AGENT_COMPUTER_FORBIDDEN");
  if (enabled && !runtimeCanOperate())
    throw new AgentComputerError("AGENT_COMPUTER_UNAVAILABLE");
  const started = await withAgentDraftLease(agentId, async () => {
    const agent = await db.agent.findFirst({
      where: {
        id: agentId,
        workspace: workspaceScopeWhere(scope),
        retiredAt: null,
        runtimeKind: "pi-sdk",
      },
      select: { name: true, computerSandboxId: true },
    });
    if (!agent) throw new AgentComputerError("AGENT_COMPUTER_FORBIDDEN");
    let computerId = agent.computerSandboxId;
    if (!enabled) {
      if (computerId)
        await db.agentExternalSandbox.deleteMany({
          where: { agentId, sandboxId: computerId },
        });
      return null;
    }
    if (!computerId) {
      if (!access.resources)
        throw new AgentComputerError("AGENT_COMPUTER_FORBIDDEN");
      const spec = await getAgentComputerDefaults();
      try {
        computerId = await createVmSandbox({
          scope: access.resources,
          readInput: () => ({
            cpus: spec.cpus,
            memoryGiB: spec.memoryGiB,
            diskGiB: spec.diskGiB,
            templates: spec.templates,
            name: agent.name.slice(0, 80),
          }),
          async onCreated(tx, sandboxId) {
            const assigned = await tx.agent.updateMany({
              where: {
                id: agentId,
                workspaceId: scope.id,
                computerSandboxId: null,
                retiredAt: null,
                runtimeKind: "pi-sdk",
              },
              data: { computerSandboxId: sandboxId },
            });
            if (!assigned.count)
              throw new AgentComputerError("AGENT_COMPUTER_UNAVAILABLE");
          },
        });
      } catch (error) {
        if (error instanceof VmCreationError) {
          if (error.status === 404)
            throw new AgentComputerError("AGENT_COMPUTER_FORBIDDEN");
          if (error.code === "VM_INVALID_INPUT")
            throw new AgentComputerError("AGENT_COMPUTER_INVALID");
          throw new AgentComputerError("AGENT_COMPUTER_UNAVAILABLE");
        }
        if (
          error instanceof VmError ||
          error instanceof RuntimeUnavailableError
        )
          throw new AgentComputerError("AGENT_COMPUTER_UNAVAILABLE");
        throw error;
      }
    }
    await db.agentExternalSandbox.upsert({
      where: { agentId_sandboxId: { agentId, sandboxId: computerId } },
      create: { agentId, sandboxId: computerId, access: "full" },
      update: { access: "full" },
    });
    return computerId;
  });
  if (started) startStoppedComputer(scope.id, started);
  return getAgentComputerState(scope, agentId);
}

/**
 * Boot a stopped computer, or retry a failed one, in the background; a new
 * one is already provisioning.
 */
function startStoppedComputer(workspaceId: string, sandboxId: string) {
  void enqueueSandboxOperation(workspaceId, sandboxId, async () => {
    const sandbox = await db.sandbox.findFirst({
      where: { id: sandboxId, workspaceId, kind: "vm" },
      include: { deployment: true },
    });
    if (sandbox && ["stopped", "error"].includes(sandbox.deployment.status))
      await runVmLifecycle(sandbox, "start");
    // runVmLifecycle records its own failure outcome and event.
  }).catch(() => undefined);
}
