import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import { z } from "zod";

export const IMAGE = "ubuntu-24.04-20261017";
export const POOL = "toolplane-vm";
export const NETWORK = "toolplane-vm";
export const POOL_PATH = "/var/lib/libvirt/images/toolplane-vm";
export const BASE = `base-${IMAGE}.qcow2`;
export const VmInput = z
  .object({
    name: z.string().trim().min(1).max(80),
    cpus: z.number().int().min(1).max(16).default(4),
    memoryGiB: z.number().int().min(1).max(64).default(8),
    diskGiB: z.number().int().min(10).max(500).default(50),
  })
  .strict();
export type VmSpec = {
  cpus: number;
  memoryMiB: number;
  diskGiB: number;
  image: string;
};
export function vmSpec(input: z.infer<typeof VmInput>): VmSpec {
  const { cpus, memoryGiB, diskGiB } = VmInput.parse(input);
  return { cpus, memoryMiB: memoryGiB * 1024, diskGiB, image: IMAGE };
}

const failures = z.enum([
  "VM_HOST_UNAVAILABLE",
  "VM_IMAGE_UNAVAILABLE",
  "VM_PROVISION_FAILED",
  "VM_BOOT_TIMEOUT",
]);
export type VmFailureCode = z.infer<typeof failures>;

// Public query projection. Reservation metadata stays in the durable record.
export const storedVmResources = z.object({
  cpus: z.number().int().min(1).max(16),
  memoryMiB: z.number().int().min(1024).max(65536).multipleOf(1024),
  diskGiB: z.number().int().min(10).max(500),
  image: z.literal(IMAGE),
});
const publicConfig = z.object({
  vm: storedVmResources.extend({ failureCode: failures.optional() }),
});
export function publicVmConfig(config: unknown) {
  return publicConfig.safeParse(config).data ?? {};
}
export const storedVmAllocation = publicConfig.shape.vm.extend({
  ip: z.ipv4(),
});
export class VmError extends Error {
  constructor(
    readonly code: VmFailureCode = "VM_PROVISION_FAILED",
    readonly operation = "provision",
    readonly detail:
      | "failed"
      | "permission_denied"
      | "timed_out"
      | "unavailable"
      | "invalid_volume_path" = "failed",
  ) {
    super(code);
  }
}

// Every host resource name is derived from a server-generated sandbox UUID.
export function vmIdentity(id: string) {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      id,
    )
  )
    throw new VmError();
  const octets = createHash("sha256")
    .update(id)
    .digest("hex")
    .slice(0, 10)
    .replace(/(..)(?=.)/g, "$1:");
  return { domain: `toolplane-vm-${id}`, mac: `02:${octets}` };
}

const ipv4Number = (ip: string) =>
  ip.split(".").reduce((value, octet) => value * 256 + Number(octet), 0);
export function ipv4Address(value: number) {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join(".");
}

export function vmSubnet(
  cidr = process.env.TOOLPLANE_VM_SUBNET ?? "10.213.0.0/24",
) {
  const match = /^([\d.]+)\/(\d{1,2})$/.exec(cidr);
  if (!match || !isIPv4(match[1])) throw new VmError("VM_HOST_UNAVAILABLE");
  const [, ip, mask] = match;
  const bits = Number(mask);
  const privatePrefix = ip.startsWith("10.")
    ? 8
    : ip.startsWith("192.168.")
      ? 16
      : /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
        ? 12
        : 32;
  const base = ipv4Number(ip);
  const size = 2 ** (32 - bits);
  if (bits < privatePrefix || bits > 30 || base % size !== 0)
    throw new VmError("VM_HOST_UNAVAILABLE");
  return {
    base,
    size,
    gateway: ipv4Address(base + 1),
    netmask: ipv4Address(2 ** 32 - size),
    dhcpStart: base + Math.min(100, size / 2),
    dhcpEnd: base + Math.min(250, size - 2),
  };
}
export function isVmAddress(ip: string, subnet = vmSubnet()) {
  if (!isIPv4(ip)) return false;
  const offset = ipv4Number(ip) - subnet.base;
  return offset >= 2 && offset <= subnet.size - 2;
}
export function networkXml() {
  const net = vmSubnet();
  return `<network><name>${NETWORK}</name><forward mode='nat'/><bridge name='tpvm0'/><port isolated='yes'/><ip address='${net.gateway}' netmask='${net.netmask}'><dhcp><range start='${ipv4Address(net.dhcpStart)}' end='${ipv4Address(net.dhcpEnd)}'/></dhcp></ip></network>`;
}
export const FILTER = "toolplane-vm-egress";
export function filterXml() {
  const denied = [
    ["10.0.0.0", 8],
    ["172.16.0.0", 12],
    ["192.168.0.0", 16],
    ["169.254.0.0", 16],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
  ];
  return `<filter name='${FILTER}' chain='ipv4' priority='-700'>
<rule action='accept' direction='out' priority='100'><all state='ESTABLISHED,RELATED'/></rule>
<rule action='accept' direction='out' priority='110'><udp dstipaddr='$GATEWAY' dstportstart='53'/></rule>
<rule action='accept' direction='out' priority='111'><tcp dstipaddr='$GATEWAY' dstportstart='53'/></rule>
<rule action='accept' direction='out' priority='112'><udp dstipaddr='255.255.255.255' srcportstart='68' dstportstart='67'/></rule>
<rule action='accept' direction='out' priority='113'><udp dstipaddr='$GATEWAY' srcportstart='68' dstportstart='67'/></rule>
${denied.map(([ip, mask], i) => `<rule action='drop' direction='out' priority='${200 + i}'><all dstipaddr='${ip}' dstipmask='${mask}'/></rule>`).join("\n")}
</filter>`;
}
// Enforce L2/IP anti-spoofing as well: a guest administrator controls its NIC.
export function nicFilterXml() {
  return `<filter name='toolplane-vm-nic' chain='root'><filterref filter='clean-traffic'/><filterref filter='${FILTER}'/><rule action='drop' direction='out' priority='-900'><mac protocolid='ipv6'/></rule></filter>`;
}
export function domainXml(
  id: string,
  spec: VmSpec,
  ip: string,
  volumes: { disk: string; seed: string },
  uuid?: string,
) {
  const { domain, mac } = vmIdentity(id);
  vmSpec({
    name: id,
    cpus: spec.cpus,
    diskGiB: spec.diskGiB,
    memoryGiB: spec.memoryMiB / 1024,
  });
  if (!isVmAddress(ip)) throw new VmError();
  // The pool is a dedicated directory. Exact expected basenames also reject
  // traversal, sibling pools, other guests' disks and XML metacharacters.
  if (
    volumes.disk !== `${POOL_PATH}/${id}.qcow2` ||
    volumes.seed !== `${POOL_PATH}/${id}-seed.iso`
  )
    throw new VmError(
      "VM_PROVISION_FAILED",
      "virsh.vol-path",
      "invalid_volume_path",
    );
  if (uuid !== undefined && !z.uuid().safeParse(uuid).success)
    throw new VmError();
  return `<domain type='kvm'><name>${domain}</name>${uuid ? `<uuid>${uuid}</uuid>` : ""}<memory unit='MiB'>${spec.memoryMiB}</memory><vcpu>${spec.cpus}</vcpu><os><type arch='x86_64'>hvm</type><boot dev='hd'/></os><features><acpi/><apic/></features><cpu mode='host-passthrough'/><devices>
<disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='${volumes.disk}'/><target dev='vda' bus='virtio'/></disk>
<disk type='file' device='cdrom'><driver name='qemu' type='raw'/><source file='${volumes.seed}'/><target dev='sda' bus='sata'/><readonly/></disk>
<interface type='network'><mac address='${mac}'/><source network='${NETWORK}'/><port isolated='yes'/><model type='virtio'/><filterref filter='toolplane-vm-nic'><parameter name='GATEWAY' value='${vmSubnet().gateway}'/><parameter name='IP' value='${ip}'/></filterref></interface><serial type='pty'/><console type='pty'/></devices></domain>`;
}
export function cloudInit(
  id: string,
  userPublic: string,
  hostPrivate: string,
  hostPublic: string,
) {
  return (
    "#cloud-config\n" +
    JSON.stringify({
      hostname: vmIdentity(id).domain,
      users: [
        {
          name: "toolplane",
          shell: "/bin/bash",
          sudo: "ALL=(ALL) NOPASSWD:ALL",
          ssh_authorized_keys: [userPublic.trim()],
        },
      ],
      ssh_pwauth: false,
      ssh_deletekeys: true,
      ssh_genkeytypes: [],
      ssh_keys: {
        ed25519_private: hostPrivate,
        ed25519_public: hostPublic.trim(),
      },
    })
  );
}
