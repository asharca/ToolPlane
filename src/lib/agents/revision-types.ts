import type { Sandbox } from "@prisma/client";
import type { SkillBundleFile } from "@/lib/skills/bundle";
import { z } from "zod";
import { StoredStreamRulesSchema } from "./stream-rules";
import {
  AGENT_STEP_BOUNDS,
  AGENT_TASK_TIMEOUT_BOUNDS,
  AGENT_MCP_TOOL_TIMEOUT_BOUNDS,
  REASONING_LEVELS,
} from "./constants";
import { OMP_VERSION, OmpConfigSnapshotSchema } from "./omp-config";
import { ACP_ENGINES } from "./acp-engine";
import {
  SubagentPinSchema,
  NativeRoleModelSchema,
} from "./capability-contracts";
import {
  EXTERNAL_SANDBOX_ACCESS,
  MAX_EXTERNAL_SANDBOXES,
} from "@/lib/sandboxes/external";
import {
  agentOptionalBuiltinTool,
  RETIRED_OPTIONAL_BUILTIN_TOOLS,
} from "./runtime-kind";

import { ToolApprovalPolicySchema } from "./tool-approval-policy";
import { GovernanceRulesSchema } from "@/lib/governance/contract";
const reference = z.string().trim().min(1).max(240);
const references = z.array(reference).max(1_000);
export const OptionalBuiltinToolsSchema = references
  .transform((names) =>
    names.filter((name) => !RETIRED_OPTIONAL_BUILTIN_TOOLS.includes(name)),
  )
  .refine(
    (names) => names.every((name) => Boolean(agentOptionalBuiltinTool(name))),
    { message: "OPTIONAL_BUILTIN_TOOLS_INVALID" },
  );
const revisionModel = z
  .object({ providerId: reference, model: reference })
  .strict();
const checksum = z.string().regex(/^[a-f0-9]{64}$/);

// Reuse the serializable Sandbox model subset, never its arbitrary config JSON
// (which can contain connection material). Images must be immutable digests.
const sandboxDefinitionSchema = z
  .object({
    kind: z.literal("docker"),
    image: z
      .string()
      .min(1)
      .max(1_000)
      .regex(/@sha256:[a-f0-9]{64}$/),
    network: z.enum(["isolated", "none"]),
  })
  .strict() satisfies z.ZodType<Pick<Sandbox, "kind" | "image" | "network">>;

const PiEnvironmentSnapshotSchema = sandboxDefinitionSchema
  .extend({
    piVersion: z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/),
    initialSnapshot: z
      .object({
        snapshotId: reference,
        volumeName: reference,
        checksum,
      })
      .strict()
      .nullable(),
    // Historical revisions pinned sandbox limits; CPU and memory now come from
    // the instance setting when the sandbox starts.
    resourceLimits: z
      .object({
        memoryBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        cpus: z.number().finite().positive(),
        pidsLimit: z.number().int().positive(),
      })
      .strict()
      .optional(),
    credentialReferences: z
      .array(
        z
          .object({
            name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
            credentialId: reference,
            injectIntoComputer: z.boolean().optional(),
          })
          .strict(),
      )
      .max(1_000),
  })
  .strict();

const OmpEnvironmentSnapshotSchema = PiEnvironmentSnapshotSchema.omit({
  piVersion: true,
})
  .extend({ ompVersion: z.literal(OMP_VERSION) })
  .strict();

export const AgentEnvironmentSnapshotSchema = z.union([
  PiEnvironmentSnapshotSchema,
  OmpEnvironmentSnapshotSchema,
]);

const skillFileSchema = z
  .object({
    path: z.string().min(1).max(1_000),
    content: z.string().max(10_000_000),
    encoding: z.literal("base64").optional(),
  })
  .strict() satisfies z.ZodType<SkillBundleFile>;

export const AgentSkillSnapshotSchema = z
  .object({
    installedSkillId: reference,
    name: z.string().min(1).max(240),
    slug: reference,
    description: z.string().max(10_000).nullable(),
    markdown: z.string().max(1_000_000),
    files: z.array(skillFileSchema).max(1_000),
    checksum,
    userInvocable: z.boolean(),
    agentInvocable: z.boolean(),
    effort: reference,
  })
  .strict();

export type AgentEnvironmentSnapshot = z.infer<
  typeof AgentEnvironmentSnapshotSchema
>;
export type AgentSkillSnapshot = z.infer<typeof AgentSkillSnapshotSchema>;

export const AgentA2APolicySchema = z
  .object({
    schemaVersion: z.literal(1),
    targets: z
      .array(
        z
          .object({
            kind: z.enum(["local", "remote"]),
            targetId: reference,
            capabilityIds: references,
            maxCalls: z.number().int().positive(),
            maxDepth: z.number().int().positive(),
            maxConcurrent: z.number().int().positive(),
            timeoutSeconds: z.number().int().positive(),
            maxInputBytes: z.number().int().positive(),
            dataAllowance: z.literal("text_only"),
            // Authorization reservations, not measured provider/remote billing.
            budget: z
              .object({
                currency: z.string().regex(/^[A-Z]{3}$/),
                maxAuthorizedCostMicros: z
                  .number()
                  .int()
                  .positive()
                  .max(Number.MAX_SAFE_INTEGER),
                authorizedCostPerCallMicros: z
                  .number()
                  .int()
                  .positive()
                  .max(Number.MAX_SAFE_INTEGER),
              })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .max(1_000),
  })
  .strict();

export type AgentA2APolicy = z.infer<typeof AgentA2APolicySchema>;

export const SubagentModeSchema = z.enum(["platform", "native"]);
export const NativeSubagentPolicySchema = z
  .object({
    maxConcurrency: z.number().int().min(1).max(8),
    maxDepth: z.number().int().min(1).max(4),
  })
  .strict();

export const AgentAdvisorSchema = z
  .object({
    providerId: reference,
    model: reference,
    cadence: z.enum(["each_tool_batch", "final"]),
    minSeverity: z.enum(["info", "warning", "critical"]),
  })
  .strict();
export type AgentAdvisor = z.infer<typeof AgentAdvisorSchema>;

const mcpToolTimeoutSeconds = z
  .number()
  .int()
  .min(AGENT_MCP_TOOL_TIMEOUT_BOUNDS.min)
  .max(AGENT_MCP_TOOL_TIMEOUT_BOUNDS.max);

// Resource identifiers and credential references only. Runtime materialization
// resolves live grants and secrets separately; it must never persist their values.
const PiRevisionConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    runtimeKind: z.literal("pi-sdk"),
    systemPrompt: z.string().max(50_000).nullable(),
    contextFiles: z.boolean().optional(),
    providerId: reference.nullable(),
    model: reference.nullable(),
    modelProviderIds: references,
    fallbackModels: z.array(revisionModel).max(3).optional(),
    roleModels: z
      .object({
        compaction: revisionModel.optional(),
        title: revisionModel.optional(),
      })
      .strict()
      .optional(),
    reasoningEffort: z.enum(REASONING_LEVELS).optional(),
    streamRules: StoredStreamRulesSchema.optional(),
    toolApproval: ToolApprovalPolicySchema.optional(),
    // Omitted when null/empty so historical revision JSON and checksums remain unchanged.
    governanceRules: GovernanceRulesSchema.optional(),
    // Omitted when "eager" so historical revision JSON and checksums remain unchanged.
    toolDiscoveryMode: z.enum(["eager", "deferred"]).optional(),
    // No defaults: historical revision JSON and checksums remain unchanged.
    secretObfuscation: z.boolean().optional(),
    advisor: AgentAdvisorSchema.optional(),
    // No default: historical revision JSON and checksums remain unchanged.
    taskTimeoutSeconds: z
      .number()
      .int()
      .min(AGENT_TASK_TIMEOUT_BOUNDS.min)
      .max(AGENT_TASK_TIMEOUT_BOUNDS.max)
      .optional(),
    // No default: historical revision JSON and checksums remain unchanged.
    mcpToolTimeoutSeconds: mcpToolTimeoutSeconds.optional(),
    maxSteps: z
      .number()
      .int()
      .min(AGENT_STEP_BOUNDS.min)
      .max(AGENT_STEP_BOUNDS.max),
    disabledBuiltinTools: references,
    // No default: historical JSON and its checksum must remain unchanged.
    optionalBuiltinTools: OptionalBuiltinToolsSchema.optional(),
    sandboxTemplateId: reference.nullable(),
    environment: PiEnvironmentSnapshotSchema,
    // Attachment and maximum access only; live attachments narrow it at use.
    externalSandboxes: z
      .array(
        z
          .object({
            sandboxId: reference,
            access: z.enum(EXTERNAL_SANDBOX_ACCESS),
          })
          .strict(),
      )
      .max(MAX_EXTERNAL_SANDBOXES)
      .default([]),
    // Historical only: the computer now follows the live switch and publication strips it.
    computerSandboxId: reference.optional(),
    skills: z.array(AgentSkillSnapshotSchema).max(1_000),
    subagents: z.array(SubagentPinSchema).max(128).optional(),
    // Optional without defaults: parsing historical revisions must not rewrite their checksum.
    subagentMode: z.literal("platform").optional(),
    nativeSubagentPolicy: NativeSubagentPolicySchema.optional(),
    nativeRoleModels: z
      .array(
        NativeRoleModelSchema.extend({
          marketInstallId: reference,
          releaseId: reference,
          path: z.string().min(1).max(1000),
          name: reference,
        }).strict(),
      )
      .max(1000)
      .optional(),
    knowledgeBaseIds: references,
    packages: z
      .array(
        z
          .object({
            marketInstallId: reference,
            releaseId: reference,
            integrity: z.string().min(1).max(240),
          })
          .strict(),
      )
      .max(1_000),
    mcpGrants: z
      .array(
        z
          .object({
            deploymentId: reference,
            definitionChecksum: checksum,
            runtimeImageDigest: z
              .string()
              .regex(/^(?:[^\s]+@)?sha256:[a-f0-9]{64}$/)
              .nullable(),
            runtimeFilesChecksum: checksum,
            allowedToolNames: references,
            // Per-MCP override of mcpToolTimeoutSeconds; absent in history.
            toolTimeoutSeconds: mcpToolTimeoutSeconds.optional(),
          })
          .strict(),
      )
      .max(1_000),
    a2a: z
      .object({
        inboundEnabled: z.boolean(),
        outboundEnabled: z.boolean(),
        policy: AgentA2APolicySchema,
      })
      .strict(),
  })
  .strict();

export const AgentRevisionConfigSchema = z
  .discriminatedUnion("runtimeKind", [
    PiRevisionConfigSchema.extend({
      acpEngine: z.enum(ACP_ENGINES).optional(),
      acpEngineVersion: z
        .string()
        .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
        .optional(),
    }).strict(),
    PiRevisionConfigSchema.extend({
      runtimeKind: z.literal("omp"),
      subagentMode: SubagentModeSchema.optional(),
      environment: OmpEnvironmentSnapshotSchema,
      ompConfig: OmpConfigSnapshotSchema,
      ompConfigChecksum: checksum,
    }).strict(),
  ])
  .superRefine((config, ctx) => {
    if (
      config.runtimeKind === "pi-sdk" &&
      (config.acpEngine === undefined) !==
        (config.acpEngineVersion === undefined)
    )
      ctx.addIssue({
        code: "custom",
        path: ["acpEngine"],
        message: "ACP_ENGINE_INVALID",
      });
    if (
      config.computerSandboxId &&
      !config.externalSandboxes.some(
        (entry) =>
          entry.sandboxId === config.computerSandboxId &&
          entry.access === "full",
      )
    )
      ctx.addIssue({
        code: "custom",
        path: ["computerSandboxId"],
        message: "The dedicated computer requires a full-access attachment.",
      });
    for (const [index, target] of (config.fallbackModels ?? []).entries()) {
      if (!config.modelProviderIds.includes(target.providerId))
        ctx.addIssue({
          code: "custom",
          message: "AGENT_FALLBACK_MODELS_INVALID",
          path: ["fallbackModels", index, "providerId"],
        });
    }
    for (const [role, target] of Object.entries(config.roleModels ?? {})) {
      if (target && !config.modelProviderIds.includes(target.providerId))
        ctx.addIssue({
          code: "custom",
          message: "AGENT_ROLE_MODELS_INVALID",
          path: ["roleModels", role, "providerId"],
        });
    }
    if (
      config.advisor &&
      config.advisor.providerId !== config.providerId &&
      !config.modelProviderIds.includes(config.advisor.providerId)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["advisor", "providerId"],
        message: "Advisor provider must belong to this revision.",
      });
    }
    // "native" enables OMP's in-sandbox task tool alongside any platform delegation.
    if (config.subagentMode !== "native") return;
    if (!config.nativeSubagentPolicy || config.subagents?.length) {
      ctx.addIssue({
        code: "custom",
        message:
          "Native subagents require a policy and exclude pinned capability children.",
        path: ["subagentMode"],
      });
    }
  });

export type AgentRevisionConfig = z.infer<typeof AgentRevisionConfigSchema>;
