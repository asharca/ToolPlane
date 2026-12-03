import "server-only";
import type { Deployment, Prisma, Sandbox } from "@prisma/client";
import { setTimeout as delay } from "node:timers/promises";
import { db } from "@/lib/db";
import { logSystemEvent } from "@/lib/observability/system";
import { resolveSpawnSpec } from "@/lib/process/spawn-spec";
import {
  killProcess,
  liveStatus,
  startProcess,
  stopProcess,
} from "@/lib/process/supervisor";
import { recordSandboxActivity } from "../activity";
import { stopWorkspaceSandboxMcps } from "../lifecycle";
import {
  isAutoRecoverableVmError,
  publicVmConfig,
  storedVmAllocation,
  storedVmResources,
  VmError,
  type EgressPolicy,
  type VmFailureCode,
} from "./config";
import { execInGuest, type GuestTarget } from "./guest-exec";
import { applyGuestEgress, persistVmEgress } from "./egress";
import { invalidateVmProxy, startVmProxy } from "./egress-proxy";
import { cancelComputerSetup, runComputerSetup } from "./setup";
import type { SetupTrigger } from "./computer-contract";
import {
  checkVmHost,
  deleteVmResources,
  provisionVm,
  redefineVmForRetry,
  replaceSystemOverlay,
  startVm,
  restartVm,
  saveVm,
} from "./libvirt";

export type VmSandbox = Sandbox & { deployment: Deployment };

// The only field allowed to describe a VM error in the console. Never persist
// subprocess diagnostics or the host/user key-generation inputs.
export async function setVmOutcome(sandbox: VmSandbox, code?: VmFailureCode) {
  const previous = sandbox.config as { vm: Prisma.InputJsonObject };
  const vm = { ...previous.vm };
  delete vm.failureCode;
  if (code) vm.failureCode = code;
  await db.$transaction([
    db.sandbox.update({
      where: { id: sandbox.id, workspaceId: sandbox.workspaceId, kind: "vm" },
      data: { config: { ...previous, vm } },
    }),
    db.deployment.update({
      where: { id: sandbox.deploymentId, workspaceId: sandbox.workspaceId },
      data: { status: code ? "error" : "running" },
    }),
  ]);
}

/** Caller owns the VM queue. Commit before acknowledging the rebuild request. */
export async function markVmRebuild(sandbox: VmSandbox) {
  const config = sandbox.config as { vm: Prisma.InputJsonObject };
  const vm = storedVmAllocation.parse(config.vm);
  if (
    !publicVmConfig(config).vm?.rebuildable ||
    sandbox.deployment.status === "deleting"
  )
    throw new VmError();
  return db.sandbox.update({
    where: { id: sandbox.id, workspaceId: sandbox.workspaceId, kind: "vm" },
    data: {
      config: {
        ...config,
        vm: {
          ...config.vm,
          pendingBoot: "rebuild",
          rebuildPhase: vm.rebuildPhase ?? "replace",
        },
      },
      deployment: { update: { status: "provisioning" } },
    },
    include: { deployment: true },
  });
}

async function waitForSshReady(sandbox: GuestTarget, timeoutMs = 120_000) {
  // A fresh or resuming system may have no SSH listener yet. Only retry the read-only probe.
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (
        (await execInGuest(sandbox, { command: "true", timeoutMs: 5_000 }))
          .exitCode === 0
      )
        break;
    } catch {
      /* boot or resume in progress */
    }
    if (Date.now() >= deadline)
      throw new VmError("VM_BOOT_TIMEOUT", "ssh.ready", "timed_out");
    await delay(1500);
  }
}

async function waitForCloudInit(
  sandbox: GuestTarget,
  dataDisk: boolean,
  policy?: EgressPolicy,
) {
  await waitForSshReady(sandbox, 120_000);
  // The preserved seed uses the original all-mode defaults. Restore a restricted
  // policy as soon as SSH is ready so late cloud-init package operations can use it.
  if (policy && policy.mode !== "all") await applyGuestEgress(sandbox, policy);
  // `cloud-init status` exits 2 for a finished boot with recoverable warnings.
  const command =
    'cloud-init status --wait >/dev/null; s=$?; [ "$s" -eq 0 ] || [ "$s" -eq 2 ] || exit "$s"' +
    (dataDisk ? "; findmnt -n -M /home -S /dev/vdb" : "");
  const ready = await execInGuest(sandbox, { command, timeoutMs: 120_000 });
  if (ready.timedOut || ready.exitCode !== 0)
    throw new VmError(
      "VM_BOOT_TIMEOUT",
      "cloud-init.ready",
      ready.timedOut ? "timed_out" : "failed",
    );
}

const VM_AUTO_RECOVERY_COOLDOWN_MS = 120_000;

const vmPowerGlobal = globalThis as typeof globalThis & {
  __toolplaneVmPowerTransitions?: Map<
    string,
    { state: "starting" | "stopping"; token: symbol }
  >;
  __toolplaneVmAutoRecoveryCooldown?: Map<string, number>;
};

function vmAutoRecoveryCooldowns() {
  vmPowerGlobal.__toolplaneVmAutoRecoveryCooldown ??= new Map();
  return vmPowerGlobal.__toolplaneVmAutoRecoveryCooldown;
}

export function isVmAutoRecoveryCoolingDown(sandboxId: string): boolean {
  const map = vmAutoRecoveryCooldowns();
  const until = map.get(sandboxId);
  if (until === undefined) return false;
  if (Date.now() >= until) {
    map.delete(sandboxId);
    return false;
  }
  return true;
}

export function recordVmAutoRecoveryFailure(sandboxId: string): void {
  vmAutoRecoveryCooldowns().set(
    sandboxId,
    Date.now() + VM_AUTO_RECOVERY_COOLDOWN_MS,
  );
}

export function clearVmAutoRecoveryCooldown(sandboxId: string): void {
  vmAutoRecoveryCooldowns().delete(sandboxId);
}

export function canAutoRecoverVm(sandbox: {
  id: string;
  config?: unknown;
}): boolean {
  return (
    isAutoRecoverableVmError(sandbox.config) &&
    !isVmAutoRecoveryCoolingDown(sandbox.id)
  );
}

function vmPowerTransitions() {
  vmPowerGlobal.__toolplaneVmPowerTransitions ??= new Map();
  return vmPowerGlobal.__toolplaneVmPowerTransitions;
}

/** In-flight boot/shutdown intent for a VM sandbox; clears once the lifecycle settles. */
export function vmPowerTransition(
  sandboxId: string,
): "starting" | "stopping" | null {
  return vmPowerTransitions().get(sandboxId)?.state ?? null;
}

/** Tracks an in-flight VM power transition until its returned releaser runs. */
export function beginVmPowerTransition(
  sandboxId: string,
  state: "starting" | "stopping",
): () => void {
  const map = vmPowerTransitions();
  const token = Symbol(state);
  map.set(sandboxId, { state, token });
  return () => {
    const current = map.get(sandboxId);
    if (current?.token === token) map.delete(sandboxId);
  };
}

/** Caller owns the sandbox lifecycle queue. */
export async function runVmLifecycle(
  sandbox: VmSandbox,
  operation: "start" | "stop" | "restart" | "rebuild",
) {
  if (sandbox.kind !== "vm" || sandbox.deployment.status === "deleting")
    throw new VmError();
  const releaseTransition = beginVmPowerTransition(
    sandbox.id,
    operation === "stop" ? "stopping" : "starting",
  );
  try {
    let config = sandbox.config as { vm: Prisma.InputJsonObject };
    if (config.vm.pendingBoot === "rebuild" && operation !== "stop")
      operation = "rebuild";
    if (operation !== "start") await cancelComputerSetup(sandbox.id);
    if (
      operation === "start" &&
      ["error", "provisioning"].includes(sandbox.deployment.status)
    ) {
      const credentials = await db.sandboxSshServer.findUnique({
        where: { sandboxId: sandbox.id },
        select: { sandboxId: true },
      });
      if (credentials) {
        if (sandbox.deployment.status === "error")
          await redefineVmForRetry(sandbox.id, sandbox.config);
      } else {
        const config = sandbox.config;
        const vm =
          config && typeof config === "object" && !Array.isArray(config)
            ? config.vm
            : null;
        const spec = storedVmResources.safeParse(vm);
        // Credentials and reservation metadata commit atomically. Clean up
        // only unpublished attempts; a previously delivered disk is user data.
        if (!spec.success || !vm || typeof vm !== "object" || "ip" in vm)
          throw new VmError("VM_PROVISION_FAILED", "read_allocation");
        if (sandbox.deployment.status === "error") {
          await db.deployment.update({
            where: {
              id: sandbox.deploymentId,
              workspaceId: sandbox.workspaceId,
            },
            data: { status: "provisioning" },
          });
          await deleteVmResources(sandbox.id);
        }
        const allocation = await provisionVm(sandbox.id, spec.data);
        sandbox = await db.sandbox.update({
          where: {
            id: sandbox.id,
            kind: "vm",
            workspaceId: sandbox.workspaceId,
          },
          data: {
            config: { vm: allocation.vm },
            sshServer: { create: allocation.server },
          },
          include: { deployment: true },
        });
      }
    }
    config = sandbox.config as { vm: Prisma.InputJsonObject };
    let allocation = storedVmAllocation.parse(config.vm);
    if (allocation.egressPending && operation !== "stop") {
      sandbox = await persistVmEgress(sandbox, allocation.egressPending, false);
      config = sandbox.config as { vm: Prisma.InputJsonObject };
      allocation = storedVmAllocation.parse(config.vm);
    }
    let trigger: SetupTrigger | undefined = allocation.pendingBoot;
    if (operation !== "start") {
      await stopWorkspaceSandboxMcps(sandbox.workspaceId, sandbox.id);
      await checkVmHost();
      if (operation === "stop") {
        await saveVm(sandbox.id);
        await stopProcess(sandbox.deploymentId);
        return;
      }
      await killProcess(sandbox.deploymentId, { finalStatus: "provisioning" });
      if (operation === "rebuild") {
        if (allocation.pendingBoot !== "rebuild" || !allocation.rebuildPhase)
          throw new VmError();
        if (allocation.rebuildPhase === "replace") {
          await replaceSystemOverlay(sandbox.id, sandbox.config);
          sandbox = await db.sandbox.update({
            where: {
              id: sandbox.id,
              workspaceId: sandbox.workspaceId,
              kind: "vm",
            },
            data: {
              config: { ...config, vm: { ...config.vm, rebuildPhase: "boot" } },
            },
            include: { deployment: true },
          });
        }
      } else {
        await restartVm(sandbox.id);
        trigger ??= "boot";
      }
    }
    const boot = await startVm(sandbox.id);
    if (boot === "cold") trigger ??= "boot";
    if (allocation.dataDiskGiB || allocation.egress) await startVmProxy();
    const fresh = trigger === "first_boot" || trigger === "rebuild";
    if (fresh)
      await waitForCloudInit(
        sandbox,
        allocation.dataDiskGiB !== undefined,
        allocation.egress,
      );
    else if (boot === "cold" || operation === "restart")
      await waitForSshReady(sandbox, 120_000);
    else await waitForSshReady(sandbox, 30_000);
    await startProcess(
      sandbox.deploymentId,
      resolveSpawnSpec(sandbox.deployment),
      { awaitReady: true, workspaceId: sandbox.workspaceId },
    );
    if (liveStatus(sandbox.deploymentId) !== "running")
      throw new VmError("VM_BOOT_TIMEOUT", "bridge.ready", "unavailable");
    if (!fresh && allocation.egress)
      await applyGuestEgress(sandbox, allocation.egress);
    await setVmOutcome(sandbox);
    clearVmAutoRecoveryCooldown(sandbox.id);
    if (trigger) void runComputerSetup(sandbox, trigger);
    if (allocation.pendingBoot) {
      const current = sandbox.config as { vm: Prisma.InputJsonObject };
      const vm = { ...current.vm };
      delete vm.pendingBoot;
      delete vm.rebuildPhase;
      delete vm.failureCode;
      sandbox = await db.sandbox.update({
        where: { id: sandbox.id, workspaceId: sandbox.workspaceId, kind: "vm" },
        data: { config: { ...current, vm } },
        include: { deployment: true },
      });
    }
    await recordSandboxActivity(sandbox.id);
  } catch (error) {
    const failure = error instanceof VmError ? error : new VmError();
    await killProcess(sandbox.deploymentId, { finalStatus: "error" });
    await setVmOutcome(sandbox, failure.code);
    if (
      operation === "rebuild" ||
      sandbox.deployment.status !== "provisioning"
    ) {
      logSystemEvent("runtime.vm.lifecycle_failed", {
        domain: "runtime",
        workspaceId: sandbox.workspaceId,
        deploymentId: sandbox.deploymentId,
        outcome: "error",
        errorCode: failure.code,
        attributes: { operation: failure.operation, detail: failure.detail },
      });
    }
    throw failure;
  } finally {
    releaseTransition();
  }
}

/** A failed cleanup leaves its durable intent, so every step can be replayed. */
export async function deleteVm(sandbox: VmSandbox) {
  const where = {
    id: sandbox.deploymentId,
    workspaceId: sandbox.workspaceId,
    source: "sandbox",
    sandbox: { id: sandbox.id, kind: "vm" },
  };
  await db.deployment.update({ where, data: { status: "deleting" } });
  await cancelComputerSetup(sandbox.id);
  const allocation = storedVmAllocation.safeParse(
    (sandbox.config as { vm?: unknown } | null)?.vm,
  );
  if (allocation.success) invalidateVmProxy(allocation.data.ip);
  try {
    await stopWorkspaceSandboxMcps(sandbox.workspaceId, sandbox.id);
    await killProcess(sandbox.deploymentId, {
      preventRestart: true,
      finalStatus: "deleting",
    });
    await deleteVmResources(sandbox.id);
    await db.deployment.delete({ where });
  } catch {
    await db.deployment.updateMany({ where, data: { status: "deleting" } });
    throw new VmError();
  }
}
