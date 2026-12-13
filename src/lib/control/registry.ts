import "server-only";
import { db } from "@/lib/db";
import { writeAudit } from "@/lib/observability/audit";
import { agentOperations } from "./domains/agents";
import { mcpOperations } from "./domains/mcp";
import { pluginAndSkillOperations } from "./domains/plugins-skills";
import { providerOperations } from "./domains/providers";
import { sandboxesKnowledgeAndMiscOperations } from "./domains/sandboxes-knowledge";
import { workspaceOperations } from "./domains/workspace";
import {
  type ControlCaller,
  type ControlCatalogEntry,
  type ControlDomain,
  ControlError,
  type ControlOperation,
  formatZodError,
  resolveScopeForCaller,
  zodToControlJsonSchema,
} from "./types";

export const CONTROL_OPERATIONS: readonly ControlOperation[] = [
  ...workspaceOperations,
  ...agentOperations,
  ...providerOperations,
  ...mcpOperations,
  ...pluginAndSkillOperations,
  ...sandboxesKnowledgeAndMiscOperations,
];

const OPERATION_MAP = new Map<string, ControlOperation>(
  CONTROL_OPERATIONS.map((op) => [op.name, op]),
);

export function getControlOperation(name: string): ControlOperation | null {
  return OPERATION_MAP.get(name) ?? null;
}

export function listControlCatalog(
  options: {
    domain?: ControlDomain;
    callerKind?: "user" | "agent-runtime";
  } = {},
): ControlCatalogEntry[] {
  return CONTROL_OPERATIONS.filter((op) => {
    if (options.domain && op.domain !== options.domain) return false;
    if (options.callerKind === "agent-runtime" && !op.allowInternalAgent) {
      return false;
    }
    return true;
  }).map((op) => ({
    name: op.name,
    domain: op.domain,
    description: op.description,
    capability: op.capability,
    readOnly: Boolean(op.readOnly),
    destructive: Boolean(op.destructive),
    inputSchema: zodToControlJsonSchema(op.schema),
  }));
}

export async function executeControlOperation(
  caller: ControlCaller,
  actionName: string,
  rawInput: unknown = {},
): Promise<unknown> {
  const op = getControlOperation(actionName);
  if (!op) {
    throw new ControlError(
      "unknown_action",
      `Unknown control action: ${actionName}`,
      404,
    );
  }
  if (caller.kind === "agent-runtime" && !op.allowInternalAgent) {
    throw new ControlError(
      "forbidden",
      `Action '${actionName}' is not permitted from an internal agent runtime.`,
      403,
    );
  }

  const scope = await resolveScopeForCaller(caller, op.capability);
  const parsed = op.schema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw new ControlError(
      "invalid_arguments",
      formatZodError(parsed.error),
      400,
    );
  }

  const actorUserId =
    caller.kind === "user" ? caller.userId : caller.workspaceOwnerId;

  const result = await op.execute({ caller, scope, actorUserId }, parsed.data);

  if (!op.readOnly) {
    await writeAudit(db, {
      actorId: actorUserId,
      workspaceId: scope.id,
      action: `control.${op.name}`,
      targetType: op.domain,
      targetId: scope.id,
      changes: {
        callerKind: caller.kind,
        ...(caller.kind === "agent-runtime"
          ? { agentId: caller.agentId, taskId: caller.taskId }
          : {}),
      },
    }).catch(() => undefined);
  }

  return result;
}
