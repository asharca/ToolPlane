import { z } from "zod";

export const CONTROL_DOMAINS = [
  "workspace",
  "agents",
  "providers",
  "mcp",
  "plugins",
  "skills",
  "sandboxes",
  "knowledge",
  "assistants",
  "logs",
] as const;

export type ControlDomain = (typeof CONTROL_DOMAINS)[number];

export const WORKSPACE_CONTROL_TOOL_NAME = "workspace_control";

export const WorkspaceControlToolInputSchema = z
  .object({
    mode: z
      .enum(["catalog", "execute"])
      .describe(
        "Use 'catalog' to discover available control actions and input schemas; use 'execute' to run an action.",
      ),
    domain: z
      .enum(CONTROL_DOMAINS)
      .optional()
      .describe("Optional domain filter when mode='catalog'."),
    action: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .optional()
      .describe(
        "Action name (e.g. 'agents.create', 'agents.revisions.publish') when mode='execute'.",
      ),
    input: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        "Action input object matching the action's inputSchema when mode='execute'.",
      ),
  })
  .strict();

export type WorkspaceControlToolInput = z.infer<
  typeof WorkspaceControlToolInputSchema
>;
