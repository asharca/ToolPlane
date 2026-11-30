import "server-only";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import {
  egressPolicy,
  guestProxyFiles,
  storedVmAllocation,
  VmError,
  type EgressPolicy,
} from "./config";
import type { ComputerEgressView } from "./computer-contract";
import { invalidateVmProxy, vmProxyAvailable } from "./egress-proxy";
import { execInGuest, type GuestTarget } from "./guest-exec";
import { installVmEgress } from "./libvirt";
import type { VmSandbox } from "./lifecycle";

export async function getComputerEgressView(
  sandboxId: string,
): Promise<ComputerEgressView> {
  const row = await db.sandbox.findUniqueOrThrow({
    where: { id: sandboxId, kind: "vm" },
    select: { config: true },
  });
  return computerEgressView(row.config);
}

export function computerEgressView(
  value: Prisma.JsonValue,
): ComputerEgressView {
  const config = value as { vm: { egress?: unknown } };
  const policy =
    config.vm.egress === undefined
      ? { mode: "all" as const, hosts: [] }
      : egressPolicy.parse(config.vm.egress);
  return { ...policy, proxyAvailable: vmProxyAvailable() };
}

/** Only modify ToolPlane's marked environment block and its two owned files. */
export async function applyGuestEgress(
  target: GuestTarget,
  policy: EgressPolicy,
) {
  const [environment, profile, apt] = guestProxyFiles(policy.mode);
  const update = [
    "set -eu",
    "touch /etc/environment",
    "sed -i '/^# ToolPlane proxy begin$/,/^# ToolPlane proxy end$/d' /etc/environment",
    `rm -f ${profile.path} ${apt.path}`,
  ];
  // All three files are generated locally from validated numeric gateway and port.
  for (const file of [environment, profile, apt]) {
    update.push(
      `cat ${file === environment ? ">>" : ">"} ${file.path} <<'TOOLPLANE_PROXY'\n${file.content}TOOLPLANE_PROXY`,
    );
  }
  const result = await execInGuest(target, {
    command: `sudo -n /bin/sh <<'TOOLPLANE_CONFIG'\n${update.join("\n")}\nTOOLPLANE_CONFIG`,
  });
  if (result.exitCode !== 0)
    throw new VmError("VM_HOST_UNAVAILABLE", "egress.guest");
}

/** Caller holds the VM queue. The pending record denies all proxy requests
 * until the live, persistent and saved definitions agree with the policy. */
export async function persistVmEgress(
  sandbox: VmSandbox,
  policy: EgressPolicy,
  applyLive = true,
) {
  const config = sandbox.config as { vm: Prisma.InputJsonObject };
  const allocation = storedVmAllocation.parse(config.vm);
  const where = {
    id: sandbox.id,
    workspaceId: sandbox.workspaceId,
    kind: "vm",
  };
  // Commit permission to use direct egress before removing a restricted host filter.
  // Restricted policies become effective only after all filter attachments succeed.
  const pending = {
    ...config.vm,
    ...(policy.mode === "all" ? { egress: policy } : {}),
    egressPending: policy,
  };
  await db.sandbox.update({
    where,
    data: { config: { ...config, vm: pending } },
  });
  invalidateVmProxy(allocation.ip);
  await installVmEgress(sandbox.id, allocation.ip, policy);
  if (applyLive && sandbox.deployment.status === "running")
    await applyGuestEgress(sandbox, policy);
  const vm = { ...config.vm, egress: policy };
  delete (vm as Record<string, unknown>).egressPending;
  const updated = await db.sandbox.update({
    where,
    data: { config: { ...config, vm } },
    include: { deployment: true },
  });
  invalidateVmProxy(allocation.ip);
  return updated;
}
