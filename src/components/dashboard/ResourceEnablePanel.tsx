import { getCurrentUser } from "@/lib/auth/current-user";
import { resolveWorkspaceScope } from "@/lib/workspace/scope";
import { db } from "@/lib/db";
import { ResourceEnableForm } from "./ResourceEnableForm";

export async function ResourceEnablePanel({
  workspace,
  workspaceId,
  resourceId,
}: {
  workspace: string;
  workspaceId: string;
  resourceId: string;
}) {
  const user = await getCurrentUser();
  const authorized = user
    ? await resolveWorkspaceScope({ slug: workspace }, user.id)
    : null;
  if (!user || !authorized || authorized.id !== workspaceId) return null;
  const canManageAgents =
    authorized.permissions.includes("agents") || user.role === "admin";
  if (!canManageAgents) return null;
  const agents = await db.agent.findMany({
    where: {
      workspaceId,
      runtimeKind: "pi-sdk",
      retiredAt: null,
      publicRuntimeAllocation: null,
    },
    orderBy: { name: "asc" },
    select: {
      id: true,
      name: true,
      currentRevisionVersion: true,
    },
  });
  return (
    <ResourceEnableForm
      workspace={workspace}
      resourceId={resourceId}
      agents={agents.map((agent) => ({
        id: agent.id,
        name: agent.name,
        published: agent.currentRevisionVersion > 0,
      }))}
    />
  );
}
