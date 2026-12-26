import "server-only";
import { resolveWorkspaceScope } from "@/lib/workspace/scope";
import { a2aFailures } from "./errors";
import { db } from "@/lib/db";
import { z } from "zod";
import {
  getConsoleEntryTask,
  getConsoleTaskTree,
  getConsoleMutationTaskTree,
} from "./console-tasks";
import { getConsoleContexts } from "./console-contexts";
import { getHandoffOptions, submitHandoff } from "./console-handoff";
import { HandoffInput } from "./handoff-parts";
import { AgentRevisionError } from "@/lib/agents/revisions";
import { retryTaskFileReception } from "./store";
import type { TaskGrant } from "./principal";
import { resolveRequestPrincipal } from "@/lib/auth/request-user";

import { originFromRequest } from "@/lib/http/origin";
import { withLogContext } from "@/lib/observability/context";
import { parseJson } from "@/lib/agents/public-api/body";
import {
  ContentTypeNotSupportedError,
  RequestMalformedError,
  TaskNotFoundError,
  UnsupportedOperationError,
} from "@a2a-js/sdk/errors";
import { A2AHttpError } from "./principal";
import {
  getA2AConsoleView,
  mutateA2AConsole,
  A2AConsoleAction,
  type ConsoleActor,
} from "./console-service";
import { createLocalRootGrant } from "./local-policy";
import { handleA2ARpc } from "./http";
import { WindowLimiter } from "./transport-limits";

const requests = new WindowLimiter(120, 4096);
const reply = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: {
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      vary: "Cookie",
    },
  });
function failure(error: unknown) {
  if (error instanceof A2AHttpError)
    return reply({ error: a2aFailures.text(error.code) }, error.status);
  if (error instanceof TaskNotFoundError || error instanceof AgentRevisionError)
    return reply({ error: "Agent unavailable." }, 404);
  if (error instanceof UnsupportedOperationError)
    return reply({ error: "Task operation exceeds authorized limits." }, 409);
  if (
    error instanceof RequestMalformedError ||
    error instanceof ContentTypeNotSupportedError
  )
    return reply({ error: "Invalid task input." }, 400);
  return reply(
    {
      error:
        "A2A operation failed. Refresh the client list before retrying credential creation.",
    },
    500,
  );
}
/** A separate same-origin browser BFF, never an auth fallback on the A2A wire endpoint. */
export async function sessionActor(
  req: Request,
  slug: string,
  agentId: string,
): Promise<ConsoleActor> {
  if (req.headers.has("authorization"))
    throw new A2AHttpError(401, "CONSOLE_CREDENTIAL_REQUIRED");
  const site = req.headers.get("sec-fetch-site");
  if (site && !["same-origin", "none"].includes(site))
    throw new A2AHttpError(403, "SAME_ORIGIN_REQUIRED");
  const suppliedOrigin = req.headers.get("origin");
  if (req.method !== "GET" || suppliedOrigin !== null) {
    const expected = originFromRequest(req);
    // Exact origin check: null, missing, comma-separated or path-bearing Origin is rejected.
    if (suppliedOrigin !== expected)
      throw new A2AHttpError(403, "SAME_ORIGIN_REQUIRED");
  }
  const principal = await resolveRequestPrincipal(req);
  if (principal?.credential !== "session")
    throw new A2AHttpError(401, "CONSOLE_SIGN_IN_REQUIRED");
  const workspace = await resolveWorkspaceScope({ slug }, principal.user.id);
  if (workspace?.status !== "active")
    throw new A2AHttpError(404, "WORKSPACE_UNAVAILABLE");
  const active = await db.user.count({
    where: { id: principal.user.id, status: "active" },
  });
  if (!active) throw new A2AHttpError(401, "CONSOLE_SIGN_IN_REQUIRED");
  requests.take(`${workspace.id}:${principal.user.id}`);
  return {
    workspaceId: workspace.id,
    actorId: principal.user.id,
    agentId,
    slug: workspace.slug,
  };
}
export async function handleA2AConsole(
  req: Request,
  slug: string,
  agentId: string,
) {
  return withLogContext({ suppressPayload: true }, async () => {
    try {
      if (!["GET", "POST"].includes(req.method))
        return reply({ error: "Method not allowed." }, 405);
      const ctx = await sessionActor(req, slug, agentId);
      if (req.method === "GET") return reply(await getA2AConsoleView(ctx));
      if (
        req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
        "application/json"
      )
        throw new A2AHttpError(415, "JSON_REQUIRED");
      const parsed = await parseJson(req, A2AConsoleAction, 4096);
      if (!parsed.ok)
        throw new A2AHttpError(
          parsed.reason === "too_large" ? 413 : 400,
          "INVALID_CONSOLE_REQUEST",
        );
      await mutateA2AConsole(ctx, parsed.value);
      return reply({ ok: true });
    } catch (error) {
      return failure(error);
    }
  });
}
export async function handleA2AConsoleRpc(
  req: Request,
  slug: string,
  agentId: string,
) {
  return withLogContext({ suppressPayload: true }, async () => {
    try {
      if (req.method !== "POST")
        return reply({ error: "Method not allowed." }, 405);
      const ctx = await sessionActor(req, slug, agentId);
      // No fake Bearer token, conversation or public endpoint. Reuse the native local grant and handler.
      return await handleA2ARpc(req, agentId, async () => ({
        grant: await createLocalRootGrant(
          ctx.workspaceId,
          ctx.agentId,
          ctx.actorId,
        ),
        rateHeaders: new Headers(),
      }));
    } catch (error) {
      return failure(error);
    }
  });
}

/** Bounded tree reads reuse the browser session boundary, never a delegated runtime credential. */
export async function handleA2AConsoleTasks(
  req: Request,
  slug: string,
  agentId: string,
) {
  return withLogContext({ suppressPayload: true }, async () => {
    try {
      if (!["GET", "POST"].includes(req.method))
        return reply({ error: "Method not allowed." }, 405);
      const ctx = await sessionActor(req, slug, agentId);
      if (req.method === "POST") {
        if (
          req.headers
            .get("content-type")
            ?.split(";")[0]
            .trim()
            .toLowerCase() !== "application/json"
        )
          throw new A2AHttpError(415, "JSON_REQUIRED");
        const input = await parseJson(
          req,
          z.discriminatedUnion("action", [
            z
              .object({
                rootTaskId: z.string().min(1).max(200),
                taskId: z.string().min(1).max(200),
                action: z.literal("retryFiles"),
              })
              .strict(),
            HandoffInput,
          ]),
          32_768,
        );
        if (!input.ok)
          throw new A2AHttpError(
            input.reason === "too_large" ? 413 : 400,
            "INVALID_CONSOLE_REQUEST",
          );
        if (input.value.action === "handoff")
          return reply(await submitHandoff(ctx, input.value));
        await getConsoleMutationTaskTree(
          ctx,
          input.value.rootTaskId,
          input.value.taskId,
        );
        const row = await db.a2ATask.findUnique({
          where: { id: input.value.taskId },
        });
        if (!row) throw new TaskNotFoundError();
        await retryTaskFileReception(row.grant as unknown as TaskGrant, {
          taskId: row.id,
        });
        return reply({ ok: true });
      }
      const query = new URL(req.url).searchParams;
      if ([...query.keys()].some((key) => query.getAll(key).length !== 1))
        throw new A2AHttpError(400, "INVALID_TASK_QUERY");
      if (query.has("entryKind")) {
        const entry = z
          .object({
            entryKind: z.enum(["work", "chat"]),
            sourceId: z.string().min(1).max(200),
          })
          .strict()
          .safeParse(Object.fromEntries(query));
        if (!entry.success) throw new A2AHttpError(400, "INVALID_TASK_QUERY");
        return reply(
          await getConsoleEntryTask(
            ctx,
            entry.data.entryKind,
            entry.data.sourceId,
          ),
        );
      }
      const parsed = z
        .object({
          rootTaskId: z.string().min(1).max(200),
          selectedTaskId: z.string().min(1).max(200).optional(),
          handoff: z.literal("1").optional(),
          historyLength: z
            .string()
            .regex(/^(?:[0-9]|[12][0-9]|3[0-2])$/)
            .transform(Number)
            .optional(),
        })
        .strict()
        .safeParse(Object.fromEntries(query));
      if (!parsed.success) throw new A2AHttpError(400, "INVALID_TASK_QUERY");
      if (parsed.data.handoff)
        return reply(
          await getHandoffOptions(
            ctx,
            parsed.data.rootTaskId,
            parsed.data.selectedTaskId ?? parsed.data.rootTaskId,
          ),
        );
      return reply(
        await getConsoleTaskTree(
          ctx,
          parsed.data.rootTaskId,
          parsed.data.selectedTaskId,
          parsed.data.historyLength ?? 0,
        ),
      );
    } catch (error) {
      return failure(error);
    }
  });
}

/** Session-only, read-only inbound A2A context discovery for Work. */
export async function handleA2AConsoleContexts(
  req: Request,
  slug: string,
  agentId: string,
) {
  return withLogContext({ suppressPayload: true }, async () => {
    try {
      if (req.method !== "GET")
        return reply({ error: "Method not allowed." }, 405);
      const ctx = await sessionActor(req, slug, agentId);
      const query = new URL(req.url).searchParams;
      if ([...query.keys()].some((key) => query.getAll(key).length !== 1))
        throw new A2AHttpError(400, "INVALID_CONTEXT_QUERY");
      const parsed = z
        .object({
          taskId: z.string().min(1).max(200).optional(),
          cursor: z.string().min(1).max(1024).optional(),
        })
        .strict()
        .safeParse(Object.fromEntries(query));
      if (!parsed.success) throw new A2AHttpError(400, "INVALID_CONTEXT_QUERY");
      return reply(await getConsoleContexts(ctx, parsed.data));
    } catch (error) {
      return failure(error);
    }
  });
}
