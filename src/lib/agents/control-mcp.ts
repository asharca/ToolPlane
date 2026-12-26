import "server-only";
import type { WorkspaceScope } from "@/lib/workspace/scope";
import { z } from "zod";
import { AGENT_CONTROL_RUNTIME_KINDS } from "./runtime-kind";
import { ACP_ENGINES } from "./acp-engine";
import { AGENT_STEP_BOUNDS } from "@/lib/agents/constants";
import {
  EXTERNAL_SANDBOX_ACCESS,
  MAX_EXTERNAL_SANDBOXES,
} from "@/lib/sandboxes/external";
import {
  AgentControlError,
  createAgentFromControl,
  getAgentControlAgent,
  inspectAgentControlDeployment,
  listAgentControlAgents,
  listAgentControlResources,
  sendAgentControlMessage,
} from "@/lib/agents/control-service";

const Id = z.string().trim().min(1).max(128);
const IdList = z
  .array(Id)
  .max(100)
  .transform((ids) => [...new Set(ids)]);
const EmptyArguments = z.object({}).strict();
const AgentIdArguments = z.object({ agentId: Id }).strict();
const DeploymentIdArguments = z.object({ deploymentId: Id }).strict();
const SendMessageArguments = z
  .object({
    agentId: Id,
    message: z.string().trim().min(1).max(20_000),
    conversationId: Id.optional(),
  })
  .strict();
const CreateAgentArguments = z
  .object({
    name: z.string().trim().min(1).max(60),
    runtime: z.enum(AGENT_CONTROL_RUNTIME_KINDS),
    acpEngine: z.enum(ACP_ENGINES).optional(),
    systemPrompt: z.string().trim().max(100_000).nullable().optional(),
    providerId: Id.nullable().optional(),
    model: z.string().trim().min(1).max(240).nullable().optional(),
    maxSteps: z
      .number()
      .int()
      .min(AGENT_STEP_BOUNDS.min)
      .max(AGENT_STEP_BOUNDS.max)
      .default(AGENT_STEP_BOUNDS.default),
    deploymentIds: IdList.default([]),
    installedSkillIds: IdList.default([]),
    toolkitIds: IdList.default([]),
    externalSandboxes: z
      .array(
        z
          .object({
            sandboxId: Id,
            access: z.enum(EXTERNAL_SANDBOX_ACCESS).default("read"),
          })
          .strict(),
      )
      .max(MAX_EXTERNAL_SANDBOXES)
      .default([])
      .refine(
        (entries) =>
          new Set(entries.map((entry) => entry.sandboxId)).size ===
          entries.length,
        "Duplicate sandboxId.",
      ),
  })
  .strict()
  .superRefine((input, ctx) => {
    if (input.model && !input.providerId) {
      ctx.addIssue({
        code: "custom",
        path: ["model"],
        message: "A model requires providerId.",
      });
    }
  });

export const AGENT_CONTROL_MCP_TOOLS = [
  {
    name: "list_agent_resources",
    description:
      "List safe, workspace-owned model providers, MCP deployments, skills, toolkits, and attachable external sandboxes. Call this before create_agent to discover valid IDs. Secrets are never returned.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  {
    name: "inspect_mcp_deployment",
    description:
      "Inspect the AI-exposed tools of one running MCP deployment before attaching it to an agent.",
    inputSchema: {
      type: "object",
      properties: {
        deploymentId: {
          type: "string",
          description: "Workspace MCP deployment ID.",
        },
      },
      required: ["deploymentId"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  {
    name: "list_agents",
    description:
      "List agents in this workspace, including configuration readiness and resource counts.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  {
    name: "get_agent",
    description:
      "Get one agent's safe configuration, bindings, runtime state, and console path. Provider API keys and runtime environment values are never returned.",
    inputSchema: {
      type: "object",
      properties: {
        agentId: { type: "string", description: "Workspace agent ID." },
      },
      required: ["agentId"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    },
  },
  {
    name: "create_agent",
    description:
      "Create a native Pi SDK Agent draft atomically from existing workspace resources. Each Agent receives its own fixed sandbox; externalSandboxes optionally attaches VM, SSH, connector or standalone Docker sandboxes (access read, write, or full including shell). Use providerId/model/systemPrompt to configure its model. Execution requires explicit revision publication after configuration. This call is non-idempotent; after an uncertain timeout, call list_agents before retrying.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1, maxLength: 60 },
        runtime: { type: "string", enum: [...AGENT_CONTROL_RUNTIME_KINDS] },
        acpEngine: {
          type: "string",
          enum: [...ACP_ENGINES],
          description:
            "Optional, creation-only ACP engine. Omit for Pi SDK. Requires Agent management permission.",
        },
        systemPrompt: { type: ["string", "null"], maxLength: 100000 },
        providerId: {
          type: ["string", "null"],
          description: "Pi model provider ID.",
        },
        model: { type: ["string", "null"], description: "Pi model ID." },
        maxSteps: {
          type: "integer",
          minimum: AGENT_STEP_BOUNDS.min,
          maximum: AGENT_STEP_BOUNDS.max,
          default: AGENT_STEP_BOUNDS.default,
        },
        deploymentIds: {
          type: "array",
          items: { type: "string" },
          maxItems: 100,
        },
        installedSkillIds: {
          type: "array",
          items: { type: "string" },
          maxItems: 100,
        },
        toolkitIds: { type: "array", items: { type: "string" }, maxItems: 100 },
        externalSandboxes: {
          type: "array",
          maxItems: MAX_EXTERNAL_SANDBOXES,
          items: {
            type: "object",
            properties: {
              sandboxId: { type: "string" },
              access: {
                type: "string",
                enum: [...EXTERNAL_SANDBOX_ACCESS],
                default: "read",
              },
            },
            required: ["sandboxId"],
            additionalProperties: false,
          },
        },
      },
      required: ["name", "runtime"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "send_message_to_agent",
    description:
      "Run an existing agent and persist the exchange. Omit conversationId to start a conversation; pass the returned conversationId to continue it.",
    inputSchema: {
      type: "object",
      properties: {
        agentId: { type: "string", description: "Workspace agent ID." },
        message: { type: "string", minLength: 1, maxLength: 20000 },
        conversationId: {
          type: "string",
          description: "Optional conversation ID returned by a prior call.",
        },
      },
      required: ["agentId", "message"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      // The agent may invoke attached tools with side effects, so clients
      // should treat messaging as potentially destructive.
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
] as const;

function validationMessage(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`)
    .join("; ");
}

function parseArguments<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new AgentControlError(
      "invalid_arguments",
      validationMessage(parsed.error),
    );
  }
  return parsed.data;
}

export function isAgentControlTool(name: string): boolean {
  return AGENT_CONTROL_MCP_TOOLS.some((tool) => tool.name === name);
}

export async function executeAgentControlTool(
  scope: WorkspaceScope,
  name: string,
  rawArguments: unknown,
) {
  switch (name) {
    case "list_agent_resources":
      parseArguments(EmptyArguments, rawArguments);
      return listAgentControlResources(scope.id);
    case "inspect_mcp_deployment": {
      const input = parseArguments(DeploymentIdArguments, rawArguments);
      return inspectAgentControlDeployment(scope.id, input.deploymentId);
    }
    case "list_agents":
      parseArguments(EmptyArguments, rawArguments);
      return listAgentControlAgents(scope.id);
    case "get_agent": {
      const input = parseArguments(AgentIdArguments, rawArguments);
      return getAgentControlAgent(scope.id, scope.slug, input.agentId);
    }
    case "create_agent": {
      const input = parseArguments(CreateAgentArguments, rawArguments);
      return createAgentFromControl(scope, input);
    }
    case "send_message_to_agent": {
      const input = parseArguments(SendMessageArguments, rawArguments);
      return sendAgentControlMessage(scope, input);
    }
    default:
      throw new AgentControlError("not_found", `Unknown tool: ${name}`);
  }
}
