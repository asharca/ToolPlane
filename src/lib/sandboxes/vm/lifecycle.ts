import "server-only";
import type { Deployment, Prisma, Sandbox } from "@prisma/client";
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
import { storedVmResources, VmError, type VmFailureCode } from "./config";
import {
  checkVmHost,
  deleteVmResources,
  provisionVm,
  redefineVmForRetry,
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

/** Caller owns the sandbox lifecycle queue. */
export async function runVmLifecycle(
  sandbox: VmSandbox,
  operation: "start" | "stop" | "restart",
) {
  if (sandbox.kind !== "vm" || sandbox.deployment.status === "deleting")
    throw new VmError();
  try {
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
    if (operation !== "start") {
      await stopWorkspaceSandboxMcps(sandbox.workspaceId, sandbox.id);
      await checkVmHost();
      if (operation === "stop") {
        await saveVm(sandbox.id);
        await stopProcess(sandbox.deploymentId);
        return;
      }
      await killProcess(sandbox.deploymentId, { finalStatus: "provisioning" });
      await restartVm(sandbox.id);
    }
    await startProcess(
      sandbox.deploymentId,
      resolveSpawnSpec(sandbox.deployment),
      { awaitReady: true, workspaceId: sandbox.workspaceId },
    );
    if (liveStatus(sandbox.deploymentId) !== "running")
      throw new VmError("VM_BOOT_TIMEOUT", "bridge.ready", "unavailable");
    await setVmOutcome(sandbox);
    await recordSandboxActivity(sandbox.id);
  } catch (error) {
    const failure = error instanceof VmError ? error : new VmError();
    await killProcess(sandbox.deploymentId, { finalStatus: "error" });
    await setVmOutcome(sandbox, failure.code);
    if (sandbox.deployment.status !== "provisioning") {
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
