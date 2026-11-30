import "server-only";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import {
  resolveWorkspaceScope,
  workspaceManagerAccessWhere,
  workspaceScopeWhere,
} from "@/lib/workspace/scope";
import { sandboxManagementUser } from "../mcp-management";

/** Include this predicate in the final resource query as well as admission. */
export async function managedVmWhere(
  req: Request,
  slug: string,
  sandboxId: string,
): Promise<Prisma.SandboxWhereUniqueInput | null> {
  const user = await sandboxManagementUser(req);
  if (!user || !z.uuidv4().safeParse(sandboxId).success) return null;
  const scope = await resolveWorkspaceScope({ slug }, user.id, "resources");
  if (!scope || scope.role === "member") return null;
  return {
    id: sandboxId,
    kind: "vm",
    workspaceId: scope.id,
    workspace: {
      AND: [
        workspaceScopeWhere(scope),
        workspaceManagerAccessWhere(user.id, "resources"),
      ],
    },
  };
}
