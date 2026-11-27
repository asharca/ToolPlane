/** Public `Sandbox.config.vm` fields the console displays for KVM computers. */
export type SandboxVmView = {
  cpus: number;
  memoryMiB: number;
  diskGiB: number;
  failureCode: VmFailureCode | null;
};

export const VM_FAILURE_MESSAGES = {
  VM_HOST_UNAVAILABLE: "vmFailureHostUnavailable",
  VM_IMAGE_UNAVAILABLE: "vmFailureImageUnavailable",
  VM_PROVISION_FAILED: "vmFailureProvisionFailed",
  VM_BOOT_TIMEOUT: "vmFailureBootTimeout",
} as const;

export type VmFailureCode = keyof typeof VM_FAILURE_MESSAGES;

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : null;
}

export function vmFromConfig(config: unknown): SandboxVmView | null {
  if (!config || typeof config !== "object" || Array.isArray(config))
    return null;
  const vm = (config as Record<string, unknown>).vm;
  if (!vm || typeof vm !== "object" || Array.isArray(vm)) return null;
  const record = vm as Record<string, unknown>;
  const cpus = positiveInt(record.cpus);
  const memoryMiB = positiveInt(record.memoryMiB);
  const diskGiB = positiveInt(record.diskGiB);
  if (cpus === null || memoryMiB === null || diskGiB === null) return null;
  const code = record.failureCode;
  return {
    cpus,
    memoryMiB,
    diskGiB,
    failureCode:
      typeof code === "string" && Object.hasOwn(VM_FAILURE_MESSAGES, code)
        ? (code as VmFailureCode)
        : null,
  };
}

/** Memory in GiB for display; fractional sizes keep one decimal. */
export function vmMemoryGiB(memoryMiB: number): string {
  const gib = memoryMiB / 1024;
  return Number.isInteger(gib) ? String(gib) : gib.toFixed(1);
}

/**
 * VM image and disk preparation runs before any supervisor bridge exists, so
 * the durable `provisioning` status wins over the live (bridge) status.
 */
export function sandboxDisplayStatus(
  kind: string,
  dbStatus: string,
  liveStatus: (dbStatus: string) => string,
): string {
  return kind === "vm" && dbStatus === "provisioning"
    ? "provisioning"
    : liveStatus(dbStatus);
}
