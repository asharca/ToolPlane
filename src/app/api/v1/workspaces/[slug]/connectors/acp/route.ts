import { z } from "zod";
import { db } from "@/lib/db";
import { withRequestLogging } from "@/lib/observability/http";
import { connectorFromConfig } from "@/lib/sandboxes/connector";
import { localAcpConnection } from "@/lib/sandboxes/connector-broker";
import {
  privateJson,
  readSandboxJson,
  RequestBodyError,
} from "@/lib/sandboxes/http-body";
import type { LocalAcpDevice } from "@/lib/sandboxes/local-acp";
import { sandboxManagementUser } from "@/lib/sandboxes/mcp-management";
import {
  resolveWorkspaceScope,
  workspaceScopeWhere,
  workspaceManagerAccessWhere,
} from "@/lib/workspace/scope";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const route = "/api/v1/workspaces/[slug]/connectors/acp";
type Context = { params: Promise<{ slug: string }> };
const target = { sandboxId: z.string().min(1).max(128), id: z.uuidv4() };
const command = z.discriminatedUnion("action", [
  z.strictObject({
    ...target,
    action: z.literal("run"),
    prompt: z.string().trim().min(1).max(8000),
  }),
  z.strictObject({ ...target, action: z.literal("cancel") }),
]);

async function access(req: Request, { params }: Context) {
  const user = await sandboxManagementUser(req);
  if (!user) return null;
  const scope = await resolveWorkspaceScope(await params, user.id, "resources");
  if (!scope || scope.role === "member") return null;
  return {
    actor: user.id,
    where: {
      kind: "connector",
      workspaceId: scope.id,
      workspace: {
        AND: [
          workspaceScopeWhere(scope),
          workspaceManagerAccessWhere(user.id, "resources"),
        ],
      },
    },
  };
}

export const GET = withRequestLogging(
  route,
  async (req: Request, context: Context) => {
    const grant = await access(req, context);
    if (!grant) return privateJson({ code: "denied" }, 403);
    const rows = await db.sandbox.findMany({
      where: grant.where,
      select: { id: true, name: true, config: true },
      orderBy: { name: "asc" },
    });
    const devices = rows.map(({ id, name, config }): LocalAcpDevice => {
      const { connection, revoked } = localAcpConnection(id);
      const token = connectorFromConfig(config)?.tokenHash;
      if (!connection || !token)
        return {
          id,
          name,
          status: revoked || !token ? "revoked" : "disconnected",
        };
      return { id, name, ...connection.view(grant.actor, token) };
    });
    return privateJson({ devices });
  },
);

export const POST = withRequestLogging(
  route,
  async (req: Request, context: Context) => {
    const grant = await access(req, context);
    if (!grant) return privateJson({ code: "denied" }, 403);
    let data: unknown;
    try {
      data = await readSandboxJson(req, 48_512);
    } catch (error) {
      if (error instanceof RequestBodyError)
        return privateJson({ code: "invalid" }, error.status);
      throw error;
    }
    const parsed = command.safeParse(data);
    if (!parsed.success) return privateJson({ code: "invalid" }, 400);
    const { sandboxId, id } = parsed.data;
    const currentToken = async () => {
      const row = await db.sandbox.findFirst({
        where: {
          ...grant.where,
          id: sandboxId,
          deployment: { status: { in: ["running", "provisioning"] } },
        },
        select: { config: true },
      });
      return connectorFromConfig(row?.config)?.tokenHash;
    };
    const token = await currentToken();
    if (!token) return privateJson({ code: "revoked" }, 404);
    const { connection } = localAcpConnection(sandboxId);
    const accepted =
      parsed.data.action === "run"
        ? connection?.run(
            grant.where.workspaceId,
            grant.actor,
            token,
            id,
            parsed.data.prompt,
            async () => (await currentToken()) === token,
          )
        : connection?.cancel(grant.actor, token, id);
    return accepted
      ? privateJson({ accepted: true }, 202)
      : privateJson({ code: "stale" }, 409);
  },
);
