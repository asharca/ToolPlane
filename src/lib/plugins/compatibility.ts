import { satisfies } from "semver";
import { PI_SDK_VERSION } from "@/lib/agents/pi-version";
import { ACP_ENGINE_VERSIONS, ACP_ENGINES } from "@/lib/agents/acp-engine";
import { agentRuntimeBuiltinTools } from "@/lib/agents/runtime-kind";
import type { PiPackageSnapshotV1 } from "@/lib/pi-packages/manifest";

export const pluginEngines = ["pi-sdk", ...ACP_ENGINES] as const;
export type PluginEngine = (typeof pluginEngines)[number];

export type PluginTarget = {
  engine: PluginEngine | null;
  version?: string;
  arch: string;
  tools: readonly string[];
  missingMcp?: readonly string[];
};

export type PluginAgent = {
  runtimeKind: string;
  acpEngine?: unknown;
  disabledBuiltinTools?: readonly string[];
  optionalBuiltinTools?: readonly string[];
};

function engineVersion(engine: PluginEngine | null) {
  if (!engine) return undefined;
  return engine === "pi-sdk" ? PI_SDK_VERSION : ACP_ENGINE_VERSIONS[engine];
}

/** An ACP engine is a selection inside Pi. A retired runtime never becomes a target. */
export function pluginTarget(agent: PluginAgent): PluginTarget {
  const engine =
    agent.runtimeKind === "pi-sdk"
      ? (pluginEngines.find((id) => id === (agent.acpEngine ?? "pi-sdk")) ??
        null)
      : null;
  return {
    engine,
    version: engineVersion(engine),
    arch: process.arch,
    tools:
      engine === "pi-sdk"
        ? [
            ...agentRuntimeBuiltinTools("pi-sdk").filter(
              (name) => !agent.disabledBuiltinTools?.includes(name),
            ),
            ...(agent.optionalBuiltinTools ?? []),
          ]
        : [],
  };
}

export type PluginCompatibility = {
  engine: PluginEngine | null;
  status: "full" | "partial" | "unsupported";
  missing: {
    kind:
      | "engine"
      | "version"
      | "arch"
      | "extensions"
      | "tools"
      | "resources"
      | "mcp";
    detail: string;
    optional: boolean;
  }[];
};

/** The release checksum covers the entire immutable artifact. Only this projection
 * may be passed to a native loader. Tool names are dependencies, never grants. */
export function resolvePluginResources(
  snapshot: PiPackageSnapshotV1,
  target: PluginTarget,
) {
  const { engine } = target;
  const { runtime, resources, toolplane } = snapshot;
  const missing: PluginCompatibility["missing"] = [];
  const native = engine ? toolplane?.engines?.[engine] : undefined;
  const pi = engine === "pi-sdk";
  const optional = native?.optional === true;
  const common =
    resources.skills.length ||
    resources.prompts.length ||
    resources.templates?.length ||
    toolplane?.mcp.length;
  if (runtime.kind !== "pi-sdk" || !engine) {
    missing.push({ kind: "engine", detail: runtime.kind, optional: false });
  }
  if (runtime.arch !== "any" && runtime.arch !== target.arch)
    missing.push({ kind: "arch", detail: runtime.arch, optional: false });
  let enableNative = true;
  if (
    native?.version &&
    (!target.version || !satisfies(target.version, native.version))
  ) {
    missing.push({ kind: "version", detail: native.version, optional });
    enableNative = false;
  }
  if (native?.arch && native.arch !== "any" && native.arch !== target.arch) {
    missing.push({ kind: "arch", detail: native.arch, optional });
    enableNative = false;
  }
  for (const name of target.missingMcp ?? [])
    missing.push({ kind: "mcp", detail: name, optional: false });
  const tools = new Set(target.tools);
  for (const name of native?.requiredTools ?? []) {
    if (!tools.has(name)) {
      missing.push({ kind: "tools", detail: name, optional });
      enableNative = false;
    }
  }
  for (const name of native?.optionalTools ?? []) {
    if (!tools.has(name))
      missing.push({ kind: "tools", detail: name, optional: true });
  }
  if (!pi && native?.extensions?.length) {
    missing.push({
      kind: "extensions",
      detail: native.extensions.join(", "),
      optional,
    });
    enableNative = false;
  }
  const legacyNative = [
    ...resources.extensions,
    ...resources.themes,
    ...(resources.hooks ?? []),
    ...(resources.tools ?? []),
    ...(resources.commands ?? []),
  ];
  if (!pi && legacyNative.length) {
    missing.push({
      kind: "extensions",
      detail: legacyNative.join(", "),
      optional: Boolean(common || native),
    });
  }
  const extensions = pi
    ? [
        ...resources.extensions,
        ...(enableNative ? (native?.extensions ?? []) : []),
      ]
    : [];
  const themes = pi ? resources.themes : [];
  if (!common && !extensions.length && !themes.length)
    missing.push({
      kind: "resources",
      detail: Object.keys(toolplane?.engines ?? {}).join(", "),
      optional: false,
    });
  const status: PluginCompatibility["status"] = missing.some(
    (item) => !item.optional,
  )
    ? "unsupported"
    : missing.length
      ? "partial"
      : "full";
  const compatible = status !== "unsupported";
  return {
    compatibility: { engine, status, missing },
    resources: {
      skills: compatible ? resources.skills : [],
      prompts: compatible ? resources.prompts : [],
      extensions: compatible ? extensions : [],
      themes: compatible ? themes : [],
    },
    templates: compatible ? (resources.templates ?? []) : [],
    mcp: compatible ? (toolplane?.mcp ?? []) : [],
  };
}

export function pluginHostResources(
  snapshot: PiPackageSnapshotV1,
  target: PluginTarget,
) {
  const resolved = resolvePluginResources(snapshot, target);
  if (resolved.compatibility.status === "unsupported")
    throw new Error("PI_PACKAGE_UNAVAILABLE");
  return resolved.resources;
}

export function missingWorkspacePluginTools(
  snapshot: PiPackageSnapshotV1,
  deployments: readonly { tools: readonly string[] }[],
) {
  return (snapshot.toolplane?.mcp ?? []).flatMap(({ name, tools }) =>
    deployments.some((deployment) =>
      tools.every((tool) => deployment.tools.includes(tool)),
    )
      ? []
      : [`${name} (${tools.join(", ")})`],
  );
}

export function pluginCompatibilityMatrix(
  snapshot: PiPackageSnapshotV1,
  deployments: readonly { tools: readonly string[] }[],
) {
  const missingMcp = missingWorkspacePluginTools(snapshot, deployments);
  return pluginEngines.map(
    (acpEngine) =>
      resolvePluginResources(snapshot, {
        ...pluginTarget({ runtimeKind: "pi-sdk", acpEngine }),
        missingMcp,
      }).compatibility,
  );
}
