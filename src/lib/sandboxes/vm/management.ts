import "server-only";
import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import { withLogContext } from "@/lib/observability/context";
import { logSystemEvent } from "@/lib/observability/system";
import { assertRuntimeOwner } from "@/lib/runtime/ownership-state";
import { beginWorkspaceOperation } from "@/lib/workspace/operation-gate";
import {
  resolveWorkspaceScope,
  workspaceScopeWhere,
} from "@/lib/workspace/scope";
import { admitSandboxHostOperation } from "../host-operation-limit";
import { privateJson, readSandboxJson, RequestBodyError } from "../http-body";
import { enqueueSandboxOperation } from "../lifecycle";
import { sandboxManagementUser } from "../mcp-management";
import { VmError, VmInput, vmSpec } from "./config";
import { checkVmHost } from "./libvirt";
import { runVmLifecycle } from "./lifecycle";

const failure = (code: string, status: number) =>
  privateJson({ error: code, code }, status);

export function handleVmSandboxes(req: Request, slug: string) {
  return withLogContext({ suppressPayload: true }, async () => {
    const user = await sandboxManagementUser(req);
    if (!user) return failure("SSH_UNAVAILABLE", 404);
    const scope = await resolveWorkspaceScope({ slug }, user.id, "resources");
    if (!scope || scope.role === "member")
      return failure("SSH_UNAVAILABLE", 404);
    if (!admitSandboxHostOperation(user.id))
      return failure("SSH_RATE_LIMITED", 429);
    const release = beginWorkspaceOperation(scope.id);
    if (!release) return failure("SSH_UNAVAILABLE", 409);
    try {
      const parsed = VmInput.safeParse(await readSandboxJson(req, 4096));
      if (!parsed.success) return failure("VM_INVALID_INPUT", 400);
      assertRuntimeOwner();
      await checkVmHost();
      const id = randomUUID();
      const spec = vmSpec(parsed.data);
      const sandbox = await db.$transaction(async (tx) => {
        const current = await tx.workspace.findFirst({
          where: {
            AND: [
              workspaceScopeWhere(scope),
              {
                OR: [
                  { ownerId: user.id },
                  {
                    members: {
                      some: {
                        userId: user.id,
                        role: { in: ["owner", "admin"] },
                      },
                    },
                  },
                ],
              },
            ],
          },
          select: { id: true },
        });
        if (!current) return null;
        return tx.sandbox.create({
          data: {
            id,
            name: parsed.data.name,
            slug: `vm-${id}`,
            kind: "vm",
            network: "isolated",
            config: { vm: spec },
            workspace: { connect: { id: current.id } },
            deployment: {
              create: {
                workspaceId: current.id,
                name: `Sandbox: ${parsed.data.name}`,
                source: "sandbox",
                sourceRef: `vm:${id}`,
                status: "provisioning",
                installCfg: {
                  sandboxId: id,
                  kind: "vm",
                  network: "isolated",
                  env: {},
                },
              },
            },
          },
          include: { deployment: true },
        });
      });
      if (!sandbox) return failure("SSH_UNAVAILABLE", 404);
      // The queue registers its own workspace gate before the HTTP gate is
      // released, and tracks the entire operation with the runtime owner.
      void enqueueSandboxOperation(scope.id, id, () =>
        runVmLifecycle(sandbox, "start"),
      ).catch((error) => {
        const failure = error instanceof VmError ? error : new VmError();
        logSystemEvent("runtime.vm.provision_failed", {
          domain: "runtime",
          workspaceId: scope.id,
          deploymentId: sandbox.deploymentId,
          level: "warn",
          outcome: "error",
          errorCode: failure.code,
          attributes: { operation: failure.operation, detail: failure.detail },
        });
      });
      return privateJson({ sandboxId: id }, 202);
    } catch (error) {
      if (error instanceof RequestBodyError)
        return failure("VM_INVALID_INPUT", 400);
      return failure(
        error instanceof VmError ? error.code : "VM_HOST_UNAVAILABLE",
        503,
      );
    } finally {
      release();
    }
  });
}
