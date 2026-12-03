import "server-only";
import {
  sandboxDisplayStatus,
  vmFromConfig,
} from "@/components/dashboard/sandboxes/vm";
import { getAgentComputerDefaults } from "@/lib/admin/settings";
import { db } from "@/lib/db";
import { logSystemEvent } from "@/lib/observability/system";
import { effectiveStatus } from "@/lib/process/supervisor";
import { enqueueSandboxOperation } from "@/lib/sandboxes/lifecycle";
import {
  RuntimeUnavailableError,
  runtimeCanOperate,
} from "@/lib/runtime/ownership-state";
import type { SetupRunStatus } from "@/lib/sandboxes/vm/computer-contract";
import { storedVmResources, VmError } from "@/lib/sandboxes/vm/config";
import { vmHostConfigured } from "@/lib/sandboxes/vm/libvirt";
import {
  beginVmPowerTransition,
  canAutoRecoverVm,
  recordVmAutoRecoveryFailure,
  runVmLifecycle,
  vmPowerTransition,
} from "@/lib/sandboxes/vm/lifecycle";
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

/** Every unavailable answer records its fixed cause; the user sees only the generic code. */
function computerUnavailable(
  workspaceId: string,
  agentId: string,
  errorCode: string,
  vm?: VmError,
) {
  logSystemEvent("agent.computer.unavailable", {
    domain: "agent",
    level: "warn",
    outcome: "error",
    workspaceId,
    agentId,
    errorCode,
    ...(vm
      ? { attributes: { operation: vm.operation, detail: vm.detail } }
      : {}),
  });
  return new AgentComputerError("AGENT_COMPUTER_UNAVAILABLE");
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
  const baseStatus = sandboxDisplayStatus(
    "vm",
    sandbox.deployment.status,
    (dbStatus) => effectiveStatus(sandbox.deploymentId, dbStatus),
  );
  const enabled = agent.externalSandboxes.some(
    (row) => row.sandboxId === sandbox.id,
  );
  const transition = vmPowerTransition(sandbox.id);
  const status =
    baseStatus === "deleting" || baseStatus === "provisioning"
      ? baseStatus
      : transition === "starting" && baseStatus !== "running"
        ? "starting"
        : transition === "stopping" && baseStatus !== "stopped"
          ? "stopping"
          : enabled && baseStatus === "stopped"
            ? "sleeping"
            : baseStatus;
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
    enabled,
    setup: {
      entries: sandbox._count.setupEntries,
      latestStatus:
        (sandbox.setupRuns[0]?.status as SetupRunStatus | undefined) ?? null,
    },
  };
}

async function viewerAccess(
  scope: WorkspaceScope,
  agentId: string,
  needResourceScope = false,
) {
  if (!needResourceScope && Array.isArray(scope.permissions)) {
    const manageable = await isManageableAgent(scope.id, agentId);
    const canManage = scope.permissions.includes("agents") && manageable;
    const manager =
      scope.role !== "member" && scope.permissions.includes("resources");
    return {
      manageable,
      canManage,
      resources: null,
      canCreate: canManage && manager,
      // The VM screen route admits workspace owners and admins only.
      screen: manager,
    };
  }
  const [manage, resources, manageable] = await Promise.all([
    resolveWorkspaceScope({ id: scope.id }, scope.actorUserId, "agents"),
    resolveWorkspaceScope({ id: scope.id }, scope.actorUserId, "resources"),
    isManageableAgent(scope.id, agentId),
  ]);
  const canManage = Boolean(manage) && manageable;
  const manager = Boolean(resources && resources.role !== "member");
  return {
    manageable,
    canManage,
    resources: canManage && manager ? resources : null,
    canCreate: Boolean(canManage && manager),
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
    canCreate: access.canCreate,
    canViewScreen: access.screen,
    canWake: Boolean(computer?.enabled && access.manageable),
    computer,
  };
}

/**
 * Wakes an already-enabled dedicated computer from sleep or error for any
 * workspace member; never creates, enables, disables, or creates attachments.
 */
export async function wakeAgentComputer(
  scope: WorkspaceScope,
  agentId: string,
): Promise<AgentComputerState> {
  if (!runtimeCanOperate())
    throw new AgentComputerError("AGENT_COMPUTER_UNAVAILABLE");
  if (!(await isManageableAgent(scope.id, agentId)))
    throw new AgentComputerError("AGENT_COMPUTER_FORBIDDEN");
  const agent = await db.agent.findFirst({
    where: {
      id: agentId,
      workspace: workspaceScopeWhere(scope),
      retiredAt: null,
      runtimeKind: "pi-sdk",
    },
    select: {
      computerSandboxId: true,
      externalSandboxes: {
        where: { access: "full" },
        select: { sandboxId: true },
      },
    },
  });
  const computerId = agent?.computerSandboxId;
  const enabled = Boolean(
    computerId &&
      agent?.externalSandboxes.some((row) => row.sandboxId === computerId),
  );
  if (!computerId || !enabled)
    throw new AgentComputerError("AGENT_COMPUTER_FORBIDDEN");
  setComputerPower(scope.id, computerId, true);
  return getAgentComputerState(scope, agentId);
}

/**
 * The "start dedicated computer" switch. It is a live full-access attachment,
 * not a revision pin, so every session sees the change on its next turn.
 * Turning it on attaches and boots the computer (the first enable creates it
 * from the admin defaults); turning it off detaches and shuts it down, keeping
 * the computer and its disks.
 */
export async function setAgentComputerEnabled(
  scope: WorkspaceScope,
  agentId: string,
  enabled: boolean,
): Promise<AgentComputerState> {
  const access = await viewerAccess(scope, agentId, true);
  if (!access.canManage)
    throw new AgentComputerError("AGENT_COMPUTER_FORBIDDEN");
  if (!runtimeCanOperate())
    throw computerUnavailable(scope.id, agentId, "RUNTIME_NOT_READY");
  const target = await withAgentDraftLease(agentId, async () => {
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
      return computerId;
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
              throw computerUnavailable(
                scope.id,
                agentId,
                "AGENT_COMPUTER_ASSIGNMENT_CONFLICT",
              );
          },
        });
      } catch (error) {
        if (error instanceof VmCreationError) {
          if (error.status === 404)
            throw new AgentComputerError("AGENT_COMPUTER_FORBIDDEN");
          if (error.code === "VM_INVALID_INPUT")
            throw new AgentComputerError("AGENT_COMPUTER_INVALID");
          throw computerUnavailable(scope.id, agentId, error.code);
        }
        if (error instanceof VmError)
          throw computerUnavailable(scope.id, agentId, error.code, error);
        if (error instanceof RuntimeUnavailableError)
          throw computerUnavailable(scope.id, agentId, "RUNTIME_NOT_READY");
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
  if (target) setComputerPower(scope.id, target, enabled);
  return getAgentComputerState(scope, agentId);
}

/**
 * In the background, boot a stopped computer (or retry a failed one) when
 * switched on, or shut a running one down when switched off. A new computer is
 * already provisioning; one still provisioning is left to finish.
 */
function setComputerPower(workspaceId: string, sandboxId: string, on: boolean) {
  const releaseTransition = beginVmPowerTransition(
    sandboxId,
    on ? "starting" : "stopping",
  );
  // Like the sandbox page's own start/stop, wait briefly for open streams (the
  // panel's screen closes as the switch turns off) instead of rejecting.
  void enqueueSandboxOperation(
    workspaceId,
    sandboxId,
    async () => {
      const sandbox = await db.sandbox.findFirst({
        where: { id: sandboxId, workspaceId, kind: "vm" },
        include: { deployment: true },
      });
      if (!sandbox) return;
      const status = sandbox.deployment.status;
      if (on && (status === "stopped" || status === "error"))
        await runVmLifecycle(sandbox, "start");
      else if (!on && (status === "running" || status === "starting"))
        await runVmLifecycle(sandbox, "stop");
      // runVmLifecycle records its own failure outcome and event.
    },
    "drain",
  )
    .catch(() => undefined)
    .finally(releaseTransition);
}

/**
 * Eagerly wakes a stopped or auto-recoverable error computer in the background
 * when a task is admitted, overlapping VM resume with container setup.
 */
export function prewarmAgentComputer(workspaceId: string, sandboxId: string) {
  if (!runtimeCanOperate()) return;
  const releaseTransition = beginVmPowerTransition(sandboxId, "starting");
  void enqueueSandboxOperation(
    workspaceId,
    sandboxId,
    async () => {
      const sandbox = await db.sandbox.findFirst({
        where: { id: sandboxId, workspaceId, kind: "vm" },
        include: {
          deployment: true,
          sshServer: { select: { sandboxId: true } },
        },
      });
      if (!sandbox) return;
      const status = sandbox.deployment.status;
      if (status === "stopped") {
        await runVmLifecycle(sandbox, "start");
      } else if (
        status === "error" &&
        sandbox.sshServer &&
        canAutoRecoverVm(sandbox)
      ) {
        try {
          await runVmLifecycle(sandbox, "start");
        } catch {
          recordVmAutoRecoveryFailure(sandbox.id);
        }
      }
    },
    "drain",
  )
    .catch(() => undefined)
    .finally(releaseTransition);
}
