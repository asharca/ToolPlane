export const AGENT_ENDPOINT_RUNTIME_MANAGED_BY = "agent-endpoint-runtime";

export function isAgentEndpointRuntimeSandboxConfig(value: unknown): boolean {
  return Boolean(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      (value as { managedBy?: unknown }).managedBy ===
        AGENT_ENDPOINT_RUNTIME_MANAGED_BY,
  );
}
