// @vitest-environment node
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  cloudInit,
  DESKTOP_IMAGE,
  domainXml,
  filterXml,
  IMAGE,
  isAutoRecoverableVmError,
  isVmAddress,
  networkXml,
  nicFilterXml,
  POOL_PATH,
  storedVmResources,
  VmInput,
  vmIdentity,
  vmNicFilterXml,
  vmSpec,
  vmSubnet,
} from "@/lib/sandboxes/vm/config";
import {
  deleteVmResources,
  ensureVmInfrastructure,
  hasLocalVmImage,
  redefineVmForRetry,
  replaceSystemOverlay,
  restartVm,
  saveVm,
  startVm,
  verifyVmReservation,
} from "@/lib/sandboxes/vm/libvirt";

// Mock only the OS process boundary. No virsh connection or guest is needed.
const execute = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: Object.assign(vi.fn(), {
    [Symbol.for("nodejs.util.promisify.custom")]: execute,
  }),
}));
const id = "4e39db91-dd78-4df1-b981-cbc6be4989ae";
const { domain, mac } = vmIdentity(id);
const spec = vmSpec(VmInput.parse({ name: "Computer" }));
const volumes = {
  disk: `${POOL_PATH}/${id}.qcow2`,
  data: `${POOL_PATH}/${id}-data.qcow2`,
  seed: `${POOL_PATH}/${id}-seed.iso`,
};
afterEach(() => {
  vi.unstubAllEnvs();
  execute.mockReset();
});

it("accepts integer resource ranges and excludes user keys/host targets", () => {
  expect(spec).toEqual({
    cpus: 4,
    memoryMiB: 8192,
    diskGiB: 50,
    image: "ubuntu-24.04-20261017",
  });
  for (const [key, min, max] of [
    ["cpus", 1, 16],
    ["memoryGiB", 1, 64],
    ["diskGiB", 10, 500],
  ] as const) {
    for (const value of [min, max])
      expect(VmInput.safeParse({ name: "VM", [key]: value }).success).toBe(
        true,
      );
    for (const value of [min - 1, max + 1, min + 0.5, String(min)])
      expect(VmInput.safeParse({ name: "VM", [key]: value }).success).toBe(
        false,
      );
  }
  for (const input of [
    { name: " " },
    { name: "VM", host: "127.0.0.1" },
    { name: "VM", privateKey: "secret" },
  ])
    expect(VmInput.safeParse(input).success).toBe(false);
});

it("keeps untrusted names out of XML and encodes multiline cloud-init key values", () => {
  vi.stubEnv("TOOLPLANE_VM_SUBNET", "10.200.4.0/24");
  const name = "host'><devices/>";
  expect(() => domainXml(name, spec, "10.200.4.2", volumes)).toThrow();
  const xml = domainXml(
    id,
    vmSpec(VmInput.parse({ name })),
    "10.200.4.2",
    volumes,
  );
  expect(xml).not.toContain(name);
  expect(xml).toContain(`<source file='${volumes.disk}'/>`);
  expect(xml).toContain(`<source file='${volumes.data}'/>`);
  expect(xml).toContain(`<source file='${volumes.seed}'/>`);
  expect(xml).not.toContain("type='volume'");
  for (const disk of [
    `${POOL_PATH}/../${id}.qcow2`,
    `${POOL_PATH}/other.qcow2`,
    "/tmp/unrelated",
  ]) {
    expect(() =>
      domainXml(id, spec, "10.200.4.2", { ...volumes, disk }),
    ).toThrow();
  }
  expect(xml).toContain("<parameter name='IP' value='10.200.4.2'/>");
  expect(xml).toContain("name='GATEWAY' value='10.200.4.1'");
  expect(networkXml()).toContain("<port isolated='yes'/>");
  expect(xml).toContain(`filterref filter='${domain}'`);
  expect(nicFilterXml()).toContain("filterref filter='toolplane-vm-egress'");
  for (const cidr of [
    "10.0.0.0",
    "172.16.0.0",
    "192.168.0.0",
    "169.254.0.0",
    "100.64.0.0",
    "127.0.0.0",
  ])
    expect(filterXml()).toContain(`dstipaddr='${cidr}'`);
  const secret = "private\n'\nruncmd: [anything]\n";
  const seed = JSON.parse(
    cloudInit(id, "user-public", secret, "host-public")
      .split("\n")
      .slice(1)
      .join("\n"),
  );
  expect(seed.ssh_keys.ed25519_private).toBe(secret);
  expect(seed.runcmd).toBeUndefined();
  expect(seed.ssh_pwauth).toBe(false);
  expect(seed.users[0].ssh_authorized_keys).toEqual(["user-public"]);
  expect(xml).not.toContain(secret);
});

it("requires the managed subnet and the exact sandbox DHCP reservation", async () => {
  vi.stubEnv("TOOLPLANE_VM_SUBNET", "192.168.10.0/24");
  expect(() => vmSubnet("192.168.10.1/24")).toThrow();
  expect(isVmAddress("172.16.2.15", vmSubnet("172.16.2.0/28"))).toBe(false);
  expect(isVmAddress("172.16.2.14", vmSubnet("172.16.2.0/28"))).toBe(true);
  for (const ip of [
    "192.168.1.2",
    "::1",
    "192.168.10.1",
    "192.168.10.255",
    "192.168.10.2:22",
  ])
    expect(isVmAddress(ip)).toBe(false);
  execute.mockResolvedValue({
    stdout: `<host name='${domain}' ip='192.168.10.2' mac='${mac}'/>`,
  });
  await expect(verifyVmReservation(id, "192.168.10.2")).resolves.toBe(
    "192.168.10.2",
  );
  await expect(verifyVmReservation(id, "192.168.10.3")).rejects.toThrow();
  await expect(
    verifyVmReservation("3e39db91-dd78-4df1-b981-cbc6be4989ae", "192.168.10.2"),
  ).rejects.toThrow();
});

it("reuses the existing pool, network and filters, preserving the UUID of a changed filter", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tp-vm-test-"));
  const egressId = "2ad984fa-7d60-4c85-9d22-2b04ab344d17";
  const nicId = "75f65a86-6f00-4d24-9eba-a13df9e038fc";
  let nic = `<filter name='toolplane-vm-nic'><uuid>${nicId}</uuid></filter>`;
  const definitions: string[] = [];
  execute.mockImplementation(async (_, [, , command, arg]) => {
    switch (command) {
      case "pool-list":
      case "net-list":
        return { stdout: "toolplane-vm" };
      case "pool-dumpxml":
        return {
          stdout: `<pool type='dir'><target><path>${POOL_PATH}</path></target></pool>`,
        };
      case "net-dumpxml":
        return { stdout: networkXml() };
      case "pool-autostart":
      case "net-autostart":
        return { stdout: "" };
      case "nwfilter-list":
        return {
          stdout: `UUID Name\n--------\n${egressId} toolplane-vm-egress\n${nicId} toolplane-vm-nic`,
        };
      case "nwfilter-dumpxml":
        return {
          stdout:
            arg === "toolplane-vm-nic"
              ? nic
              : filterXml().replace(">", `><uuid>${egressId}</uuid>`),
        };
      case "nwfilter-define":
        nic = await readFile(arg, "utf8");
        definitions.push(nic);
        return { stdout: "" };
      default:
        throw new Error("unexpected shared resource mutation");
    }
  });
  try {
    await ensureVmInfrastructure(dir);
    await ensureVmInfrastructure(dir);
    expect(definitions).toEqual([
      nicFilterXml().replace(">", `><uuid>${nicId}</uuid>`),
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("redefines the existing domain UUID with its resolved pool paths on retry", async () => {
  vi.stubEnv("TOOLPLANE_VM_SUBNET", "10.213.0.0/24");
  const uuid = "434a371d-857e-4d1c-aa78-2ad0c34ab294";
  const ip = "10.213.0.2";
  let definition = "";
  execute.mockImplementation(async (_, [, , command, ...args]) => {
    if (command === "version") return { stdout: "10.0" };
    if (command === "net-dumpxml")
      return { stdout: `<host name='${domain}' mac='${mac}' ip='${ip}'/>` };
    if (command === "domuuid") return { stdout: uuid };
    if (command === "vol-path") return { stdout: `${POOL_PATH}/${args[2]}` };
    if (command !== "define") throw new Error("unexpected libvirt mutation");
    definition = await readFile(args[0], "utf8");
    return { stdout: "" };
  });
  await redefineVmForRetry(id, { vm: { ...spec, ip } });
  expect(definition).toContain(`<uuid>${uuid}</uuid>`);
  expect(definition).toContain(`<source file='${volumes.disk}'/>`);
  expect(definition).toContain(`<source file='${volumes.seed}'/>`);
});

it("classifies a denied disk open without forwarding the daemon error", async () => {
  execute
    .mockResolvedValueOnce({ stdout: "shut off" })
    .mockResolvedValueOnce({ stdout: "Managed save: no" })
    .mockRejectedValueOnce({
      stderr: "Could not open sensitive-path: Permission denied",
    });
  const failure = await startVm(id).catch((error) => error);
  expect(failure).toMatchObject({
    code: "VM_PROVISION_FAILED",
    operation: "virsh.start",
    detail: "permission_denied",
  });
  expect(JSON.stringify(failure)).not.toContain("sensitive-path");
});

it("restores a saved guest, suspends to disk, and waits for a fresh boot on restart", async () => {
  let state = "shut off";
  const actions: string[] = [];
  execute.mockImplementation(async (bin, [, , command, target]) => {
    expect(bin).toBe("virsh");
    expect(target).toBe(domain);
    if (command === "domstate") return { stdout: state };
    if (command === "dominfo")
      return {
        stdout: `Managed save: ${actions.at(-1) === "managedsave" ? "yes" : "no"}`,
      };
    actions.push(command);
    state = command === "start" ? "running" : "shut off";
    return { stdout: "" };
  });
  expect(await startVm(id)).toBe("cold");
  expect(await startVm(id)).toBe("running");
  await saveVm(id);
  await saveVm(id);
  expect(await startVm(id)).toBe("resume");
  await restartVm(id);
  expect(actions).toEqual([
    "start",
    "managedsave",
    "start",
    "shutdown",
    "start",
  ]);
});

it("retains deletion intent on host errors and does not remove other domains", async () => {
  execute.mockImplementation(async (_, [, , command]) => {
    if (command === "list") return { stdout: `${domain}\nunrelated` };
    if (command === "domstate") return { stdout: "running" };
    if (command === "undefine") throw new Error("sensitive host diagnostic");
    return { stdout: "" };
  });
  await expect(deleteVmResources(id)).rejects.toThrow("VM_PROVISION_FAILED");
  const calls = execute.mock.calls.map(([, args]) => args.slice(2));
  expect(calls).toContainEqual(["destroy", domain]);
  expect(calls).not.toContainEqual(["destroy", "unrelated"]);
  expect(calls.some(([command]) => command === "vol-delete")).toBe(false);
});

it("supports both slim and pre-baked desktop images in specs and local pool checks", async () => {
  expect(vmSpec(VmInput.parse({ name: "Desktop" }), DESKTOP_IMAGE)).toEqual({
    cpus: 4,
    memoryMiB: 8192,
    diskGiB: 50,
    image: DESKTOP_IMAGE,
  });
  expect(storedVmResources.safeParse(spec).success).toBe(true);
  expect(
    storedVmResources.safeParse({ ...spec, image: DESKTOP_IMAGE }).success,
  ).toBe(true);
  expect(
    storedVmResources.safeParse({ ...spec, image: "ubuntu-unknown" }).success,
  ).toBe(false);

  execute.mockImplementation(async (_, [, , command]) => {
    if (command === "pool-list") return { stdout: "other-pool" };
    throw new Error("unexpected vol-list when pool inactive");
  });
  await expect(hasLocalVmImage(DESKTOP_IMAGE)).resolves.toBe(false);

  execute.mockImplementation(async (_, [, , command]) => {
    if (command === "pool-list") return { stdout: "toolplane-vm" };
    if (command === "vol-list")
      return {
        stdout: `Name Path\n---\nbase-${DESKTOP_IMAGE}.qcow2 /p\n`,
      };
    return { stdout: "" };
  });
  await expect(hasLocalVmImage(DESKTOP_IMAGE)).resolves.toBe(false);

  execute.mockImplementation(async (_, [, , command]) => {
    if (command === "pool-list") return { stdout: "toolplane-vm" };
    if (command === "vol-list")
      return {
        stdout: `Name Path\n---\nbase-${DESKTOP_IMAGE}.qcow2 /p\nbase-${DESKTOP_IMAGE}.qcow2.verified /p\n`,
      };
    return { stdout: "" };
  });
  await expect(hasLocalVmImage(DESKTOP_IMAGE)).resolves.toBe(true);
});

it("rebuilds system overlays against the VM's recorded image and rejects missing local desktop images", async () => {
  vi.stubEnv("TOOLPLANE_VM_SUBNET", "10.213.0.0/24");
  const egressId = "2ad984fa-7d60-4c85-9d22-2b04ab344d17";
  const nicId = "75f65a86-6f00-4d24-9eba-a13df9e038fc";
  const domFilterId = "d0a7f6c9-8d3a-4b65-a7e3-2860db22e8c1";
  const ip = "10.213.0.2";
  const desktopVmConfig = {
    vm: {
      ...vmSpec(VmInput.parse({ name: "Desktop" }), DESKTOP_IMAGE),
      ip,
      systemDiskGiB: 20,
      dataDiskGiB: 50,
    },
  };

  let verifiedPresent = false;
  execute.mockImplementation(async (_, [, , command, arg, ...rest]) => {
    switch (command) {
      case "pool-list":
      case "net-list":
        return { stdout: "toolplane-vm" };
      case "pool-dumpxml":
        return {
          stdout: `<pool type='dir'><target><path>${POOL_PATH}</path></target></pool>`,
        };
      case "net-dumpxml":
        return {
          stdout: `${networkXml()}<host name='${domain}' mac='${mac}' ip='${ip}'/>`,
        };
      case "pool-autostart":
      case "net-autostart":
      case "vol-delete":
      case "define":
        return { stdout: "" };
      case "nwfilter-list":
        return {
          stdout: `UUID Name\n--------\n${egressId} toolplane-vm-egress\n${nicId} toolplane-vm-nic\n${domFilterId} ${domain}`,
        };
      case "nwfilter-dumpxml":
        if (arg === domain)
          return {
            stdout: vmNicFilterXml(id, "all").replace(
              ">",
              `><uuid>${domFilterId}</uuid>`,
            ),
          };
        return {
          stdout: (arg === "toolplane-vm-nic"
            ? nicFilterXml()
            : filterXml()
          ).replace(
            ">",
            `><uuid>${arg === "toolplane-vm-nic" ? nicId : egressId}</uuid>`,
          ),
        };
      case "vol-list":
        return {
          stdout: verifiedPresent
            ? `Name Path\n---\nbase-${DESKTOP_IMAGE}.qcow2 /p\nbase-${DESKTOP_IMAGE}.qcow2.verified /p\n${id}.qcow2 /p\n`
            : `Name Path\n---\nbase-${IMAGE}.qcow2 /p\nbase-${IMAGE}.qcow2.verified /p\n${id}.qcow2 /p\n`,
        };
      case "domuuid":
        return { stdout: "434a371d-857e-4d1c-aa78-2ad0c34ab294" };
      case "vol-path": {
        const vol = rest.at(-1) ?? arg;
        return { stdout: `${POOL_PATH}/${vol}` };
      }
      case "domstate":
        return { stdout: "shut off" };
      case "dominfo":
        return { stdout: "Managed save: no" };
      case "vol-create-as":
        return { stdout: "" };
      default:
        throw new Error(`unexpected virsh command: ${command}`);
    }
  });

  await expect(replaceSystemOverlay(id, desktopVmConfig)).rejects.toMatchObject(
    {
      code: "VM_IMAGE_UNAVAILABLE",
      operation: "prepare_image",
      detail: "unavailable",
    },
  );
  expect(
    execute.mock.calls.some(
      ([, args]) => args.includes("vol-delete") && args.includes(`${id}.qcow2`),
    ),
  ).toBe(false);

  execute.mockClear();
  verifiedPresent = true;
  await replaceSystemOverlay(id, desktopVmConfig);
  const createCall = execute.mock.calls.find(
    ([, args]) =>
      args.includes("vol-create-as") && args.includes(`${id}.qcow2`),
  );
  expect(createCall?.[1]).toContain(`base-${DESKTOP_IMAGE}.qcow2`);
});

it("gives virsh start a 300s timeout and treats a late running domain after timeout as resumed", async () => {
  execute
    .mockResolvedValueOnce({ stdout: "shut off" })
    .mockResolvedValueOnce({ stdout: "Managed save: yes" })
    .mockRejectedValueOnce({ killed: true })
    .mockResolvedValueOnce({ stdout: "running" });

  await expect(startVm(id)).resolves.toBe("resume");
  const startCall = execute.mock.calls.find(
    ([, args]) => args[2] === "start" && args[3] === domain,
  );
  expect(startCall?.[2]).toMatchObject({ timeout: 300_000 });
});

it("classifies only provisioned, non-rebuilding VMs with recoverable failure codes", () => {
  const baseVm = { ...spec, ip: "10.213.0.2" };
  expect(isAutoRecoverableVmError({ vm: baseVm })).toBe(true);
  expect(
    isAutoRecoverableVmError({
      vm: { ...baseVm, failureCode: "VM_PROVISION_FAILED" },
    }),
  ).toBe(true);
  expect(
    isAutoRecoverableVmError({
      vm: { ...baseVm, failureCode: "VM_BOOT_TIMEOUT" },
    }),
  ).toBe(true);
  expect(
    isAutoRecoverableVmError({
      vm: { ...baseVm, failureCode: "VM_HOST_UNAVAILABLE" },
    }),
  ).toBe(false);
  expect(
    isAutoRecoverableVmError({
      vm: { ...baseVm, failureCode: "VM_IMAGE_UNAVAILABLE" },
    }),
  ).toBe(false);
  expect(
    isAutoRecoverableVmError({
      vm: { ...baseVm, pendingBoot: "rebuild", failureCode: "VM_BOOT_TIMEOUT" },
    }),
  ).toBe(false);
  expect(isAutoRecoverableVmError({ vm: { ...spec } })).toBe(false);
});
