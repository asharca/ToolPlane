import "server-only";
import { db } from "@/lib/db";
import { runtimeInstanceId } from "@/lib/runtime/instance";
import { listInstanceSandboxContainers } from "./runtime";

/** Containers this instance created whose sandbox record no longer exists. */
export async function listOrphanedSandboxContainers() {
  const containers = await listInstanceSandboxContainers(
    await runtimeInstanceId(),
  );
  if (!containers.length) return [];
  const known = new Set(
    (
      await db.sandbox.findMany({
        where: { id: { in: containers.map((item) => item.sandboxId) } },
        select: { id: true },
      })
    ).map((sandbox) => sandbox.id),
  );
  return containers.filter((item) => !known.has(item.sandboxId));
}
