import "server-only";
import type { Prisma } from "@prisma/client";
import { getVmSandboxAutoStopSettings } from "@/lib/admin/settings";
import {
  SandboxExecutionBusyError,
  sandboxExecutionBusy,
} from "@/lib/agents/sandbox-execution-gate";
import { db } from "@/lib/db";
import { logSystemEvent } from "@/lib/observability/system";
import { assertRuntimeOwner } from "@/lib/runtime/ownership-state";
import { sandboxAccesses, sandboxTerminalIdle } from "../activity";
import {
  enqueueSandboxOperation,
  SandboxActiveAccessError,
} from "../lifecycle";
import {
  isAutoRecoverableVmError,
  storedVmAllocation,
  VmError,
} from "./config";
import {
  deleteVmResources,
  listRunningVmDomains,
  listVmDomains,
  listVmDataVolumes,
} from "./libvirt";
import {
  canAutoRecoverVm,
  deleteVm,
  recordVmAutoRecoveryFailure,
  runVmLifecycle,
  setVmOutcome,
} from "./lifecycle";

export async function reconcileVms() {
  assertRuntimeOwner();
  const rows = await db.sandbox.findMany({
    where: { kind: "vm" },
    select: {
      id: true,
      workspaceId: true,
      config: true,
      deployment: { select: { status: true } },
    },
  });
  // The host integration is optional. Unreachable libvirt must not prevent
  // unrelated deployments from recovering, including on hosts without KVM.
  const known = new Set(rows.map((row) => `toolplane-vm-${row.id}`));
  for (const domain of await listVmDomains().catch(() => [])) {
    if (/^toolplane-vm-[0-9a-f-]+$/.test(domain) && !known.has(domain))
      logSystemEvent("runtime.vm.orphan_domain", {
        domain: "runtime",
        level: "warn",
        attributes: { domain },
      });
  }
  // Orphan home disks may hold user data. Report their generated names for operator recovery.
  for (const { id, volume } of await listVmDataVolumes().catch(() => [])) {
    if (!known.has(`toolplane-vm-${id}`))
      logSystemEvent("runtime.vm.orphan_data_volume", {
        domain: "runtime",
        level: "warn",
        attributes: { volume },
      });
  }
  const runningDomains = await listRunningVmDomains().catch(
    () => new Set<string>(),
  );
  for (const row of rows) {
    const allocation = storedVmAllocation.safeParse(
      (row.config as { vm?: unknown } | null)?.vm,
    );
    const interrupted =
      allocation.success && allocation.data.pendingBoot === "rebuild";
    const runningError =
      row.deployment.status === "error" &&
      isAutoRecoverableVmError(row.config) &&
      runningDomains.has(`toolplane-vm-${row.id}`);
    if (
      !interrupted &&
      !runningError &&
      !["provisioning", "deleting", "running"].includes(row.deployment.status)
    )
      continue;
    await enqueueSandboxOperation(row.workspaceId, row.id, async () => {
      const sandbox = await db.sandbox.findFirst({
        where: { id: row.id, workspaceId: row.workspaceId, kind: "vm" },
        include: {
          deployment: true,
          sshServer: { select: { sandboxId: true } },
        },
      });
      if (!sandbox) return;
      if (sandbox.deployment.status === "deleting") return deleteVm(sandbox);
      const vm = storedVmAllocation.safeParse(
        (sandbox.config as { vm?: unknown } | null)?.vm,
      );
      if (vm.success && vm.data.pendingBoot === "rebuild") {
        if (!sandbox.sshServer)
          throw new VmError("VM_PROVISION_FAILED", "read_allocation");
        return runVmLifecycle(sandbox, "rebuild");
      }
      if (
        sandbox.deployment.status === "error" &&
        sandbox.sshServer &&
        isAutoRecoverableVmError(sandbox.config)
      ) {
        return runVmLifecycle(sandbox, "start");
      }
      if (!["provisioning", "running"].includes(sandbox.deployment.status))
        return;
      if (sandbox.sshServer) return runVmLifecycle(sandbox, "start");
      // No credentials were committed. The incomplete guest has never been
      // handed to a user and cannot be bootstrapped with a replacement key.
      const raw = (sandbox.config as { vm?: Prisma.JsonObject } | null)?.vm;
      if (
        !raw ||
        "ip" in raw ||
        "pendingBoot" in raw ||
        "rebuildPhase" in raw ||
        sandbox.deployment.status !== "provisioning"
      )
        throw new VmError("VM_PROVISION_FAILED", "read_allocation");
      try {
        await deleteVmResources(sandbox.id);
      } catch (error) {
        await setVmOutcome(
          sandbox,
          error instanceof VmError ? error.code : "VM_PROVISION_FAILED",
        );
        throw error;
      }
      await setVmOutcome(sandbox, "VM_PROVISION_FAILED");
    }).catch(() =>
      logSystemEvent("runtime.vm.reconcile_failed", {
        domain: "runtime",
        level: "warn",
        workspaceId: row.workspaceId,
        attributes: { sandboxId: row.id },
      }),
    );
  }
}

/** Heal split-brain VMs that are running in libvirt while marked error in DB. */
export async function reconcileRunningErrorVms(): Promise<void> {
  assertRuntimeOwner();
  const candidates = await db.sandbox.findMany({
    where: { kind: "vm", deployment: { status: "error" } },
    select: { id: true, workspaceId: true, config: true },
  });
  const recoverable = candidates.filter((row) => canAutoRecoverVm(row));
  if (!recoverable.length) return;
  const runningDomains = await listRunningVmDomains().catch(
    () => new Set<string>(),
  );
  for (const row of recoverable) {
    if (!runningDomains.has(`toolplane-vm-${row.id}`)) continue;
    await enqueueSandboxOperation(row.workspaceId, row.id, async () => {
      const sandbox = await db.sandbox.findFirst({
        where: { id: row.id, workspaceId: row.workspaceId, kind: "vm" },
        include: {
          deployment: true,
          sshServer: { select: { sandboxId: true } },
        },
      });
      if (
        sandbox?.deployment.status !== "error" ||
        !sandbox.sshServer ||
        !canAutoRecoverVm(sandbox)
      )
        return;
      await runVmLifecycle(sandbox, "start");
    }).catch(() => {
      recordVmAutoRecoveryFailure(row.id);
      logSystemEvent("runtime.vm.reconcile_failed", {
        domain: "runtime",
        level: "warn",
        workspaceId: row.workspaceId,
        attributes: { sandboxId: row.id },
      });
    });
  }
}

type IdleSkipReason =
  | "AUTO_STOP_DISABLED"
  | "EXECUTION_BUSY"
  | "ACTIVE_ACCESS"
  | "RECENT_ACCESS"
  | "STATE_CHANGED"
  | "TERMINAL_NOT_CONFIRMED_IDLE"
  | "WORKSPACE_UNAVAILABLE";

// Retain only candidates from the preceding sweep, so a later idle episode
// can report the same reason again and deleted VMs leave no state behind.
let lastIdleReasons = new Map<string, IdleSkipReason>();

export async function stopIdleVms() {
  assertRuntimeOwner();
  const { enabled, idleMinutes } = await getVmSandboxAutoStopSettings();
  const cutoff = new Date(Date.now() - idleMinutes * 60_000);
  const where = {
    kind: "vm",
    lastActiveAt: { lt: cutoff },
    deployment: { status: "running" },
  };
  const rows = await db.sandbox.findMany({
    where,
    select: { id: true, workspaceId: true, deploymentId: true },
  });
  const previous = lastIdleReasons;
  lastIdleReasons = new Map();
  if (!rows.length) return;
  for (const row of rows) {
    const skipped = (reason: IdleSkipReason) => {
      lastIdleReasons.set(row.id, reason);
      if (previous.get(row.id) !== reason)
        logSystemEvent("runtime.vm.idle_skipped", {
          domain: "runtime",
          workspaceId: row.workspaceId,
          deploymentId: row.deploymentId,
          attributes: { sandboxId: row.id, reason },
        });
    };
    if (!enabled) {
      skipped("AUTO_STOP_DISABLED");
      continue;
    }
    if (sandboxExecutionBusy(row.id)) {
      skipped("EXECUTION_BUSY");
      continue;
    }
    if (sandboxAccesses.get(row.id)?.active) {
      skipped("ACTIVE_ACCESS");
      continue;
    }
    try {
      const reason = await enqueueSandboxOperation<IdleSkipReason | null>(
        row.workspaceId,
        row.id,
        async () => {
          const latest = await getVmSandboxAutoStopSettings();
          if (!latest.enabled) return "AUTO_STOP_DISABLED";
          const latestCutoff = new Date(
            Date.now() - latest.idleMinutes * 60_000,
          );
          const sandbox = await db.sandbox.findFirst({
            where: {
              kind: "vm",
              lastActiveAt: { lt: latestCutoff },
              deployment: { status: "running" },
              id: row.id,
              workspaceId: row.workspaceId,
            },
            include: { deployment: true },
          });
          if (!sandbox) return "STATE_CHANGED";
          if (
            (sandboxAccesses.get(row.id)?.usedAt ?? 0) >= latestCutoff.getTime()
          )
            return "RECENT_ACCESS";
          if (!(await sandboxTerminalIdle(sandbox.deploymentId)))
            return "TERMINAL_NOT_CONFIRMED_IDLE";
          await runVmLifecycle(sandbox, "stop");
          return null;
        },
      );
      if (reason !== null) skipped(reason ?? "WORKSPACE_UNAVAILABLE");
    } catch (error) {
      if (error instanceof SandboxExecutionBusyError) {
        skipped("EXECUTION_BUSY");
        continue;
      }
      if (error instanceof SandboxActiveAccessError) {
        skipped("ACTIVE_ACCESS");
        continue;
      }
      logSystemEvent("maintenance.vm.idle_stop_failed", {
        domain: "runtime",
        workspaceId: row.workspaceId,
        level: "warn",
        attributes: { sandboxId: row.id },
      });
    }
  }
}
