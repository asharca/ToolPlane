import "server-only";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { workspaceScopeWhere } from "@/lib/workspace/scope";
import {
  AgentControlError,
  inspectAgentControlDeployment,
} from "@/lib/agents/control-service";
import {
  effectiveStatus,
  killProcess,
  restartProcess,
  startProcess,
  stopProcess,
} from "@/lib/process/supervisor";
import {
  resolveMcpConnectionSpawnSpec,
  resolveMcpEnvironment,
  sealMcpEnvironment,
} from "@/lib/process/mcp-credentials";
import {
  mcpRunsInAgentSandbox,
  supportsAgentSandboxPlacement,
} from "@/lib/process/mcp-definition";
import {
  analyzeText,
  IntakeError,
  type IntakeEntry,
} from "@/lib/workspace/mcp-intake";
import {
  evaluateToolGovernance,
  safeCompileGovernancePolicy,
} from "@/lib/governance/evaluate";
import {
  isMcpToolExposedToAi,
  mcpToolPolicyFromStored,
} from "@/lib/workspace/mcp-tool-exposure";
import {
  createIntakeDeployments,
  mcpProcessOptions,
} from "@/lib/workspace/mcp-intake-creation";
import { runMcpDeploymentOperation } from "@/lib/workspace/mcp-operation";
import { mcpRpc } from "@/lib/process/mcp-client";
import { writeAudit } from "@/lib/observability/audit";
import {
  ControlError,
  defineControlOperation,
  EmptyInputSchema,
  IdSchema,
} from "../types";

const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

const DeploymentIdInput = z.object({ deploymentId: IdSchema }).strict();

const CreateMcpFromConfigInput = z
  .object({
    /** Standard MCP JSON config text (e.g. {"mcpServers": {"my-mcp": {...}}}) or URL / command text. */
    configText: z.string().trim().min(1).max(64_000),
    /** Optional override names or env values keyed by entry index or entry key. */
    env: z
      .record(z.string().regex(ENV_KEY_REGEX), z.string().max(16_000))
      .optional(),
    allowUnsafeHttp: z.boolean().default(false),
    autoStart: z.boolean().default(true),
  })
  .strict();

const RenameMcpInput = z
  .object({
    deploymentId: IdSchema,
    name: z.string().trim().min(1).max(80),
  })
  .strict();

const LifecycleMcpInput = z
  .object({
    deploymentId: IdSchema,
    action: z.enum(["start", "stop", "restart", "rebuild"]),
  })
  .strict();

const SetMcpEnvInput = z
  .object({
    deploymentId: IdSchema,
    set: z
      .record(z.string().regex(ENV_KEY_REGEX), z.string().max(16_000))
      .default({}),
    remove: z.array(z.string().regex(ENV_KEY_REGEX)).max(100).default([]),
  })
  .strict();

const SetToolExposureInput = z
  .object({
    deploymentId: IdSchema,
    mode: z.enum(["all", "allowlist"]),
    allowedTools: z
      .array(z.string().trim().min(1).max(256))
      .max(500)
      .default([]),
  })
  .strict();

const SetSandboxPlacementInput = z
  .object({
    deploymentId: IdSchema,
    runInAgentSandbox: z.boolean(),
  })
  .strict();

const CallMcpToolInput = z
  .object({
    deploymentId: IdSchema,
    toolName: z.string().trim().min(1).max(256),
    arguments: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();

function safeInstallCfgSummary(installCfg: unknown) {
  if (
    !installCfg ||
    typeof installCfg !== "object" ||
    Array.isArray(installCfg)
  ) {
    return null;
  }
  const cfg = installCfg as Record<string, unknown>;
  const envKeys =
    cfg.env && typeof cfg.env === "object" && !Array.isArray(cfg.env)
      ? Object.keys(cfg.env as Record<string, unknown>).sort()
      : [];
  const envelope =
    cfg.credentialEnvelope &&
    typeof cfg.credentialEnvelope === "object" &&
    !Array.isArray(cfg.credentialEnvelope)
      ? (cfg.credentialEnvelope as Record<string, unknown>)
      : null;
  const configuredEnvKeys = Array.isArray(envelope?.configuredKeys)
    ? envelope.configuredKeys.filter((k): k is string => typeof k === "string")
    : [];
  return {
    transport: typeof cfg.transport === "string" ? cfg.transport : null,
    command: typeof cfg.command === "string" ? cfg.command : null,
    url: typeof cfg.url === "string" ? cfg.url : null,
    authType: typeof cfg.authType === "string" ? cfg.authType : null,
    runInAgentSandbox: mcpRunsInAgentSandbox({ installCfg: cfg }),
    envKeys,
    configuredEnvKeys,
  };
}

function toSafeDeployment(row: {
  id: string;
  name: string | null;
  source: string | null;
  sourceRef: string | null;
  status: string;
  mcpToolExposure: string;
  mcpAllowedTools: string[];
  installCfg: Prisma.JsonValue;
  createdAt: Date;
  updatedAt: Date;
  server?: { id: string; slug: string; name: string } | null;
}) {
  return {
    id: row.id,
    name: row.name,
    source: row.source,
    sourceRef: row.sourceRef,
    status: effectiveStatus(row.id, row.status),
    toolExposure: row.mcpToolExposure,
    allowedTools: row.mcpAllowedTools,
    config: safeInstallCfgSummary(row.installCfg),
    server: row.server ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export const mcpOperations = [
  defineControlOperation({
    name: "mcp.list",
    domain: "mcp",
    description:
      "List all MCP deployments in this workspace (excluding sandbox runtime deployments). Never returns secret environment values.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: EmptyInputSchema,
    async execute({ scope }) {
      const rows = await db.deployment.findMany({
        where: {
          workspace: workspaceScopeWhere(scope),
          source: { not: "sandbox" },
        },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          name: true,
          source: true,
          sourceRef: true,
          status: true,
          mcpToolExposure: true,
          mcpAllowedTools: true,
          installCfg: true,
          createdAt: true,
          updatedAt: true,
          server: { select: { id: true, slug: true, name: true } },
        },
      });
      return { deployments: rows.map(toSafeDeployment) };
    },
  }),

  defineControlOperation({
    name: "mcp.get",
    domain: "mcp",
    description:
      "Get safe details of one MCP deployment including configured env key names (no secret values).",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: DeploymentIdInput,
    async execute({ scope }, input) {
      const row = await db.deployment.findFirst({
        where: {
          id: input.deploymentId,
          workspace: workspaceScopeWhere(scope),
          source: { not: "sandbox" },
        },
        select: {
          id: true,
          name: true,
          source: true,
          sourceRef: true,
          status: true,
          mcpToolExposure: true,
          mcpAllowedTools: true,
          installCfg: true,
          createdAt: true,
          updatedAt: true,
          server: { select: { id: true, slug: true, name: true } },
        },
      });
      if (!row) {
        throw new ControlError("not_found", "MCP deployment not found.", 404);
      }
      return { deployment: toSafeDeployment(row) };
    },
  }),

  defineControlOperation({
    name: "mcp.inspect_tools",
    domain: "mcp",
    description:
      "Inspect the live AI-exposed tools of a running MCP deployment.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: DeploymentIdInput,
    async execute({ scope }, input) {
      try {
        return await inspectAgentControlDeployment(
          scope.id,
          input.deploymentId,
        );
      } catch (error) {
        if (error instanceof AgentControlError) {
          throw new ControlError(
            error.code,
            error.message,
            error.code === "not_found" ? 404 : 503,
          );
        }
        throw error;
      }
    },
  }),

  defineControlOperation({
    name: "mcp.create",
    domain: "mcp",
    description:
      "Create one or more MCP deployments from standard MCP JSON config text, docker run command, or remote MCP URL.",
    capability: "resources",
    allowInternalAgent: true,
    schema: CreateMcpFromConfigInput,
    async execute({ scope, actorUserId }, input) {
      let entries: IntakeEntry[];
      try {
        entries = analyzeText(input.configText);
      } catch (error) {
        if (error instanceof IntakeError) {
          throw new ControlError(
            error.code,
            error.detail ?? `Invalid MCP config: ${error.code}`,
            400,
            error.issue,
          );
        }
        throw error;
      }
      const items = entries.map((entry) => ({
        id: entry.draft.id,
        name: entry.draft.name,
        values: {
          ...Object.fromEntries(
            entry.draft.fields
              .filter((f) => input.env && Object.hasOwn(input.env, f.key))
              .map((f) => [f.key, input.env?.[f.key] ?? ""]),
          ),
          ...(input.env ?? {}),
        },
        allowUnsafeHttp: input.allowUnsafeHttp,
      }));

      const result = await createIntakeDeployments(
        { ws: scope, user: { id: actorUserId } },
        entries,
        items,
      );
      if (!result.ok) {
        throw new ControlError(
          result.error,
          result.detail ?? `Failed to create MCP deployment: ${result.error}`,
          400,
        );
      }
      return result;
    },
  }),

  defineControlOperation({
    name: "mcp.rename",
    domain: "mcp",
    description: "Rename an MCP deployment.",
    capability: "resources",
    allowInternalAgent: true,
    schema: RenameMcpInput,
    async execute({ scope }, input) {
      const updated = await db.deployment.updateMany({
        where: {
          id: input.deploymentId,
          workspaceId: scope.id,
          source: { not: "sandbox" },
        },
        data: { name: input.name },
      });
      if (!updated.count) {
        throw new ControlError("not_found", "MCP deployment not found.", 404);
      }
      return {
        updated: true,
        deploymentId: input.deploymentId,
        name: input.name,
      };
    },
  }),

  defineControlOperation({
    name: "mcp.lifecycle",
    domain: "mcp",
    description: "Start, stop, restart, or rebuild an MCP deployment.",
    capability: "resources",
    allowInternalAgent: true,
    schema: LifecycleMcpInput,
    async execute({ scope, actorUserId }, input) {
      const deployment = await db.deployment.findFirst({
        where: {
          id: input.deploymentId,
          workspace: workspaceScopeWhere(scope),
          source: { not: "sandbox" },
        },
        select: { id: true, status: true },
      });
      if (!deployment) {
        throw new ControlError("not_found", "MCP deployment not found.", 404);
      }
      return runMcpDeploymentOperation(scope.id, deployment.id, async () => {
        if (input.action === "stop") {
          await stopProcess(deployment.id);
          await db.deployment.update({
            where: { id: deployment.id },
            data: { status: "stopped" },
          });
          return {
            deploymentId: deployment.id,
            action: "stop",
            status: "stopped",
          };
        }
        const resolved = await resolveMcpConnectionSpawnSpec({
          workspaceId: scope.id,
          deploymentId: deployment.id,
          rebuild: input.action === "rebuild",
        });
        const opts = {
          ...mcpProcessOptions(
            { ws: { id: scope.id }, user: { id: actorUserId } },
            deployment.id,
          ),
          redactionValues: resolved.redactionValues,
        };
        if (input.action === "start") {
          await startProcess(deployment.id, resolved.spec, opts);
        } else {
          await restartProcess(deployment.id, resolved.spec, opts);
        }
        return {
          deploymentId: deployment.id,
          action: input.action,
          status: effectiveStatus(deployment.id, "running"),
        };
      });
    },
  }),

  defineControlOperation({
    name: "mcp.set_env",
    domain: "mcp",
    description:
      "Set or remove encrypted environment variables on an MCP deployment. Secret values are sealed at rest and never returned.",
    capability: "resources",
    allowInternalAgent: true,
    schema: SetMcpEnvInput,
    async execute({ scope, actorUserId }, input) {
      const deployment = await db.deployment.findFirst({
        where: {
          id: input.deploymentId,
          workspace: workspaceScopeWhere(scope),
          source: { not: "sandbox" },
        },
        select: { id: true, installCfg: true },
      });
      if (!deployment) {
        throw new ControlError("not_found", "MCP deployment not found.", 404);
      }
      let currentEnv: Record<string, string> = {};
      try {
        currentEnv = resolveMcpEnvironment(deployment.installCfg, scope.id);
      } catch {
        currentEnv = {};
      }
      const nextEnv: Record<string, string> = { ...currentEnv, ...input.set };
      for (const key of input.remove) {
        delete nextEnv[key];
      }
      const sealed = sealMcpEnvironment(
        deployment.installCfg,
        scope.id,
        nextEnv,
      );
      await db.$transaction(async (tx) => {
        await tx.deployment.update({
          where: { id: deployment.id },
          data: { installCfg: sealed as Prisma.InputJsonValue },
        });
        await writeAudit(tx, {
          actorId: actorUserId,
          workspaceId: scope.id,
          action: "mcp.env.updated",
          targetType: "deployment",
          targetId: deployment.id,
          changes: {
            setKeys: Object.keys(input.set).sort(),
            removedKeys: [...input.remove].sort(),
          },
        });
      });
      return {
        updated: true,
        deploymentId: deployment.id,
        configuredKeys: Object.keys(nextEnv)
          .filter((k) => nextEnv[k].trim().length > 0)
          .sort(),
      };
    },
  }),

  defineControlOperation({
    name: "mcp.set_tool_exposure",
    domain: "mcp",
    description:
      "Configure which tools an MCP deployment exposes to agents ('all' or explicit 'allowlist').",
    capability: "resources",
    allowInternalAgent: true,
    schema: SetToolExposureInput,
    async execute({ scope }, input) {
      const updated = await db.deployment.updateMany({
        where: {
          id: input.deploymentId,
          workspaceId: scope.id,
          source: { not: "sandbox" },
        },
        data: {
          mcpToolExposure: input.mode,
          mcpAllowedTools:
            input.mode === "allowlist" ? [...new Set(input.allowedTools)] : [],
        },
      });
      if (!updated.count) {
        throw new ControlError("not_found", "MCP deployment not found.", 404);
      }
      return {
        updated: true,
        deploymentId: input.deploymentId,
        mode: input.mode,
        allowedTools:
          input.mode === "allowlist" ? [...new Set(input.allowedTools)] : [],
      };
    },
  }),

  defineControlOperation({
    name: "mcp.set_sandbox_placement",
    domain: "mcp",
    description:
      "Toggle whether a local MCP deployment mounts each Agent session's /workspace volume.",
    capability: "resources",
    allowInternalAgent: true,
    schema: SetSandboxPlacementInput,
    async execute({ scope }, input) {
      const deployment = await db.deployment.findFirst({
        where: {
          id: input.deploymentId,
          workspace: workspaceScopeWhere(scope),
          source: { not: "sandbox" },
        },
        select: {
          id: true,
          serverId: true,
          name: true,
          source: true,
          sourceRef: true,
          installCfg: true,
        },
      });
      if (!deployment) {
        throw new ControlError("not_found", "MCP deployment not found.", 404);
      }
      if (
        input.runInAgentSandbox &&
        !supportsAgentSandboxPlacement(deployment)
      ) {
        throw new ControlError(
          "unsupported",
          "This MCP deployment does not support running in agent sandbox placement.",
          400,
        );
      }
      const cfg =
        deployment.installCfg &&
        typeof deployment.installCfg === "object" &&
        !Array.isArray(deployment.installCfg)
          ? { ...(deployment.installCfg as Record<string, unknown>) }
          : {};
      cfg.runInAgentSandbox = input.runInAgentSandbox;
      await db.deployment.update({
        where: { id: deployment.id },
        data: { installCfg: cfg as Prisma.InputJsonValue },
      });
      return {
        updated: true,
        deploymentId: deployment.id,
        runInAgentSandbox: input.runInAgentSandbox,
      };
    },
  }),

  defineControlOperation({
    name: "mcp.call_tool",
    domain: "mcp",
    description:
      "Invoke one tool on a running MCP deployment directly for testing or automation.",
    capability: "resources",
    allowInternalAgent: true,
    destructive: true,
    schema: CallMcpToolInput,
    async execute({ scope }, input) {
      const deployment = await db.deployment.findFirst({
        where: {
          id: input.deploymentId,
          workspace: workspaceScopeWhere(scope),
          source: { not: "sandbox" },
        },
        select: {
          id: true,
          status: true,
          mcpToolExposure: true,
          mcpAllowedTools: true,
          governancePolicy: true,
        },
      });
      if (!deployment) {
        throw new ControlError("not_found", "MCP deployment not found.", 404);
      }
      if (
        !isMcpToolExposedToAi(
          mcpToolPolicyFromStored(deployment),
          input.toolName,
        )
      ) {
        throw new ControlError(
          "forbidden",
          `Tool '${input.toolName}' is not exposed by this deployment's allowlist.`,
          403,
        );
      }
      if (deployment.governancePolicy) {
        const policy = safeCompileGovernancePolicy({
          governancePolicy: deployment.governancePolicy,
        });
        const gov = evaluateToolGovernance(policy, {
          target: "tool_call",
          toolName: input.toolName,
          deploymentId: deployment.id,
          argumentsObj: input.arguments,
          entryKind: "mcp_gateway",
        });
        if (gov.action === "block" || gov.action === "ask") {
          throw new ControlError(
            gov.action === "block" ? "forbidden" : "approval_required",
            gov.reason ??
              (gov.action === "block"
                ? "Tool call blocked by deployment governance policy."
                : "Tool call requires approval under deployment governance policy."),
            403,
          );
        }
      }
      const result = await mcpRpc(deployment.id, "tools/call", {
        name: input.toolName,
        arguments: input.arguments,
      });
      return { deploymentId: deployment.id, toolName: input.toolName, result };
    },
  }),

  defineControlOperation({
    name: "mcp.delete",
    domain: "mcp",
    description:
      "Stop and permanently delete an MCP deployment from this workspace.",
    capability: "resources",
    allowInternalAgent: true,
    destructive: true,
    schema: DeploymentIdInput,
    async execute({ scope }, input) {
      const deployment = await db.deployment.findFirst({
        where: {
          id: input.deploymentId,
          workspace: workspaceScopeWhere(scope),
          source: { not: "sandbox" },
        },
        select: { id: true },
      });
      if (!deployment) {
        throw new ControlError("not_found", "MCP deployment not found.", 404);
      }
      await killProcess(deployment.id).catch(() => undefined);
      await db.deployment.deleteMany({
        where: { id: deployment.id, workspaceId: scope.id },
      });
      return { deleted: true, deploymentId: deployment.id };
    },
  }),
];
