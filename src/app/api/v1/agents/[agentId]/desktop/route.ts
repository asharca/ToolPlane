import { z } from "zod";
import { resolveRequestUser } from "@/lib/auth/request-user";
import {
  AgentDesktopError,
  getAgentDesktopState,
  setAgentDesktopEnabled,
} from "@/lib/agents/desktop";
import { db } from "@/lib/db";
import { withRequestLogging } from "@/lib/observability/http";
import { resolveWorkspaceScope } from "@/lib/workspace/scope";

export const runtime = "nodejs";
export const maxDuration = 300;

const toggle = z
  .object({
    workspace: z.string().min(1).max(240),
    enabled: z.boolean(),
    conversationId: z.string().min(1).max(240).optional(),
  })
  .strict();

const ERROR_STATUS = {
  AGENT_DESKTOP_FORBIDDEN: 403,
  AGENT_DESKTOP_UNSUPPORTED: 409,
  AGENT_DESKTOP_BUSY: 409,
  AGENT_DESKTOP_FAILED: 503,
} as const;

const noStore = { "Cache-Control": "private, no-store" };

/** The Agent's desktop browser switch; it swaps the revision's environment image. */
async function handle(
  req: Request,
  { params }: { params: Promise<{ agentId: string }> },
) {
  const user = await resolveRequestUser(req);
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
  let body: z.infer<typeof toggle> | null = null;
  if (req.method === "PUT") {
    const parsed = toggle.safeParse(await req.json().catch(() => null));
    if (!parsed.success)
      return Response.json({ error: "invalid_request" }, { status: 400 });
    body = parsed.data;
  }
  const query = new URL(req.url).searchParams;
  const workspace = await resolveWorkspaceScope(
    { slug: body?.workspace ?? query.get("workspace") ?? "" },
    user.id,
  );
  const { agentId } = await params;
  if (
    !workspace ||
    !(await db.agent.findFirst({
      where: { id: agentId, workspaceId: workspace.id, retiredAt: null },
      select: { id: true },
    }))
  )
    return Response.json({ error: "notFound" }, { status: 404 });
  try {
    const state = body
      ? await setAgentDesktopEnabled(
          workspace,
          agentId,
          body.enabled,
          body.conversationId,
        )
      : await getAgentDesktopState(
          workspace,
          agentId,
          query.get("conversation") || undefined,
        );
    return Response.json(state, { headers: noStore });
  } catch (error) {
    if (error instanceof AgentDesktopError)
      return Response.json(
        { error: error.code },
        { status: ERROR_STATUS[error.code], headers: noStore },
      );
    throw error;
  }
}

export const GET = withRequestLogging(
  "/api/v1/agents/[agentId]/desktop",
  handle,
);
export const PUT = withRequestLogging(
  "/api/v1/agents/[agentId]/desktop",
  handle,
);
