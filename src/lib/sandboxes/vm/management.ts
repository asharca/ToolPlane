import "server-only";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { getTranslations } from "next-intl/server";
import { db } from "@/lib/db";
import { withLogContext } from "@/lib/observability/context";
import { logSystemEvent } from "@/lib/observability/system";
import { assertRuntimeOwner } from "@/lib/runtime/ownership-state";
import { beginWorkspaceOperation } from "@/lib/workspace/operation-gate";
import {
  resolveWorkspaceScope,
  workspaceManagerAccessWhere,
  workspaceScopeWhere,
  type WorkspaceScope,
} from "@/lib/workspace/scope";
import { admitSandboxHostOperation } from "../host-operation-limit";
import { privateJson, readSandboxJson, RequestBodyError } from "../http-body";
import { enqueueSandboxOperation } from "../lifecycle";
import { sandboxManagementUser } from "../mcp-management";
import { DESKTOP_IMAGE, IMAGE, VmError, VmInput, vmSpec } from "./config";
import { checkVmHost, hasLocalVmImage } from "./libvirt";
import { runVmLifecycle } from "./lifecycle";
import { setupTemplates, setupTemplateSelection } from "./setup-templates";

const creationInput = VmInput.extend({ templates: setupTemplateSelection });

const failure = (code: string, status: number) =>
  privateJson({ error: code, code }, status);

export class VmCreationError extends Error {
  constructor(
    readonly code: "SSH_UNAVAILABLE" | "SSH_RATE_LIMITED" | "VM_INVALID_INPUT",
    readonly status: number,
  ) {
    super(code);
  }
}

export async function createVmSandbox({
  scope,
  readInput,
  onCreated,
}: {
  scope: WorkspaceScope<"resources">;
  readInput: () => unknown;
  onCreated?: (
    tx: Prisma.TransactionClient,
    sandboxId: string,
  ) => Promise<void>;
}) {
  if (scope.role === "member")
    throw new VmCreationError("SSH_UNAVAILABLE", 404);
  const userId = scope.actorUserId;
  if (!admitSandboxHostOperation(userId))
    throw new VmCreationError("SSH_RATE_LIMITED", 429);
  const release = beginWorkspaceOperation(scope.id);
  if (!release) throw new VmCreationError("SSH_UNAVAILABLE", 409);
  try {
    const parsed = creationInput.safeParse(await readInput());
    if (!parsed.success) throw new VmCreationError("VM_INVALID_INPUT", 400);
    assertRuntimeOwner();
    await checkVmHost();
    const id = randomUUID();
    const { templates = [], ...resources } = parsed.data;
    const { name } = resources;
    const image =
      templates.includes("desktop") &&
      (await hasLocalVmImage(DESKTOP_IMAGE).catch(() => false))
        ? DESKTOP_IMAGE
        : IMAGE;
    const templateName = await getTranslations(
      "console.sandboxes.setupTemplate",
    );
    const sandbox = await db.$transaction(async (tx) => {
      const current = await tx.workspace.findFirst({
        where: {
          AND: [
            workspaceScopeWhere(scope),
            workspaceManagerAccessWhere(userId, "resources"),
          ],
        },
        select: { id: true },
      });
      if (!current) throw new VmCreationError("SSH_UNAVAILABLE", 404);
      const created = await tx.sandbox.create({
        data: {
          id,
          name,
          slug: `vm-${id}`,
          kind: "vm",
          network: "isolated",
          config: { vm: vmSpec(resources, image) },
          setupEntries: {
            create: setupTemplates
              .filter((template) => templates.includes(template.id))
              .map(({ id, setup, check }, position) => ({
                position,
                name: templateName(id),
                setup,
                check,
              })),
          },
          workspace: { connect: { id: current.id } },
          deployment: {
            create: {
              workspaceId: current.id,
              name: `Sandbox: ${name}`,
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
      await onCreated?.(tx, id);
      return created;
    });
    // Register the provisioner's gate before releasing the creator's gate.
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
    return id;
  } finally {
    release();
  }
}

export function handleVmSandboxes(req: Request, slug: string) {
  return withLogContext({ suppressPayload: true }, async () => {
    const user = await sandboxManagementUser(req);
    if (!user) return failure("SSH_UNAVAILABLE", 404);
    const scope = await resolveWorkspaceScope({ slug }, user.id, "resources");
    if (!scope) return failure("SSH_UNAVAILABLE", 404);
    try {
      const sandboxId = await createVmSandbox({
        scope,
        readInput: () => readSandboxJson(req, 4096),
      });
      return privateJson({ sandboxId }, 202);
    } catch (error) {
      if (error instanceof VmCreationError)
        return failure(error.code, error.status);
      if (error instanceof RequestBodyError)
        return failure("VM_INVALID_INPUT", 400);
      return failure(
        error instanceof VmError ? error.code : "VM_HOST_UNAVAILABLE",
        503,
      );
    }
  });
}
