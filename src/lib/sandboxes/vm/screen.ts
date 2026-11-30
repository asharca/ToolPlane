import "server-only";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import { effectiveStatus } from "@/lib/process/supervisor";
import { assertRuntimeOwner } from "@/lib/runtime/ownership-state";
import {
  resolveWorkspaceScope,
  workspaceManagerAccessWhere,
  workspaceScopeWhere,
} from "@/lib/workspace/scope";
import {
  sshArguments,
  sshEnvironment,
} from "../../../../scripts/ssh-sandbox-adapter.mjs";
import {
  prepareSshRuntime,
  removeSshRuntimeDirectory,
  sshRuntimeDirectory,
} from "../ssh-servers";
import type { GuestTarget } from "./guest-exec";

export type VmScreenViewer = GuestTarget & { userId: string };

export async function findScreenSandbox(
  slug: string,
  id: string,
  userId: string,
) {
  const scope = await resolveWorkspaceScope({ slug }, userId);
  if (!scope) return null;
  return db.sandbox.findFirst({
    where: {
      id,
      workspace: workspaceScopeWhere(scope),
      OR: [
        { kind: { in: ["connector", "docker"] } },
        // Desktop access shares VM management's owner/admin + resources boundary.
        {
          kind: "vm",
          workspace: workspaceManagerAccessWhere(userId, "resources"),
        },
      ],
    },
    select: {
      id: true,
      workspaceId: true,
      deploymentId: true,
      kind: true,
      config: true,
      deployment: { select: { status: true } },
    },
  });
}

export async function vmViewerStillAuthorized(viewer: VmScreenViewer) {
  const sandbox = await db.sandbox.findFirst({
    where: {
      id: viewer.id,
      kind: "vm",
      workspaceId: viewer.workspaceId,
      deploymentId: viewer.deploymentId,
      workspace: workspaceManagerAccessWhere(viewer.userId, "resources"),
    },
    select: { deployment: { select: { status: true } } },
  });
  return (
    !!sandbox && vmScreenRunning(viewer.deploymentId, sandbox.deployment.status)
  );
}

export function vmScreenRunning(deploymentId: string, status: string) {
  return (
    status === "running" && effectiveStatus(deploymentId, status) === "running"
  );
}

export async function openVmScreenStream(
  target: GuestTarget,
  signal: AbortSignal,
) {
  assertRuntimeOwner();
  const credentialOwnerId = randomUUID();
  const directory = sshRuntimeDirectory(credentialOwnerId);
  try {
    const { config } = await prepareSshRuntime({
      sandboxId: target.id,
      workspaceId: target.workspaceId,
      deploymentId: target.deploymentId,
      credentialOwnerId,
    });
    signal.throwIfAborted();
    assertRuntimeOwner();
    // Keep the adapter's complete pinned option set and destination. -W takes
    // the place of a remote command and implies ClearAllForwardings itself.
    const args = sshArguments(config, "");
    args.pop();
    const child = spawn("/usr/bin/ssh", ["-W", "127.0.0.1:5901", ...args], {
      env: { ...sshEnvironment(config), NODE_ENV: process.env.NODE_ENV },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const cleaned = Promise.withResolvers<void>();
    child.once("close", () =>
      cleaned.resolve(removeSshRuntimeDirectory(directory)),
    );
    return { child, cleaned: cleaned.promise };
  } catch (error) {
    await removeSshRuntimeDirectory(directory);
    throw error;
  }
}
