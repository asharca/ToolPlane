import "server-only";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { serializeSandboxStep } from "@/lib/agents/sandbox-execution-gate";
import { assertRuntimeOwner } from "@/lib/runtime/ownership-state";
import { encryptSecretText } from "@/lib/security/secrets";
import {
  baseImageVolume,
  cloudInit,
  domainXml,
  FILTER,
  filterXml,
  IMAGE,
  ipv4Address,
  isVmAddress,
  NETWORK,
  networkXml,
  nicFilterXml,
  POOL,
  POOL_PATH,
  storedVmAllocation,
  SYSTEM_DISK_GIB,
  vmNicFilterXml,
  type EgressPolicy,
  VmError,
  type VmImageId,
  vmIdentity,
  vmSubnet,
  type VmSpec,
} from "./config";

const exec = promisify(execFile);
const IMAGE_URL =
  "https://cloud-images.ubuntu.com/releases/noble/release-20261017/ubuntu-24.04-server-cloudimg-amd64.img";
const IMAGE_SHA =
  "04e8f2461a16a44e78a370284471f29616cdd9baf1893df25807b71f985b6c94";
const IMAGE_BYTES = 621284352;

async function command(bin: string, args: string[], timeout = 30_000) {
  assertRuntimeOwner();
  try {
    const { stdout } = await exec(bin, args, {
      timeout,
      killSignal: "SIGKILL",
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
    });
    return stdout.trim();
  } catch (error) {
    // Classify stderr locally. Even the execFile error message contains argv.
    const failure = error as {
      stderr?: string;
      killed?: boolean;
      code?: string;
    };
    const detail = /permission denied/i.test(failure.stderr ?? "")
      ? "permission_denied"
      : failure.killed
        ? "timed_out"
        : failure.code === "ENOENT"
          ? "unavailable"
          : "failed";
    throw new VmError(
      "VM_PROVISION_FAILED",
      bin === "virsh" ? `virsh.${args[2]}` : bin,
      detail,
    );
  }
}
export function vmHostConfigured(
  uri = process.env.TOOLPLANE_LIBVIRT_URI ?? "qemu:///system",
) {
  return /^qemu(?:\+unix)?:\/\/\/(system|session)(?:\?socket=\/[a-zA-Z0-9_./-]+)?$/.test(
    uri,
  );
}
const LONG_VIRSH_COMMANDS = new Set(["vol-upload", "managedsave", "start"]);

function virsh(...args: string[]) {
  const uri = process.env.TOOLPLANE_LIBVIRT_URI ?? "qemu:///system";
  if (!vmHostConfigured(uri)) throw new VmError("VM_HOST_UNAVAILABLE");
  return command(
    "virsh",
    ["--connect", uri, ...args],
    LONG_VIRSH_COMMANDS.has(args[0]) ? 300_000 : 30_000,
  );
}
export async function checkVmHost() {
  try {
    vmSubnet();
    await virsh("version");
  } catch (error) {
    throw new VmError(
      "VM_HOST_UNAVAILABLE",
      "virsh.version",
      error instanceof VmError ? error.detail : "failed",
    );
  }
}
async function names(...args: string[]) {
  return (await virsh(...args, "--name")).split(/\s+/).filter(Boolean);
}
export function listVmDomains() {
  return names("list", "--all");
}
export async function listRunningVmDomains(): Promise<Set<string>> {
  return new Set(await names("list", "--state-running"));
}
async function volumes() {
  return (await virsh("vol-list", POOL))
    .split("\n")
    .slice(2)
    .map((line) => line.trim().split(/\s+/, 1)[0]);
}
async function xmlCommand(directory: string, action: string, xml: string) {
  const file = path.join(directory, "definition.xml");
  await writeFile(file, xml, { mode: 0o600 });
  await virsh(action, file);
}
export async function ensureVmInfrastructure(dir: string) {
  if (!(await names("pool-list", "--all")).includes(POOL))
    await virsh("pool-define-as", POOL, "dir", "--target", POOL_PATH);
  const poolXml = await virsh("pool-dumpxml", POOL);
  if (
    !poolXml.includes("<pool type='dir'>") ||
    !poolXml.includes(`<path>${POOL_PATH}</path>`)
  )
    throw new VmError("VM_HOST_UNAVAILABLE", "virsh.pool-dumpxml");
  if (!(await names("pool-list")).includes(POOL)) {
    await virsh("pool-build", POOL);
    await virsh("pool-start", POOL);
  }
  await virsh("pool-autostart", POOL);
  if (!(await names("net-list", "--all")).includes(NETWORK))
    await xmlCommand(dir, "net-define", networkXml());
  if (!(await names("net-list")).includes(NETWORK))
    await virsh("net-start", NETWORK);
  await virsh("net-autostart", NETWORK);
  const xml = await virsh("net-dumpxml", NETWORK);
  const net = vmSubnet();
  if (
    !xml.includes("<forward mode='nat'") ||
    !xml.includes(
      `<range start='${ipv4Address(net.dhcpStart)}' end='${ipv4Address(net.dhcpEnd)}'/>`,
    ) ||
    !xml.includes("<port isolated='yes'/>") ||
    !xml.includes(`address='${net.gateway}'`) ||
    !xml.includes(`netmask='${net.netmask}'`) ||
    !xml.includes("<bridge name='tpvm0'")
  )
    throw new VmError("VM_HOST_UNAVAILABLE");
  await ensureFilters(dir, [
    [FILTER, filterXml()],
    ["toolplane-vm-nic", nicFilterXml()],
  ]);
}

// nwfilter-list has no --name option. Preserve UUIDs across live redefinitions.
async function filterNames() {
  return new Map(
    (await virsh("nwfilter-list"))
      .split("\n")
      .slice(2)
      .map((line) => {
        const [uuid, name] = line.trim().split(/\s+/);
        return [name, uuid];
      }),
  );
}
async function ensureFilters(dir: string, definitions: [string, string][]) {
  const filters = await filterNames();
  for (const [name, desired] of definitions) {
    let definition = desired;
    if (filters.has(name)) {
      const existing = await virsh("nwfilter-dumpxml", name);
      const uuid = filters.get(name);
      if (
        !uuid ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(uuid) ||
        !existing.includes(`<uuid>${uuid}</uuid>`)
      )
        throw new VmError("VM_HOST_UNAVAILABLE", "virsh.nwfilter-dumpxml");
      definition = desired.replace(">", `><uuid>${uuid}</uuid>`);
      if (
        definition.replace(/>\s+</g, "><") === existing.replace(/>\s+</g, "><")
      )
        continue;
    }
    await xmlCommand(dir, "nwfilter-define", definition);
  }
}
/** True only when the pool is active and holds both the volume and its completion marker. */
export async function hasLocalVmImage(image: VmImageId): Promise<boolean> {
  if (!(await names("pool-list")).includes(POOL)) return false;
  const base = baseImageVolume(image);
  const existing = await volumes();
  return existing.includes(base) && existing.includes(`${base}.verified`);
}

async function ensureImage(dir: string, image: VmImageId = IMAGE) {
  // A daemon/process interruption during upload leaves a volume by name. Only
  // a separate completion marker, created after upload, makes it reusable.
  const base = baseImageVolume(image);
  const marker = `${base}.verified`;
  try {
    const existing = await volumes();
    if (existing.includes(marker) && existing.includes(base)) return;
    if (image !== IMAGE)
      throw new VmError("VM_IMAGE_UNAVAILABLE", "prepare_image", "unavailable");
    if (existing.includes(marker))
      await virsh("vol-delete", marker, "--pool", POOL);
    const response = await fetch(IMAGE_URL, {
      signal: AbortSignal.timeout(600_000),
    });
    if (!response.ok || !response.body) throw new VmError();
    const imageFile = path.join(dir, "base.img");
    const sha = createHash("sha256");
    let bytes = 0;
    await pipeline(
      Readable.fromWeb(response.body as ReadableStream<Uint8Array>),
      new Transform({
        transform(chunk: Buffer, _, callback) {
          bytes += chunk.length;
          if (bytes > IMAGE_BYTES) return callback(new VmError());
          sha.update(chunk);
          callback(null, chunk);
        },
      }),
      createWriteStream(imageFile, { mode: 0o600, flags: "wx" }),
    );
    if (bytes !== IMAGE_BYTES || sha.digest("hex") !== IMAGE_SHA)
      throw new VmError();
    if (existing.includes(base))
      await virsh("vol-delete", base, "--pool", POOL);
    await virsh(
      "vol-create-as",
      POOL,
      base,
      String(bytes),
      "--format",
      "qcow2",
    );
    await virsh("vol-upload", base, imageFile, "--pool", POOL);
    await virsh("pool-refresh", POOL);
    await virsh("vol-create-as", POOL, marker, "1", "--format", "raw");
  } catch (error) {
    throw new VmError(
      "VM_IMAGE_UNAVAILABLE",
      error instanceof VmError ? error.operation : "prepare_image",
      error instanceof VmError ? error.detail : "failed",
    );
  }
}
function hostEntries(xml: string) {
  return [...xml.matchAll(/<host\s+([^>]+)\/>/g)].map(([, attributes]) =>
    Object.fromEntries(
      [...attributes.matchAll(/([\w-]+)='([^']*)'/g)].map(([, key, value]) => [
        key,
        value,
      ]),
    ),
  );
}
function hostXml(id: string, ip: string) {
  const { mac, domain } = vmIdentity(id);
  if (!isVmAddress(ip)) throw new VmError();
  return `<host mac='${mac}' name='${domain}' ip='${ip}'/>`;
}
/** dnsmasq keeps a deleted VM's lease until it expires and refuses to hand
 * that address to a new MAC, so a reused address would never reach the guest. */
async function leasedAddresses() {
  const output = await virsh("net-dhcp-leases", NETWORK);
  return new Set(
    [...output.matchAll(/\s(\d+\.\d+\.\d+\.\d+)\/\d+\s/g)].map(([, ip]) => ip),
  );
}
async function reserve(id: string) {
  const { mac, domain } = vmIdentity(id);
  const hosts = hostEntries(await virsh("net-dumpxml", NETWORK));
  if (hosts.some((host) => host.mac === mac || host.name === domain))
    throw new VmError();
  const net = vmSubnet();
  const used = new Set([
    ...hosts.map((host) => host.ip),
    ...(await leasedAddresses()),
  ]);
  for (
    let address = net.base + 2;
    address < net.base + net.size - 1;
    address++
  ) {
    if (net.size > 4 && address >= net.dhcpStart && address <= net.dhcpEnd)
      continue;
    const ip = ipv4Address(address);
    if (used.has(ip)) continue;
    await virsh(
      "net-update",
      NETWORK,
      "add-last",
      "ip-dhcp-host",
      hostXml(id, ip),
      "--live",
      "--config",
    );
    return ip;
  }
  throw new VmError();
}
export async function verifyVmReservation(id: string, host: string) {
  const { mac, domain } = vmIdentity(id);
  if (!isVmAddress(host)) throw new VmError();
  const entries = hostEntries(await virsh("net-dumpxml", NETWORK));
  if (
    !entries.some(
      (entry) =>
        entry.ip === host && entry.mac === mac && entry.name === domain,
    )
  )
    throw new VmError();
  return host;
}
async function generateKey(dir: string, name: string) {
  const file = path.join(dir, name);
  await command("ssh-keygen", [
    "-q",
    "-t",
    "ed25519",
    "-N",
    "",
    "-C",
    "",
    "-f",
    file,
  ]);
  return {
    privateKey: await readFile(file, "utf8"),
    publicKey: (await readFile(`${file}.pub`, "utf8")).trim(),
  };
}
const mutate = <T>(operation: () => Promise<T>) =>
  serializeSandboxStep("libvirt:toolplane-vm", operation);
async function defineVm(
  directory: string,
  id: string,
  spec: VmSpec & {
    dataDiskGiB?: number;
    egress?: EgressPolicy;
    pendingBoot?: "first_boot" | "rebuild";
  },
  ip: string,
  uuid?: string,
) {
  vmIdentity(id);
  const [disk, seed, data] = await Promise.all([
    virsh("vol-path", "--pool", POOL, `${id}.qcow2`),
    virsh("vol-path", "--pool", POOL, `${id}-seed.iso`),
    spec.dataDiskGiB === undefined
      ? undefined
      : virsh("vol-path", "--pool", POOL, `${id}-data.qcow2`),
  ]);
  const dedicated = data !== undefined || spec.egress !== undefined;
  if (dedicated)
    await ensureFilters(directory, [
      [vmIdentity(id).domain, vmNicFilterXml(id, spec.egress?.mode ?? "all")],
    ]);
  await xmlCommand(
    directory,
    "define",
    domainXml(
      id,
      spec,
      ip,
      { disk, seed, data, initializeHome: spec.pendingBoot === "first_boot" },
      uuid,
      dedicated,
    ),
  );
}

/** Rebuild only the persistent domain definition from the existing allocation. */
export async function redefineVmForRetry(id: string, config: unknown) {
  const { domain } = vmIdentity(id);
  const allocation = storedVmAllocation.safeParse(
    config && typeof config === "object" && "vm" in config ? config.vm : null,
  );
  if (!allocation.success)
    throw new VmError("VM_PROVISION_FAILED", "read_allocation");
  await checkVmHost();
  const ip = await verifyVmReservation(id, allocation.data.ip);
  const uuid = await virsh("domuuid", domain);
  const directory = await mkdtemp(path.join(os.tmpdir(), "toolplane-vm-"));
  try {
    await defineVm(directory, id, allocation.data, ip, uuid);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
export async function listVmDataVolumes() {
  const result: { id: string; volume: string }[] = [];
  if (!(await names("pool-list")).includes(POOL)) return result;
  for (const volume of await volumes()) {
    const id =
      /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})-data\.qcow2$/.exec(
        volume,
      )?.[1];
    if (id) result.push({ id, volume });
  }
  return result;
}

/** Rebind legacy NICs in live, persistent and managed-save definitions. Identify
 * the interface by its generated MAC, never by index or by a guest-supplied name. */
export async function installVmEgress(
  id: string,
  ip: string,
  policy: EgressPolicy,
) {
  const { domain, mac } = vmIdentity(id);
  await mutate(async () => {
    await verifyVmReservation(id, ip);
    const dir = await mkdtemp(path.join(os.tmpdir(), "toolplane-vm-"));
    try {
      await ensureFilters(dir, [[domain, vmNicFilterXml(id, policy.mode)]]);
      const running = (await virsh("domstate", domain)) !== "shut off";
      const targets = [
        "config",
        ...(running
          ? ["live"]
          : (await hasManagedSave(domain))
            ? ["saved"]
            : []),
      ];
      for (const target of targets) {
        const xml =
          target === "saved"
            ? await virsh("managedsave-dumpxml", domain)
            : await virsh(
                "dumpxml",
                domain,
                ...(target === "config" ? ["--inactive"] : []),
              );
        const nics = xml
          .match(/<interface\s[^>]*>[\s\S]*?<\/interface>/g)
          ?.filter(
            (nic) =>
              nic.includes(`<mac address='${mac}'`) &&
              nic.includes(`<source network='${NETWORK}'`),
          );
        if (nics?.length !== 1)
          throw new VmError("VM_HOST_UNAVAILABLE", "egress.interface");
        const [nic] = nics;
        if (nic.includes(`<filterref filter='${domain}'`)) continue;
        if (!nic.includes("<filterref filter='toolplane-vm-nic'"))
          throw new VmError("VM_HOST_UNAVAILABLE", "egress.interface");
        const updated = nic.replace(
          "<filterref filter='toolplane-vm-nic'",
          `<filterref filter='${domain}'`,
        );
        const file = path.join(dir, "nic.xml");
        await writeFile(
          file,
          target === "saved" ? xml.replace(nic, () => updated) : updated,
          { mode: 0o600 },
        );
        if (target === "saved") await virsh("managedsave-define", domain, file);
        else await virsh("update-device", domain, file, `--${target}`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

async function createSystemOverlay(id: string, image: VmImageId = IMAGE) {
  await virsh(
    "vol-create-as",
    POOL,
    `${id}.qcow2`,
    `${SYSTEM_DISK_GIB}G`,
    "--format",
    "qcow2",
    "--backing-vol",
    baseImageVolume(image),
    "--backing-vol-format",
    "qcow2",
  );
}

async function hasManagedSave(domain: string) {
  const match = /^Managed save:\s+(yes|no)\s*$/m.exec(
    await virsh("dominfo", domain),
  );
  if (!match) throw new VmError("VM_HOST_UNAVAILABLE", "virsh.dominfo");
  return match[1] === "yes";
}

/** The allocation and intent are already committed. Only the system volume can be removed here. */
export async function replaceSystemOverlay(id: string, config: unknown) {
  const { domain } = vmIdentity(id);
  const vm = storedVmAllocation.parse(
    config && typeof config === "object" && "vm" in config ? config.vm : null,
  );
  if (vm.dataDiskGiB !== vm.diskGiB || vm.systemDiskGiB !== SYSTEM_DISK_GIB)
    throw new VmError();
  await mutate(async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "toolplane-vm-"));
    try {
      await ensureVmInfrastructure(dir);
      await ensureImage(dir, vm.image);
      await verifyVmReservation(id, vm.ip);
      const uuid = await virsh("domuuid", domain);
      // Validate both retained volumes before touching the system disk. A retry may
      // find no system volume after a crash between vol-delete and vol-create-as.
      const [data, seed] = await Promise.all(
        [`${id}-data.qcow2`, `${id}-seed.iso`].map((name) =>
          virsh("vol-path", "--pool", POOL, name),
        ),
      );
      domainXml(
        id,
        vm,
        vm.ip,
        { disk: `${POOL_PATH}/${id}.qcow2`, data, seed },
        uuid,
      );
      if ((await virsh("domstate", domain)) !== "shut off")
        await virsh("destroy", domain);
      if (await hasManagedSave(domain))
        await virsh("managedsave-remove", domain);
      if ((await volumes()).includes(`${id}.qcow2`)) {
        const disk = await virsh("vol-path", "--pool", POOL, `${id}.qcow2`);
        domainXml(id, vm, vm.ip, { disk, data, seed }, uuid);
        await virsh("vol-delete", `${id}.qcow2`, "--pool", POOL);
      }
      await createSystemOverlay(id, vm.image);
      await defineVm(dir, id, vm, vm.ip, uuid);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

export async function provisionVm(id: string, spec: VmSpec) {
  const identity = vmIdentity(id);
  const dir = await mkdtemp(path.join(os.tmpdir(), "toolplane-vm-")); // mode 0700
  try {
    const [user, host] = await Promise.all([
      generateKey(dir, "user"),
      generateKey(dir, "host"),
    ]);
    const userData = path.join(dir, "user-data");
    const metaData = path.join(dir, "meta-data");
    const seed = path.join(dir, "seed.iso");
    await writeFile(
      userData,
      cloudInit(id, user.publicKey, host.privateKey, host.publicKey),
      { mode: 0o600 },
    );
    await writeFile(
      metaData,
      JSON.stringify({ "instance-id": id, "local-hostname": identity.domain }),
      { mode: 0o600 },
    );
    await command("cloud-localds", [seed, userData, metaData]);
    const ip = await mutate(async () => {
      await checkVmHost();
      await ensureVmInfrastructure(dir);
      await ensureImage(dir, spec.image);
      const address = await reserve(id);
      await createSystemOverlay(id, spec.image);
      await virsh(
        "vol-create-as",
        POOL,
        `${id}-data.qcow2`,
        `${spec.diskGiB}G`,
        "--allocation",
        "0",
        "--format",
        "qcow2",
      );
      await virsh(
        "vol-create-as",
        POOL,
        `${id}-seed.iso`,
        String((await stat(seed)).size),
        "--format",
        "raw",
      );
      await virsh("vol-upload", `${id}-seed.iso`, seed, "--pool", POOL);
      await defineVm(
        dir,
        id,
        { ...spec, dataDiskGiB: spec.diskGiB, pendingBoot: "first_boot" },
        address,
      );
      return address;
    });
    return {
      vm: {
        ...spec,
        ...identity,
        ip,
        systemDiskGiB: SYSTEM_DISK_GIB,
        dataDiskGiB: spec.diskGiB,
        pendingBoot: "first_boot",
        egress: { mode: "all", hosts: [] as string[] },
      },
      server: {
        host: ip,
        port: 22,
        username: "toolplane",
        root: "/home/toolplane",
        authType: "key",
        hostKeys: [{ type: "ssh-ed25519", key: host.publicKey.split(" ")[1] }],
        encryptedSecret: encryptSecretText(user.privateKey),
      },
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function startVm(id: string) {
  const { domain } = vmIdentity(id);
  if ((await virsh("domstate", domain)) === "running") return "running";
  const saved = await hasManagedSave(domain);
  try {
    await virsh("start", domain);
  } catch (error) {
    // SIGKILL on virsh does not abort libvirtd's in-progress resume; avoid split-brain.
    if (
      error instanceof VmError &&
      error.detail === "timed_out" &&
      (await virsh("domstate", domain).catch(() => "")) === "running"
    ) {
      return saved ? "resume" : "running";
    }
    throw error;
  }
  return saved ? "resume" : "cold";
}
export async function saveVm(id: string) {
  const { domain } = vmIdentity(id);
  if ((await virsh("domstate", domain)) !== "shut off")
    await virsh("managedsave", domain);
}
export async function restartVm(id: string) {
  const { domain } = vmIdentity(id);
  // Wait for ACPI shutdown to finish before starting: a reboot acknowledgement
  // alone lets the bridge connect to the old boot before SSH goes away.
  await startVm(id);
  await virsh("shutdown", domain);
  const deadline = Date.now() + 90_000;
  while ((await virsh("domstate", domain)) !== "shut off") {
    if (Date.now() >= deadline) throw new VmError("VM_BOOT_TIMEOUT");
    await delay(500);
  }
  await startVm(id);
}
export function deleteVmResources(id: string) {
  const { domain, mac } = vmIdentity(id);
  return mutate(async () => {
    await checkVmHost();
    if ((await listVmDomains()).includes(domain)) {
      if ((await virsh("domstate", domain)) !== "shut off")
        await virsh("destroy", domain);
      await virsh("undefine", domain, "--managed-save", "--nvram");
    }
    if ((await filterNames()).has(domain))
      await virsh("nwfilter-undefine", domain);
    if ((await names("pool-list", "--all")).includes(POOL)) {
      if (!(await names("pool-list")).includes(POOL))
        await virsh("pool-start", POOL);
      const existing = await volumes();
      for (const name of [`${id}.qcow2`, `${id}-data.qcow2`, `${id}-seed.iso`])
        if (existing.includes(name))
          await virsh("vol-delete", name, "--pool", POOL);
    }
    if ((await names("net-list", "--all")).includes(NETWORK)) {
      const active = (await names("net-list")).includes(NETWORK);
      for (const mode of active ? ["--live", "--config"] : ["--config"]) {
        const xml = await virsh(
          "net-dumpxml",
          NETWORK,
          ...(mode === "--config" ? ["--inactive"] : []),
        );
        const entry = hostEntries(xml).find(
          (host) => host.mac === mac && host.name === domain,
        );
        if (entry)
          await virsh(
            "net-update",
            NETWORK,
            "delete",
            "ip-dhcp-host",
            hostXml(id, entry.ip),
            mode,
          );
      }
    }
  });
}
