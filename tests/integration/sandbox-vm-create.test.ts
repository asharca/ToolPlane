// @vitest-environment node
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { createApiToken } from "@/lib/auth/tokens";
import { handleVmSandboxes } from "@/lib/sandboxes/vm/management";

it("requires workspace manager authority and bounds the request before allocating any VM resources", async () => {
  const slug = `vm-access-${randomUUID()}`;
  const users: string[] = [];
  // An invalid local URI fails before execFile even on a KVM-capable test host.
  vi.stubEnv("TOOLPLANE_LIBVIRT_URI", "invalid");
  try {
    for (const role of ["owner", "admin", "member"]) {
      const row = await db.user.create({
        data: {
          email: `${role}-${slug}@test.invalid`,
          passwordHash: "fixture",
        },
      });
      users.push(row.id);
    }
    const [ownerId, adminId, memberId] = users;
    const workspace = await db.workspace.create({
      data: {
        slug,
        name: slug,
        ownerId,
        members: {
          create: [
            { userId: adminId, role: "admin" },
            {
              userId: memberId,
              role: "member",
              grantedPermissions: ["resources"],
            },
          ],
        },
      },
    });
    const tokens = await Promise.all(
      users.map((id) => createApiToken(id, "VM access test")),
    );
    const create = (index: number, body: unknown, origin?: string) =>
      handleVmSandboxes(
        new Request(`http://localhost/api/v1/workspaces/${slug}/sandboxes/vm`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${tokens[index].token}`,
            "content-type": "application/json",
            ...(origin ? { origin } : {}),
          },
          body: JSON.stringify(body),
        }),
        slug,
      );
    const forbidden = await create(2, { name: "VM" });
    expect(forbidden.status).toBe(404);
    expect(
      (await create(0, { name: "VM" }, "https://foreign.invalid")).status,
    ).toBe(404);
    const invalid = await create(0, { name: "VM", cpus: 17 });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({
      error: "VM_INVALID_INPUT",
      code: "VM_INVALID_INPUT",
    });
    for (const i of [0, 1]) {
      const unavailable = await create(i, { name: "VM" });
      expect(unavailable.status).toBe(503);
      expect(await unavailable.json()).toEqual({
        error: "VM_HOST_UNAVAILABLE",
        code: "VM_HOST_UNAVAILABLE",
      });
    }
    expect(
      await db.sandbox.count({ where: { workspaceId: workspace.id } }),
    ).toBe(0);
  } finally {
    vi.unstubAllEnvs();
    await db.workspace.deleteMany({ where: { slug } });
    await db.user.deleteMany({ where: { id: { in: users } } });
  }
});
