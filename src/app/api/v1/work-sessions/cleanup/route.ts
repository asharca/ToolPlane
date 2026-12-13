import { z } from "zod";
import { withRequestLogging } from "@/lib/observability/http";
import { resolveRequestUser } from "@/lib/auth/request-user";
import { getAgentForRequest } from "@/lib/agents/queries";
import { resolveWorkspaceScope } from "@/lib/workspace/scope";
import {
  executeWorkSessionCleanup,
  previewWorkSessionCleanup,
  WORK_CLEANUP_BATCH_LIMIT,
  WORK_CLEANUP_KINDS,
  WORK_CLEANUP_MAX_IDLE_DAYS,
} from "@/lib/work/cleanup";

export const runtime = "nodejs";

const kindSchema = z.enum(WORK_CLEANUP_KINDS);
const cleanupFields = {
  agentId: z.string().trim().min(1).max(128),
  action: z.enum(["release", "delete"]),
  idleDays: z.number().int().min(0).max(WORK_CLEANUP_MAX_IDLE_DAYS),
};
const requestSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("preview"),
    ...cleanupFields,
    kinds: z
      .array(kindSchema)
      .min(1)
      .max(WORK_CLEANUP_KINDS.length)
      .refine((kinds) => new Set(kinds).size === kinds.length),
  }),
  z.object({
    mode: z.literal("execute"),
    ...cleanupFields,
    targets: z
      .array(z.object({ kind: kindSchema, id: z.string().min(1).max(128) }))
      .min(1)
      .max(WORK_CLEANUP_BATCH_LIMIT)
      .refine(
        (targets) =>
          new Set(targets.map(({ kind, id }) => `${kind}:${id}`)).size ===
          targets.length,
      ),
  }),
]);

export const POST = withRequestLogging(
  "/api/v1/work-sessions/cleanup",
  async function POST(req: Request) {
    const user = await resolveRequestUser(req);
    if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const parsed = requestSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success)
      return Response.json(
        { code: "invalid_request", error: "Invalid cleanup request." },
        { status: 400 },
      );
    const body = parsed.data;
    const agent = await getAgentForRequest(body.agentId, user.id);
    const scope =
      agent &&
      (await resolveWorkspaceScope({ id: agent.workspaceId }, user.id));
    if (!agent || !scope)
      return Response.json(
        { code: "agent_not_found", error: "Agent not found" },
        { status: 404 },
      );
    const input = {
      scope,
      agentId: agent.id,
      action: body.action,
      idleDays: body.idleDays,
    };
    return Response.json(
      body.mode === "preview"
        ? await previewWorkSessionCleanup({ ...input, kinds: body.kinds })
        : await executeWorkSessionCleanup({ ...input, targets: body.targets }),
    );
  },
);
