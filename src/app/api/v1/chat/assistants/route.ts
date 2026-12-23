import { resolveWorkspaceScope } from "@/lib/workspace/scope";
import { withRequestLogging } from "@/lib/observability/http";
import { resolveAccountRequestUser } from "@/lib/auth/request-user";
import { CreateChatAssistantSchema } from "@/lib/chat/schemas";
import { ChatServiceError } from "@/lib/chat/shared";
import {
  createChatAssistant,
  listChatAssistantsForWorkspace,
} from "@/lib/chat/assistants";
import { listRunningChatThreadIds } from "@/lib/chat/admission";

export const runtime = "nodejs";

function failure(error: unknown) {
  return error instanceof ChatServiceError
    ? Response.json({ error: error.message }, { status: error.status })
    : Response.json({ error: "Chat request failed" }, { status: 500 });
}

export const GET = withRequestLogging(
  "/api/v1/chat/assistants",
  async function GET(req: Request) {
    const user = await resolveAccountRequestUser(req);
    if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
    const workspaceId = new URL(req.url).searchParams
      .get("workspaceId")
      ?.trim();
    if (!workspaceId)
      return Response.json(
        { error: "workspaceId is required" },
        { status: 400 },
      );
    try {
      const scope = await resolveWorkspaceScope({ id: workspaceId }, user.id);
      if (!scope) throw new ChatServiceError(404, "Workspace not found");
      if (new URL(req.url).searchParams.get("running") === "1") {
        return Response.json(
          {
            runningThreadIds: await listRunningChatThreadIds(scope, {
              includeExternal: scope.permissions.includes("agents"),
            }),
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      }
      return Response.json({
        assistants: await listChatAssistantsForWorkspace(scope),
      });
    } catch (error) {
      return failure(error);
    }
  },
);

export const POST = withRequestLogging(
  "/api/v1/chat/assistants",
  async function POST(req: Request) {
    const user = await resolveAccountRequestUser(req);
    if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
    let raw: unknown;
    try {
      raw = await req.json();
    } catch {
      return Response.json({ error: "Bad request" }, { status: 400 });
    }
    const parsed = CreateChatAssistantSchema.safeParse(raw);
    if (!parsed.success)
      return Response.json(
        { error: "Invalid chat assistant" },
        { status: 400 },
      );
    try {
      const scope = await resolveWorkspaceScope(
        { id: parsed.data.workspaceId },
        user.id,
      );
      if (!scope) throw new ChatServiceError(404, "Workspace not found");
      const assistant = await createChatAssistant(scope, parsed.data);
      return Response.json({ assistant }, { status: 201 });
    } catch (error) {
      return failure(error);
    }
  },
);
