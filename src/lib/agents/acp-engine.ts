import versions from "../../../scripts/acp-versions.json";
import type { AgentRevisionConfig } from "./revision-types";
import type { ToolApprovalPolicy } from "./tool-approval-policy";

// Only a catalog ID can cross the creation boundary. Commands and arguments
// belong to the reviewed installer and are never read from a draft or revision.
export const ACP_ENGINES = [
  "omp",
  "claude-code",
  "codex",
  "antigravity",
] as const;
export type AcpEngine = (typeof ACP_ENGINES)[number];
export const ACP_ENGINE_VERSIONS: Readonly<Record<AcpEngine, string>> =
  versions;

const names: Record<AcpEngine, string> = {
  omp: "OMP",
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
};

export function isAcpEngine(value: unknown): value is AcpEngine {
  return typeof value === "string" && Object.hasOwn(names, value);
}

export function acpEngineLabel(
  engine: AcpEngine,
  version = ACP_ENGINE_VERSIONS[engine],
) {
  return `${names[engine]} (ACP ${version})`;
}

export function acpSupportsProvider(
  engine: string | null | undefined,
  format: string,
) {
  switch (engine) {
    case "omp":
      return (
        format === "openai" ||
        format === "openai-responses" ||
        format === "anthropic"
      );
    case "claude-code":
      return format === "anthropic";
    case "codex":
      return format === "openai-responses";
    case "antigravity":
      // Antigravity authenticates in the session. The platform model is auxiliary.
      return true;
    default:
      return engine == null;
  }
}

// CLI-native calls are not intercepted by Pi's per-tool hooks. Do not
// authorize a policy or an extension that the selected engine cannot enforce.
export function hasUnsupportedAcpPermissions(config: {
  toolApproval?: ToolApprovalPolicy;
  disabledBuiltinTools?: readonly string[];
  optionalBuiltinTools?: readonly string[];
  governanceRules?: readonly unknown[] | null;
  streamRules?: readonly unknown[];
  packages?: readonly unknown[];
  toolDiscoveryMode?: "eager" | "deferred";
}) {
  return Boolean(
    (config.toolApproval && config.toolApproval.mode !== "off") ||
      (config.toolApproval?.overrides &&
        Object.keys(config.toolApproval.overrides).length) ||
      config.disabledBuiltinTools?.length ||
      config.optionalBuiltinTools?.length ||
      config.governanceRules?.length ||
      config.streamRules?.length ||
      config.packages?.length ||
      config.toolDiscoveryMode === "deferred",
  );
}

export function acpEngineConfigError(config: AgentRevisionConfig) {
  if (config.runtimeKind !== "pi-sdk") return null;
  if (config.acpEngine === undefined)
    return config.acpEngineVersion === undefined ? null : "ACP_ENGINE_INVALID";
  if (!isAcpEngine(config.acpEngine)) return "ACP_ENGINE_INVALID";
  if (config.acpEngineVersion !== ACP_ENGINE_VERSIONS[config.acpEngine])
    return "ACP_ENGINE_VERSION_MISMATCH";
  return hasUnsupportedAcpPermissions(config)
    ? "ACP_PERMISSION_UNSUPPORTED"
    : null;
}

export function assertAcpEngineConfig(config: AgentRevisionConfig) {
  const error = acpEngineConfigError(config);
  if (error) throw new Error(error);
}
