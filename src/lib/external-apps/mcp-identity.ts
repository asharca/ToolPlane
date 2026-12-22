import "server-only";
import type { LocalA2AGrant } from "@/lib/a2a/principal";
import {
  subscribeTaskOutput,
  taskOutput,
} from "@/lib/agents/execution/live-output";
import { db } from "@/lib/db";
import type { SessionMcpContext } from "@/lib/process/session-mcp-context";

/** Request headers of one end user, by MCP deployment ID. Never persisted or logged. */
export type EndUserCredentials = Readonly<
  Record<string, Readonly<Record<string, string>>>
>;

type McpDeployment = { id: string; source: string | null; installCfg: unknown };

/**
 * Whose account an external app's end user acts as on one MCP connection.
 * "refused" fails closed: the connection carries a workspace credential that
 * nobody approved for end users and that a user token cannot replace.
 */
export type McpIdentity = "shared" | "user" | "anonymous" | "refused";

export function mcpIdentity(
  deployment: McpDeployment,
  sharedMcpIds: readonly string[],
): McpIdentity {
  if (sharedMcpIds.includes(deployment.id)) return "shared";
  if (deployment.source !== "remote") return "refused";
  const authType = (deployment.installCfg as { authType?: unknown } | null)
    ?.authType;
  return authType === undefined || authType === "none" ? "anonymous" : "user";
}

/** The headers to act as this end user, or undefined to use the connection as is. */
export async function endUserHeaders(
  appId: string,
  deployment: McpDeployment,
  credentials: EndUserCredentials | undefined,
): Promise<Readonly<Record<string, string>> | undefined> {
  // Read live, so an owner's change applies to the next call of a running turn.
  const app = await db.externalApp.findUnique({
    where: { id: appId },
    select: { status: true, sharedMcpIds: true },
  });
  const identity = app && mcpIdentity(deployment, app.sharedMcpIds);
  if (app?.status !== "active" || !identity || identity === "refused")
    throw new Error("MCP_SESSION_FORBIDDEN");
  if (identity !== "user") return undefined;
  const headers = credentials?.[deployment.id];
  if (!headers) throw new Error("MCP_CREDENTIAL_REQUIRED");
  return headers;
}

const credentialGlobal = globalThis as typeof globalThis & {
  __externalAppTaskCredentials?: Map<string, EndUserCredentials>;
};
credentialGlobal.__externalAppTaskCredentials ??= new Map();
const taskCredentials = credentialGlobal.__externalAppTaskCredentials;

/** Holds the credentials in memory until the Agent task settles; a restart drops them. */
export function holdTaskCredentials(
  taskId: string,
  credentials: EndUserCredentials,
  deadline: Date,
) {
  taskCredentials.set(taskId, credentials);
  const release = () => {
    clearTimeout(timer);
    unsubscribe();
    taskCredentials.delete(taskId);
  };
  const unsubscribe = subscribeTaskOutput((id) => {
    if (id === taskId && taskOutput(taskId)?.done) release();
  });
  const timer = setTimeout(
    release,
    Math.max(0, deadline.getTime() - Date.now()),
  );
  timer.unref?.();
}

type RootEntry = { taskId: string; appId: string };

/** The external turn an Agent session belongs to, including delegated children. */
async function externalRoot(
  context: SessionMcpContext,
): Promise<RootEntry | null> {
  const task = context.a2aContextId
    ? await db.a2ATask.findFirst({
        where: { contextId: context.a2aContextId },
        orderBy: { createdAt: "desc" },
        select: { rootTaskId: true, id: true },
      })
    : ((
        await db.a2AEntryBinding.findFirst({
          where: { kind: "chat", sourceId: context.conversationId },
          orderBy: { lastTask: { createdAt: "desc" } },
          select: { lastTask: { select: { rootTaskId: true, id: true } } },
        })
      )?.lastTask ?? null);
  if (!task) return null;
  const taskId = task.rootTaskId ?? task.id;
  const root = await db.a2ATask.findUnique({
    where: { id: taskId },
    select: { grant: true },
  });
  const entry = (root?.grant as unknown as LocalA2AGrant | undefined)
    ?.entryPolicy;
  return entry?.externalAppId ? { taskId, appId: entry.externalAppId } : null;
}

/** Undefined outside external apps, where the workspace's own credential applies. */
export async function sessionEndUserHeaders(
  context: SessionMcpContext,
  deployment: McpDeployment,
): Promise<Readonly<Record<string, string>> | undefined> {
  const root = await externalRoot(context);
  return root
    ? endUserHeaders(root.appId, deployment, taskCredentials.get(root.taskId))
    : undefined;
}
