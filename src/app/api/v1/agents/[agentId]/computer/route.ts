import { z } from "zod";
import { resolveRequestUser } from "@/lib/auth/request-user";
import {
  AgentComputerError,
  getAgentComputerState,
  setAgentComputerEnabled,
  wakeAgentComputer,
} from "@/lib/agents/computer";
import { db } from "@/lib/db";
import { withRequestLogging } from "@/lib/observability/http";
import { resolveWorkspaceScope } from "@/lib/workspace/scope";

export const runtime = "nodejs";

const requestSchema = z.union([
  z
    .object({ workspace: z.string().min(1).max(240), enabled: z.boolean() })
    .strict(),
  z
    .object({
      workspace: z.string().min(1).max(240),
      action: z.literal("wake"),
    })
    .strict(),
]);

const ERROR_STATUS = {
  AGENT_COMPUTER_FORBIDDEN: 403,
  AGENT_COMPUTER_UNAVAILABLE: 503,
  AGENT_COMPUTER_INVALID: 409,
} as const;

const noStore = { "Cache-Control": "private, no-store" };

/** The Agent's "start dedicated computer" power switch; the computer itself is managed on its sandbox page. */
async function handle(
  req: Request,
  { params }: { params: Promise<{ agentId: string }> },
) {
  const user = await resolveRequestUser(req);
  if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
  let body: z.infer<typeof requestSchema> | null = null;
  if (req.method === "PUT") {
    const parsed = requestSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success)
      return Response.json({ error: "invalid_request" }, { status: 400 });
    body = parsed.data;
  }
  const workspace = await resolveWorkspaceScope(
    {
      slug:
        body?.workspace ?? new URL(req.url).searchParams.get("workspace") ?? "",
    },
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
      ? "action" in body
        ? await wakeAgentComputer(workspace, agentId)
        : await setAgentComputerEnabled(workspace, agentId, body.enabled)
      : await getAgentComputerState(workspace, agentId);
    return Response.json(state, { headers: noStore });
  } catch (error) {
    if (error instanceof AgentComputerError)
      return Response.json(
        { error: error.code },
        { status: ERROR_STATUS[error.code], headers: noStore },
      );
    throw error;
  }
}

export const GET = withRequestLogging(
  "/api/v1/agents/[agentId]/computer",
  handle,
);
export const PUT = withRequestLogging(
  "/api/v1/agents/[agentId]/computer",
  handle,
);
