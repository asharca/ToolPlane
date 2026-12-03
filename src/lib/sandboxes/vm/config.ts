import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import { z } from "zod";
import {
  EGRESS_LIMITS,
  type ComputerLayoutView,
  type EgressMode,
} from "./computer-contract";

export const IMAGE = "ubuntu-24.04-20261017";
export const DESKTOP_IMAGE = "ubuntu-24.04-desktop-20261017";
export const VM_IMAGES = [IMAGE, DESKTOP_IMAGE] as const;
export type VmImageId = (typeof VM_IMAGES)[number];
export function baseImageVolume(image: VmImageId) {
  return `base-${image}.qcow2`;
}
export const POOL = "toolplane-vm";
export const NETWORK = "toolplane-vm";
export const POOL_PATH = "/var/lib/libvirt/images/toolplane-vm";
export const BASE = baseImageVolume(IMAGE);
export const SYSTEM_DISK_GIB = 20;
export const egressPolicy = z
  .object({
    mode: z.enum(["all", "allowlist", "blocklist"]),
    hosts: z
      .array(
        z
          .string()
          .trim()
          .toLowerCase()
          .max(EGRESS_LIMITS.hostLength)
          .regex(
            /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
          ),
      )
      .max(EGRESS_LIMITS.hosts)
      .transform((hosts) => [...new Set(hosts)]),
  })
  .strict();
export type EgressPolicy = z.infer<typeof egressPolicy>;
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
  image: VmImageId;
};
export function vmSpec(
  input: z.infer<typeof VmInput>,
  image: VmImageId = IMAGE,
): VmSpec {
  const { cpus, memoryGiB, diskGiB } = VmInput.parse(input);
  return {
    cpus,
    memoryMiB: memoryGiB * 1024,
    diskGiB,
    image: z.enum(VM_IMAGES).parse(image),
  };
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
  image: z.enum(VM_IMAGES),
});
const publicConfig = z.object({
  vm: storedVmResources.extend({
    failureCode: failures.optional(),
    systemDiskGiB: z.literal(SYSTEM_DISK_GIB).optional(),
    dataDiskGiB: storedVmResources.shape.diskGiB.optional(),
  }),
});
export function publicVmConfig(config: unknown) {
  const vm = publicConfig.safeParse(config).data?.vm;
  if (!vm) return {};
  const layout: ComputerLayoutView = {
    rebuildable:
      vm.systemDiskGiB === SYSTEM_DISK_GIB && vm.dataDiskGiB === vm.diskGiB,
    systemDiskGiB: vm.systemDiskGiB ?? null,
    dataDiskGiB: vm.dataDiskGiB ?? null,
  };
  return { vm: { ...vm, ...layout } };
}
export const storedVmAllocation = publicConfig.shape.vm.extend({
  ip: z.ipv4(),
  egress: egressPolicy.optional(),
  egressPending: egressPolicy.optional(),
  pendingBoot: z.enum(["first_boot", "rebuild"]).optional(),
  rebuildPhase: z.enum(["replace", "boot"]).optional(),
});

const AUTO_RECOVERABLE_VM_FAILURES = new Set<VmFailureCode>([
  "VM_PROVISION_FAILED",
  "VM_BOOT_TIMEOUT",
]);

/** True only for provisioned, non-rebuilding VMs whose error can heal on start. */
export function isAutoRecoverableVmError(config: unknown): boolean {
  const raw =
    config && typeof config === "object" && !Array.isArray(config)
      ? (config as { vm?: unknown }).vm
      : null;
  const parsed = storedVmAllocation.safeParse(raw);
  if (!parsed.success || parsed.data.pendingBoot !== undefined) return false;
  return (
    parsed.data.failureCode === undefined ||
    AUTO_RECOVERABLE_VM_FAILURES.has(parsed.data.failureCode)
  );
}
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
export function vmProxyPort() {
  const port = Number(process.env.TOOLPLANE_VM_PROXY_PORT ?? 3128);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new VmError("VM_HOST_UNAVAILABLE", "proxy.port");
  return port;
}
export function guestProxyFiles(mode: EgressMode = "all") {
  const url = `http://${vmSubnet().gateway}:${vmProxyPort()}`;
  const noProxy = mode === "all" ? "*" : "127.0.0.1,localhost,::1";
  const apt = mode === "all" ? "DIRECT" : url;
  const env = ["http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY"]
    .map((key) => `${key}=${url}`)
    .concat(`no_proxy=${noProxy}`, `NO_PROXY=${noProxy}`);
  return [
    {
      path: "/etc/environment",
      append: true,
      content: `\n# ToolPlane proxy begin\n${env.join("\n")}\n# ToolPlane proxy end\n`,
    },
    {
      path: "/etc/profile.d/toolplane-proxy.sh",
      content: env.map((line) => `export ${line}\n`).join(""),
    },
    {
      path: "/etc/apt/apt.conf.d/80toolplane-proxy",
      content: `Acquire::http::Proxy "${apt}";\nAcquire::https::Proxy "${apt}";\n`,
    },
  ];
}
function ipv4Rules(mode?: EgressMode) {
  const denied = [
    ["10.0.0.0", 8],
    ["172.16.0.0", 12],
    ["192.168.0.0", 16],
    ["169.254.0.0", 16],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
  ];
  // On tightening, previously established direct connections must lose access too.
  // Keep guest replies to the pinned SSH bridge, DNS/DHCP and proxy flows.
  const established =
    mode && mode !== "all"
      ? "<tcp srcportstart='22' state='ESTABLISHED'/>"
      : "<all state='ESTABLISHED,RELATED'/>";
  return `<rule action='accept' direction='out' priority='100'>${established}</rule>
<rule action='accept' direction='out' priority='110'><udp dstipaddr='$GATEWAY' dstportstart='53'/></rule>
<rule action='accept' direction='out' priority='111'><tcp dstipaddr='$GATEWAY' dstportstart='53'/></rule>
<rule action='accept' direction='out' priority='112'><udp dstipaddr='255.255.255.255' srcportstart='68' dstportstart='67'/></rule>
<rule action='accept' direction='out' priority='113'><udp dstipaddr='$GATEWAY' srcportstart='68' dstportstart='67'/></rule>
${mode ? `<rule action='accept' direction='out' priority='115'><tcp dstipaddr='$GATEWAY' dstportstart='${vmProxyPort()}'/></rule>` : ""}
${denied.map(([ip, mask], i) => `<rule action='drop' direction='out' priority='${200 + i}'><all dstipaddr='${ip}' dstipmask='${mask}'/></rule>`).join("\n")}
${mode && mode !== "all" ? "<rule action='drop' direction='out' priority='300'><all/></rule>" : ""}`;
}
export function filterXml() {
  return `<filter name='${FILTER}' chain='ipv4' priority='-700'>${ipv4Rules()}</filter>`;
}
// Enforce L2/IP anti-spoofing as well: a guest administrator controls its NIC.
export function nicFilterXml() {
  return `<filter name='toolplane-vm-nic' chain='root'><filterref filter='clean-traffic'/><filterref filter='${FILTER}'/><rule action='drop' direction='out' priority='-900'><mac protocolid='ipv6'/></rule></filter>`;
}
export function vmNicFilterXml(id: string, mode: EgressMode) {
  return `<filter name='${vmIdentity(id).domain}' chain='root'><filterref filter='clean-traffic'/>
<rule action='drop' direction='out' priority='-900'><mac protocolid='ipv6'/></rule>
${ipv4Rules(mode)}</filter>`;
}
export function domainXml(
  id: string,
  spec: VmSpec,
  ip: string,
  volumes: {
    disk: string;
    seed: string;
    data?: string;
    initializeHome?: boolean;
  },
  uuid?: string,
  dedicatedFilter = volumes.data !== undefined,
) {
  const { domain, mac } = vmIdentity(id);
  vmSpec(
    {
      name: id,
      cpus: spec.cpus,
      diskGiB: spec.diskGiB,
      memoryGiB: spec.memoryMiB / 1024,
    },
    spec.image,
  );
  if (!isVmAddress(ip)) throw new VmError();
  // The pool is a dedicated directory. Exact expected basenames also reject
  // traversal, sibling pools, other guests' disks and XML metacharacters.
  if (
    volumes.disk !== `${POOL_PATH}/${id}.qcow2` ||
    (volumes.data !== undefined &&
      volumes.data !== `${POOL_PATH}/${id}-data.qcow2`) ||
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
${volumes.data ? `<disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='${volumes.data}'/><target dev='vdb' bus='virtio'/><serial>${volumes.initializeHome ? "tp-home-init" : "tp-home"}</serial></disk>` : ""}
<disk type='file' device='cdrom'><driver name='qemu' type='raw'/><source file='${volumes.seed}'/><target dev='sda' bus='sata'/><readonly/></disk>
<interface type='network'><mac address='${mac}'/><source network='${NETWORK}'/><port isolated='yes'/><model type='virtio'/><filterref filter='${dedicatedFilter ? domain : "toolplane-vm-nic"}'><parameter name='GATEWAY' value='${vmSubnet().gateway}'/><parameter name='IP' value='${ip}'/></filterref></interface><serial type='pty'/><console type='pty'/></devices></domain>`;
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
      // The pinned Noble image runs disk_setup and mounts before users_groups.
      fs_setup: [
        {
          device: "/dev/vdb",
          partition: "none",
          filesystem: "ext4",
          label: "tp-home",
          overwrite: false,
          // Only the initial allocation advertises the initialization serial. Even
          // an unrecognizable filesystem on a retained disk is left intact on rebuild.
          cmd: 'set -e; [ /dev/disk/by-id/virtio-tp-home-init -ef /dev/vdb ] || exit 0; sig=$(wipefs --noheadings --output TYPE /dev/vdb); [ -n "$sig" ] || mkfs.ext4 -F -L tp-home /dev/vdb',
        },
      ],
      mounts: [["/dev/vdb", "/home", "ext4", "defaults", "0", "2"]],
      write_files: guestProxyFiles(),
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
      // The schema requires at least one type; ed25519 is supplied by ssh_keys.
      ssh_genkeytypes: ["ed25519"],
      ssh_keys: {
        ed25519_private: hostPrivate,
        ed25519_public: hostPublic.trim(),
      },
    })
  );
}
