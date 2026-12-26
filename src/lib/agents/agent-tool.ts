import type { Tool } from "@earendil-works/pi-ai";

export type AgentTool = Tool & {
  execute(args: Record<string, unknown>, ...rest: unknown[]): Promise<unknown>;
  toolplaneOrigin?: { deploymentId: string; originalToolName: string };
};

export type AgentToolSet = Record<string, AgentTool>;

/** A returned tool error is a known result the model can act on. */
export function isToolErrorResult(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    (("isError" in value && value.isError === true) ||
      ("error" in value && Boolean(value.error)))
  );
}

export function agentTool(input: AgentTool): AgentTool {
  return input;
}

export function jsonSchema(schema: Record<string, unknown>) {
  return schema;
}
