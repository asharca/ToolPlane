import { z } from "zod";
import { resolveRequestPrincipal } from "@/lib/auth/request-user";
import { db } from "@/lib/db";
import { parseJson } from "@/lib/agents/public-api/body";
import { withRequestLogging } from "@/lib/observability/http";
import { withLogContext } from "@/lib/observability/context";
import {
  resolveWorkspaceScope,
  workspaceScopeWhere,
} from "@/lib/workspace/scope";
import {
  workInboxItems,
  updateInboxReceipt,
  type WorkInbox,
} from "@/lib/work/inbox";
import { bindAlerts } from "@/lib/work/inbox-channel";

export const runtime = "nodejs";
type Context = { params: Promise<{ slug: string }> };
const mutation = z.discriminatedUnion("action", [
  z
    .object({
      action: z.enum(["snooze", "restore", "read"]),
      key: z.string().min(1).max(512),
    })
    .strict(),
  z
    .object({
      action: z.literal("bind"),
      code: z.string().regex(/^[0-9a-f]{24}$/),
    })
    .strict(),
  z
    .object({ action: z.literal("unbind"), id: z.string().min(1).max(200) })
    .strict(),
]);
const reply = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: { "cache-control": "private, no-store" },
  });
async function handle(req: Request, { params }: Context) {
  return withLogContext({ suppressPayload: true }, async () => {
    const principal = await resolveRequestPrincipal(req);
    if (principal?.credential !== "session")
      return reply({ error: "Unauthorized" }, 401);
    const userId = principal.user.id;
    const scope = await resolveWorkspaceScope(
      { slug: (await params).slug },
      userId,
    );
    if (!scope) return reply({ error: "Not found" }, 404);
    const connection = {
      workspace: workspaceScopeWhere(scope),
      workspaceId: scope.id,
    };
    if (req.method === "GET") {
      const [items, bindings] = await Promise.all([
        workInboxItems(scope),
        db.workAlertBinding.findMany({
          where: { userId, connection },
          select: {
            id: true,
            connection: { select: { name: true, agentId: true } },
          },
        }),
      ]);
      return reply({
        userId,
        items,
        bindings: bindings.map((b) => ({ id: b.id, ...b.connection })),
      } satisfies WorkInbox);
    }
    const body = await parseJson(req, mutation, 4096);
    if (!body.ok) return reply({ error: "Invalid request" }, 400);
    const input = body.value;
    const ok =
      input.action === "bind"
        ? await bindAlerts(scope, input.code)
        : input.action === "unbind"
          ? (
              await db.workAlertBinding.deleteMany({
                where: { id: input.id, userId, connection },
              })
            ).count === 1
          : await updateInboxReceipt(scope, input.key, input.action);
    return ok
      ? reply({ ok: true })
      : reply({ error: "Request no longer available" }, 409);
  });
}
export const GET = withRequestLogging(
  "/api/v1/workspaces/[slug]/work-inbox",
  handle,
);
export const POST = withRequestLogging(
  "/api/v1/workspaces/[slug]/work-inbox",
  handle,
);
