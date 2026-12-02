import "server-only";

import {
  membershipPermissionWhere,
  workspaceAccessWhere,
} from "@/lib/workspace/scope";
import { db } from "@/lib/db";
import { stopAgentSandboxSessionMcp } from "@/lib/agents/conversation-sandbox";
import { deleteAgent, getAgentDeleteTargets } from "@/lib/agents/mutations";
import { cleanupAgentEndpointRuntimesForSource } from "@/lib/agents/public-api/maintenance";
import { isAgentEndpointRuntimeSandboxConfig } from "@/lib/agents/public-api/tool-policy";
import { killProcess } from "@/lib/process/supervisor";
import {
  removeDockerSandboxRuntimeStrict,
  removeDockerVolumeStrict,
} from "@/lib/sandboxes/runtime";

export async function deleteManagedAgent(input: {
  workspaceId: string;
  agentId: string;
  actorId: string;
}) {
  const [workspace, agent] = await Promise.all([
    db.workspace.findFirst({
      where: {
        id: input.workspaceId,
        ...workspaceAccessWhere(input.actorId),
      },
      select: {
        ownerId: true,
        members: {
          where: {
            userId: input.actorId,
            ...membershipPermissionWhere("agents"),
          },
          take: 1,
          select: { userId: true },
        },
      },
    }),
    db.agent.findFirst({
      where: { id: input.agentId, workspaceId: input.workspaceId },
      select: {
        publicRuntimeAllocation: { select: { id: true } },
        publicEndpoints: { take: 1, select: { id: true } },
        sandboxes: { select: { sandbox: { select: { config: true } } } },
      },
    }),
  ]);
  if (
    !workspace ||
    !agent ||
    agent.publicRuntimeAllocation ||
    agent.sandboxes.some(({ sandbox }) =>
      isAgentEndpointRuntimeSandboxConfig(sandbox.config),
    )
  )
    return false;
  if (
    agent.publicEndpoints.length > 0 &&
    workspace.ownerId !== input.actorId &&
    workspace.members.length === 0
  )
    return false;
  if (
    !(await cleanupAgentEndpointRuntimesForSource(
      input.workspaceId,
      input.agentId,
    ))
  )
    return false;

  const targets = await getAgentDeleteTargets(input.workspaceId, input.agentId);
  await deleteAgent(input.workspaceId, input.agentId, async () => {
    for (const sandbox of targets.sandboxes) {
      if (sandbox.kind !== "docker") continue;
      await stopAgentSandboxSessionMcp(sandbox.id, input.workspaceId);
      await killProcess(sandbox.deploymentId, {
        preventRestart: true,
        finalStatus: "deleting",
      });
      for (const volumeName of sandbox.snapshotVolumeNames)
        await removeDockerVolumeStrict(volumeName);
      await removeDockerSandboxRuntimeStrict(sandbox.id, sandbox.volumeName);
    }
  });
  return true;
}
