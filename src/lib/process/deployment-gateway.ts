import "server-only";
import { workspaceAccessWhere } from "@/lib/workspace/scope";
import { NextResponse } from "next/server";
import { resolveRequestUser } from "@/lib/auth/request-user";
import { db } from "@/lib/db";
import { livePort } from "@/lib/process/supervisor";
import { beginAgentConversationSandboxAccess } from "@/lib/sandboxes/activity";
import { withSandboxResponseLifetime } from "@/lib/sandboxes/response-access";

export async function resolveLiveDeployment(
  req: Request,
  deploymentId: string,
) {
  const user = await resolveRequestUser(req);
  if (!user) {
    return {
      response: NextResponse.json({ error: "unauthorized" }, { status: 401 }),
    };
  }

  const dep = await db.deployment.findFirst({
    where: {
      id: deploymentId,
      workspace: workspaceAccessWhere(user.id),
    },
    select: {
      id: true,
      workspaceId: true,
      sandbox: { select: { id: true, kind: true } },
    },
  });
  if (!dep) {
    return {
      response: NextResponse.json({ error: "not found" }, { status: 404 }),
    };
  }

  const port = livePort(deploymentId);
  if (!port) {
    return {
      response: NextResponse.json(
        { error: "deployment not running" },
        { status: 503 },
      ),
    };
  }

  return { dep, port, userId: user.id };
}

export async function withDeploymentSandboxAccess(
  sandboxId: string | undefined,
  signal: AbortSignal,
  operation: () => Promise<Response>,
): Promise<Response> {
  if (!sandboxId) return operation();
  let release: () => void;
  try {
    release = beginAgentConversationSandboxAccess(sandboxId);
  } catch {
    return NextResponse.json(
      { error: "Sandbox lifecycle operation is in progress." },
      { status: 503 },
    );
  }
  return withSandboxResponseLifetime(signal, release, operation);
}
