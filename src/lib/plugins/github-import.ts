import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import { PI_SDK_VERSION } from "@/lib/agents/pi-version";
import {
  piPackageEnginesSchema,
  type PiPackageSnapshotV1,
} from "@/lib/pi-packages/manifest";
import { scanMarketArtifact } from "@/lib/pi-packages/secret-scan";
import { safeSkillFilePath } from "@/lib/skills/bundle";
import { resolveOmpPluginResources } from "../../../scripts/omp-plugin-resources.mjs";
import {
  GithubRegistryError,
  nativePluginManifests,
  parseJsonFile,
} from "./github";

type GithubFile = { path: string; data: Buffer; executable?: boolean };
const paths = z.union([z.string(), z.array(z.string()).max(128)]).optional();
const nativeMetadata = z
  .object({
    name: z.string().min(1).max(240),
    version: z.string().optional(),
    description: z.string().optional(),
    displayName: z.string().optional(),
    keywords: z.array(z.string()).optional(),
    interface: z
      .object({
        displayName: z.string().optional(),
        shortDescription: z.string().optional(),
      })
      .optional(),
    $schema: z.string().optional(),
    engines: z
      .object({ "claude-code": z.string().optional() })
      .strict()
      .optional(),
    author: z.unknown().optional(),
    homepage: z.unknown().optional(),
    repository: z.unknown().optional(),
    license: z.unknown().optional(),
    logo: z.unknown().optional(),
    icon: z.unknown().optional(),
    suggestedPrompts: z.unknown().optional(),
    metadata: z.unknown().optional(),
    defaultEnabled: z.boolean().optional(),
    disabled: z.boolean().optional(),
    documentationUrl: z.string().optional(),
    supportUrl: z.string().optional(),
    privacyPolicyUrl: z.string().optional(),
    termsOfServiceUrl: z.string().optional(),
    skills: paths,
    agents: paths,
    commands: paths,
  })
  .strict();
const ompResources = z
  .object({
    extensions: paths,
    skills: paths,
    prompts: paths,
    commands: paths,
    subagents: paths,
  })
  .strict();

function relativePath(raw: string) {
  if (raw === "." || raw === "./") return "";
  const path = raw.replace(/^\.\//, "").replace(/\/$/, "");
  if (safeSkillFilePath(path) !== path)
    throw new GithubRegistryError("github_path_invalid");
  return path;
}

function rejectUnmappedCapabilities(
  raw: Record<string, unknown>,
  files: Map<string, GithubFile>,
) {
  if (
    raw.hooks !== undefined ||
    files.has("hooks/hooks.json") ||
    files.has("hooks.json")
  )
    throw new GithubRegistryError("plugin_hooks_unsupported");
  if (
    raw.mcpServers !== undefined ||
    raw.apps !== undefined ||
    [".mcp.json", "mcp_config.json", "mcp.json", ".app.json"].some((name) =>
      files.has(name),
    )
  )
    throw new GithubRegistryError("plugin_mcp_unsupported");
  if (
    raw.dependencies !== undefined ||
    raw.requiredTools !== undefined ||
    raw.requires !== undefined
  )
    throw new GithubRegistryError("plugin_dependency_unsupported");
  for (const path of files.keys()) {
    if (
      /^(?:rules|sidecars|themes|monitors|workflows|output-styles|com\.google\.antigravity)\/|^(?:\.lsp|\.dap|settings)\.json$/.test(
        path,
      )
    )
      throw new GithubRegistryError("plugin_capability_unsupported");
  }
}

// Only an explicitly declared directory or a format's conventional root may
// contribute resources. A skill's scripts and references stay in the snapshot.
function markdownResources(
  files: Map<string, GithubFile>,
  declared: z.infer<typeof paths>,
  defaults: string[],
  skill = false,
) {
  const result = new Set<string>();
  const roots =
    declared === undefined
      ? []
      : Array.isArray(declared)
        ? declared
        : [declared];
  function add(raw: string, required: boolean) {
    const path = relativePath(raw);
    const prefix = path ? `${path}/` : "";
    let matched = false;
    for (const name of files.keys()) {
      if (!name.startsWith(prefix) && name !== path) continue;
      const child = name.slice(prefix.length);
      if (skill ? !/^(?:[^/]+\/)?SKILL\.md$/.test(child) : !/\.md$/i.test(name))
        continue;
      result.add(`package/${name}`);
      matched = true;
    }
    if (required && !matched)
      throw new GithubRegistryError("plugin_resource_missing");
  }
  for (const root of defaults) add(root, false);
  for (const root of roots) add(root, true);
  return [...result].sort();
}

/** Inspect verified Git files before any normalization, including inactive code and metadata. */
export function inspectGithubPlugin(
  files: GithubFile[],
  digest: string,
  token?: string,
) {
  if (
    files.some(
      ({ path, data }) =>
        (token && (path.includes(token) || data.includes(token))) ||
        scanMarketArtifact(path, data.toString("utf8")).status === "blocked",
    )
  )
    throw new GithubRegistryError("resource_secrets_detected");
  const byPath = new Map(files.map((file) => [file.path, file]));
  const pkgFile = byPath.get("package.json");
  const pkg = pkgFile
    ? z.record(z.string(), z.unknown()).safeParse(parseJsonFile(pkgFile.data))
        .data
    : undefined;
  if (pkgFile && !pkg) throw new GithubRegistryError("plugin_package_invalid");
  const descriptors = Object.entries(nativePluginManifests).filter(([path]) =>
    byPath.has(path),
  );
  if (!descriptors.length && pkg?.omp === undefined) {
    if (!pkg) throw new GithubRegistryError("plugin_package_missing");
    const toolplane = z
      .object({
        engines: z.unknown().optional(),
        templates: z.unknown().optional(),
        mcp: z.unknown().optional(),
      })
      .safeParse(pkg.toolplane).data;
    if (
      toolplane?.engines !== undefined &&
      !piPackageEnginesSchema.safeParse(toolplane.engines).success
    )
      throw new GithubRegistryError("plugin_native_invalid");
    if (
      !pkg.pi &&
      !toolplane?.engines &&
      !toolplane?.templates &&
      !toolplane?.mcp &&
      !files.some(
        ({ path }) =>
          /^(?:extensions|skills|prompts|themes)\//.test(path) ||
          /^index\.[jt]s$/.test(path),
      )
    )
      throw new GithubRegistryError("plugin_format_unknown");
    return { metadata: pkg, native: undefined };
  }
  if (
    descriptors.length > 1 ||
    pkg?.pi !== undefined ||
    pkg?.toolplane !== undefined ||
    (pkg?.omp !== undefined &&
      descriptors.length &&
      descriptors[0][1] !== "omp")
  )
    throw new GithubRegistryError("plugin_native_conflict");
  const [manifestPath, engine] = descriptors[0] ?? ["package.json", "omp"];
  const descriptor = byPath.get(manifestPath);
  if (!descriptor) throw new GithubRegistryError("plugin_native_invalid");
  const raw =
    manifestPath === "package.json"
      ? {
          name: pkg?.name,
          version: pkg?.version,
          description: pkg?.description,
          displayName: pkg?.displayName,
          keywords: pkg?.keywords,
        }
      : z
          .record(z.string(), z.unknown())
          .safeParse(parseJsonFile(descriptor.data)).data;
  if (!raw) throw new GithubRegistryError("plugin_native_invalid");
  const omp =
    pkg?.omp === undefined
      ? {}
      : z.record(z.string(), z.unknown()).safeParse(pkg.omp).data;
  if (!omp) throw new GithubRegistryError("plugin_native_invalid");
  rejectUnmappedCapabilities(
    manifestPath === "package.json" ? omp : raw,
    byPath,
  );
  if (
    [pkg?.dependencies, pkg?.optionalDependencies].some(
      (dependencies) =>
        dependencies !== undefined &&
        (!dependencies ||
          typeof dependencies !== "object" ||
          Object.keys(dependencies).length),
    )
  )
    throw new GithubRegistryError("plugin_dependency_unsupported");
  const parsed = nativeMetadata.safeParse(raw);
  const declaration = ompResources.safeParse(omp);
  if (!parsed.success || !declaration.success) {
    const issues = parsed.error?.issues ?? declaration.error?.issues;
    throw new GithubRegistryError(
      issues?.some((issue) => issue.code === "unrecognized_keys")
        ? "plugin_capability_unsupported"
        : "plugin_native_invalid",
    );
  }
  const info = parsed.data;
  if (
    manifestPath === "plugin.json" &&
    info.$schema &&
    info.$schema !== "https://antigravity.google/schemas/v1/plugin.json"
  )
    throw new GithubRegistryError("plugin_format_unknown");
  const declared = declaration.data;
  let extensions: string[] = [];
  if (declared.extensions) {
    for (const path of [declared.extensions].flat()) relativePath(path);
    try {
      extensions = resolveOmpPluginResources(
        {
          path: "/package",
          manifest: { omp: { extensions: declared.extensions } },
        },
        files.map((file) => ({
          path: file.path,
          content: file.path.endsWith("/package.json")
            ? file.data.toString("utf8")
            : "",
        })),
      ).extensions.map((path: string) => `package/${path}`);
    } catch {
      throw new GithubRegistryError("plugin_resource_missing");
    }
  }
  const peers = z
    .object({ "@oh-my-pi/pi-coding-agent": z.string().optional() })
    .strict()
    .optional()
    .safeParse(pkg?.peerDependencies);
  if (!peers.success || (peers.data && engine !== "omp"))
    throw new GithubRegistryError("plugin_dependency_unsupported");
  if (
    (info.engines && engine !== "claude-code") ||
    (info.commands && (engine === "codex" || engine === "antigravity")) ||
    (info.agents && engine === "codex")
  )
    throw new GithubRegistryError("plugin_capability_unsupported");
  const peer = peers.data?.["@oh-my-pi/pi-coding-agent"];
  const version = peer && peer !== "*" ? peer : info.engines?.["claude-code"];
  const engines = piPackageEnginesSchema.safeParse({
    [engine]: {
      ...(version !== undefined ? { version } : {}),
      ...(extensions.length ? { extensions } : {}),
    },
  });
  if (!engines.success) throw new GithubRegistryError("plugin_native_invalid");
  const commands = declared.commands ?? info.commands;
  const agents = declared.subagents ?? info.agents;
  const resources = {
    extensions: [],
    themes: [],
    skills: markdownResources(
      byPath,
      declared.skills ?? info.skills,
      engine === "codex" && info.skills ? [] : ["skills"],
      true,
    ),
    prompts: [
      ...markdownResources(
        byPath,
        commands,
        commands || engine === "codex" || engine === "antigravity"
          ? []
          : ["commands"],
      ),
      ...markdownResources(byPath, declared.prompts, []),
    ],
    templates: markdownResources(
      byPath,
      agents,
      agents || engine === "codex" ? [] : ["agents"],
    ),
  };
  if (
    !extensions.length &&
    !Object.values(resources).some((entries) => entries.length)
  )
    throw new GithubRegistryError("plugin_resource_missing");
  return {
    metadata: {
      name: info.name,
      version: info.version ?? `0.0.0-native-${digest.slice(0, 16)}`,
      displayName: info.displayName ?? info.interface?.displayName,
      description: info.description ?? info.interface?.shortDescription,
      keywords: info.keywords,
    },
    engines: engines.data,
    native: resources,
  };
}

/** Native intake never invokes a package manager or imports repository code. */
export function nativeGithubSnapshot(
  input: {
    repository: string;
    commit: string;
    path: string;
    files: GithubFile[];
  },
  metadata: { name: string; version: string },
  resources: PiPackageSnapshotV1["resources"],
  engines: z.infer<typeof piPackageEnginesSchema>,
): PiPackageSnapshotV1 {
  const arch = process.arch;
  if (arch !== "x64" && arch !== "arm64")
    throw new GithubRegistryError("plugin_capability_unsupported");
  const url = `https://github.com/${input.repository}.git`;
  return {
    name: metadata.name,
    version: metadata.version,
    source: {
      kind: "git",
      requested: `${url}#${input.commit}`,
      url,
      commit: input.commit,
      ...(input.path ? { path: input.path } : {}),
    },
    root: "package",
    runtime: {
      kind: "pi-sdk",
      piVersion: PI_SDK_VERSION,
      nodeMajor: 26,
      platform: "linux",
      arch,
    },
    resources,
    toolplane: { schemaVersion: 1, mcp: [], engines },
    entries: input.files.map(({ path, executable, data }) => {
      if (path.endsWith(".node") || data.toString("latin1", 0, 4) === "\x7fELF")
        throw new GithubRegistryError("plugin_capability_unsupported");
      return {
        type: "file",
        path: `package/${path}`,
        contentEncoding: "base64",
        executable: executable ?? false,
        content: data.toString("base64"),
        sha256: createHash("sha256").update(data).digest("hex"),
      };
    }),
  };
}
