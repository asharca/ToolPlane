import "server-only";
import { z } from "zod";
import { db } from "@/lib/db";
import {
  resolveWorkspaceScope,
  type WorkspaceCapability,
  type WorkspaceScope,
} from "@/lib/workspace/scope";
export { CONTROL_DOMAINS, type ControlDomain } from "./tool-schema";
import type { ControlDomain } from "./tool-schema";

export class ControlError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ControlError";
  }
}

export type ControlCaller =
  | {
      kind: "user";
      userId: string;
      workspaceSlug: string;
      workspaceId: string;
    }
  | {
      kind: "agent-runtime";
      agentId: string;
      taskId: string;
      conversationId: string | null;
      workspaceSlug: string;
      workspaceId: string;
      /** Workspace owner id used strictly to obtain a verified scoped WorkspaceScope inside this workspace. */
      workspaceOwnerId: string;
    };

export type ControlExecutionContext<
  TCap extends WorkspaceCapability = WorkspaceCapability,
> = {
  caller: ControlCaller;
  scope: WorkspaceScope<TCap>;
  actorUserId: string;
};

export type ControlOperation<
  TInput = unknown,
  TOutput = unknown,
  TCap extends WorkspaceCapability = WorkspaceCapability,
> = {
  name: string;
  domain: ControlDomain;
  description: string;
  capability: TCap;
  /** Whether an internal TP Agent with `workspace_control` enabled may invoke this operation. */
  allowInternalAgent: boolean;
  /** Read-only hint for clients and AI planners. */
  readOnly?: boolean;
  /** Destructive hint for clients and AI planners. */
  destructive?: boolean;
  schema: z.ZodType<TInput>;
  execute: (
    ctx: ControlExecutionContext<TCap>,
    input: TInput,
  ) => Promise<TOutput>;
};

export type ControlCatalogEntry = {
  name: string;
  domain: ControlDomain;
  description: string;
  capability: WorkspaceCapability;
  readOnly: boolean;
  destructive: boolean;
  inputSchema: Record<string, unknown>;
};

export const IdSchema = z.string().trim().min(1).max(128);

export const IdListSchema = z
  .array(IdSchema)
  .max(100)
  .transform((ids) => [...new Set(ids)]);

export const EmptyInputSchema = z.object({}).strict();

export function zodToControlJsonSchema(
  schema: z.ZodType,
): Record<string, unknown> {
  try {
    const raw = z.toJSONSchema(schema, {
      unrepresentable: "any",
      io: "input",
    }) as Record<string, unknown>;
    const { $schema: _ignored, ...rest } = raw;
    return rest;
  } catch {
    return { type: "object" };
  }
}

export function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
    .join("; ");
}

export async function resolveScopeForCaller(
  caller: ControlCaller,
  capability: WorkspaceCapability,
): Promise<WorkspaceScope> {
  if (caller.kind === "user") {
    const scope = await resolveWorkspaceScope(
      { id: caller.workspaceId },
      caller.userId,
      capability,
    );
    if (!scope) {
      throw new ControlError(
        "forbidden",
        `Missing workspace capability: ${capability}.`,
        403,
      );
    }
    return scope;
  }

  const scope = await resolveWorkspaceScope(
    { id: caller.workspaceId },
    caller.workspaceOwnerId,
    capability,
  );
  if (!scope) {
    throw new ControlError(
      "workspace_unavailable",
      "Workspace is no longer active.",
      404,
    );
  }
  return scope;
}

export async function resolveUserControlCaller(
  userId: string,
  slug: string,
): Promise<ControlCaller | null> {
  const scope = await resolveWorkspaceScope({ slug }, userId, "read");
  if (!scope) return null;
  return {
    kind: "user",
    userId,
    workspaceSlug: scope.slug,
    workspaceId: scope.id,
  };
}

export async function resolveInternalAgentControlCaller(input: {
  workspaceId: string;
  agentId: string;
  taskId: string;
  conversationId: string | null;
}): Promise<ControlCaller | null> {
  const workspace = await db.workspace.findFirst({
    where: { id: input.workspaceId, status: "active" },
    select: { id: true, slug: true, ownerId: true },
  });
  if (!workspace) return null;
  return {
    kind: "agent-runtime",
    agentId: input.agentId,
    taskId: input.taskId,
    conversationId: input.conversationId,
    workspaceId: workspace.id,
    workspaceSlug: workspace.slug,
    workspaceOwnerId: workspace.ownerId,
  };
}

export function defineControlOperation<
  TInput,
  TOutput,
  TCap extends WorkspaceCapability,
>(
  op: ControlOperation<TInput, TOutput, TCap>,
): ControlOperation<unknown, unknown, WorkspaceCapability> {
  return op as unknown as ControlOperation<
    unknown,
    unknown,
    WorkspaceCapability
  >;
}
