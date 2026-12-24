import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PI_SDK_VERSION } from "@/lib/agents/pi-version";
import {
  parsePiPackageReleaseManifest,
  type PiPackageManifestV1,
  scanPiPackageReleaseManifest,
} from "@/lib/pi-packages/manifest";
import type { MarketSecretScan } from "@/lib/pi-packages/secret-scan";
import {
  type PiPackageEnvRequirement,
  type PiPackageHttpProxy,
  supportsPlatformPreset,
} from "@/lib/plugins/env-schema";

export const OFFICIAL_PLUGIN_REGISTRY_REPOSITORY =
  "asharca/toolplane-official-plugins";

export const OFFICIAL_PLUGIN_PACK_IDS = [
  "github-ops",
  "postgres-readonly",
  "docs-researcher",
  "modalplane-cli",
] as const;

export type OfficialPluginPackId = (typeof OFFICIAL_PLUGIN_PACK_IDS)[number];

export type OfficialPluginPackDescriptor = {
  id: OfficialPluginPackId;
  slug: OfficialPluginPackId;
  name: string;
  summary: string;
  tags: string[];
  packageName: string;
  version: string;
  supportsPlatformPreset: boolean;
  requiredEnv: string[];
  mcpRequirements: Array<{ key: string; name: string; tools: string[] }>;
  relativeDirectory: string;
};

type PackPackageJson = {
  name: string;
  version: string;
  displayName?: string;
  description?: string;
  keywords?: string[];
  pi?: { skills?: string[] };
  toolplane?: {
    schemaVersion: 1;
    mcp: Array<{ key: string; name: string; tools: string[] }>;
    env?: PiPackageEnvRequirement[];
    httpProxies?: PiPackageHttpProxy[];
  };
};

type PackListingJson = {
  name: string;
  summary: string;
  tags?: string[];
};

const OFFICIAL_PLUGINS_ROOT = join(process.cwd(), "packages/official-plugins");
const PLACEHOLDER_PIN_COMMIT = "0000000000000000000000000000000000000000";

function readPackJson<T>(packId: OfficialPluginPackId, file: string): T {
  const fullPath = join(OFFICIAL_PLUGINS_ROOT, packId, file);
  return JSON.parse(readFileSync(fullPath, "utf8")) as T;
}

function fileEntry(
  manifestPath: string,
  contentText: string,
  executable = false,
) {
  const bytes = Buffer.from(contentText, "utf8");
  return {
    type: "file" as const,
    path: manifestPath,
    contentEncoding: "base64" as const,
    content: bytes.toString("base64"),
    executable,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

export function listOfficialPluginPackDescriptors(): OfficialPluginPackDescriptor[] {
  return OFFICIAL_PLUGIN_PACK_IDS.map((id) => {
    const pkg = readPackJson<PackPackageJson>(id, "package.json");
    const meta = readPackJson<PackListingJson>(id, "toolplane.plugin.json");
    return {
      id,
      slug: id,
      name: meta.name || pkg.displayName || pkg.name,
      summary: meta.summary || pkg.description || "",
      tags: meta.tags ?? pkg.keywords ?? [],
      packageName: pkg.name,
      version: pkg.version,
      supportsPlatformPreset: supportsPlatformPreset(pkg.toolplane),
      requiredEnv: (pkg.toolplane?.env ?? [])
        .filter((item) => item.required !== false)
        .map((item) => item.name),
      mcpRequirements: pkg.toolplane?.mcp ?? [],
      relativeDirectory: `packages/official-plugins/${id}`,
    };
  });
}

export function getOfficialPluginPackDescriptor(
  id: OfficialPluginPackId,
): OfficialPluginPackDescriptor {
  const found = listOfficialPluginPackDescriptors().find(
    (pack) => pack.id === id,
  );
  if (!found) {
    throw new Error(`Unknown official plugin pack: ${id}`);
  }
  return found;
}

/**
 * Builds and validates a `pi-package` manifest template from a curated pack
 * directory. Note: Catalog publication still happens exclusively via
 * `GithubResourceRegistry` fixed-commit sync (never via direct publish bypass).
 */
export function buildOfficialPluginPackManifest(
  packId: OfficialPluginPackId,
  options: {
    repository?: string;
    commit?: string;
  } = {},
): {
  manifest: PiPackageManifestV1;
  scan: MarketSecretScan;
} {
  const repository = options.repository ?? OFFICIAL_PLUGIN_REGISTRY_REPOSITORY;
  const commit = options.commit ?? PLACEHOLDER_PIN_COMMIT;
  const dir = join(OFFICIAL_PLUGINS_ROOT, packId);
  const pkgRaw = readFileSync(join(dir, "package.json"), "utf8");
  const pkg = JSON.parse(pkgRaw) as PackPackageJson;
  const meta = readPackJson<PackListingJson>(packId, "toolplane.plugin.json");
  const skillFilePath = join(dir, "skills", packId, "SKILL.md");
  if (!existsSync(skillFilePath)) {
    throw new Error(`Missing SKILL.md for official pack ${packId}`);
  }
  const skillRaw = readFileSync(skillFilePath, "utf8");

  const repoUrl = `https://github.com/${repository}.git`;
  const skillPackageDir = `package/skills/${packId}`;
  const rawManifest = {
    schemaVersion: 1,
    kind: "pi-package",
    listing: {
      slug: packId,
      name: meta.name || pkg.displayName || pkg.name,
      summary: meta.summary || pkg.description || null,
      iconUrl: null,
      tags: meta.tags ?? pkg.keywords ?? [],
      author: repository.split("/")[0] || "toolplane",
    },
    package: {
      source: {
        kind: "git",
        requested: `${repoUrl}#${commit}`,
        url: repoUrl,
        commit,
        path: packId,
      },
      name: pkg.name,
      version: pkg.version,
      runtime: {
        kind: "pi-sdk",
        piVersion: PI_SDK_VERSION,
        nodeMajor: 26,
        platform: "any",
        arch: "any",
      },
      root: "package",
      resources: {
        extensions: [],
        skills: [skillPackageDir],
        prompts: [],
        themes: [],
      },
      entries: [
        fileEntry("package/package.json", pkgRaw),
        fileEntry(`${skillPackageDir}/SKILL.md`, skillRaw),
      ],
      ...(pkg.toolplane ? { toolplane: pkg.toolplane } : {}),
    },
  };

  const manifest = parsePiPackageReleaseManifest(rawManifest);
  const scan = scanPiPackageReleaseManifest(manifest);
  if (scan.status === "blocked") {
    throw new Error(`Official plugin pack ${packId} failed secret scan`);
  }
  return { manifest, scan };
}

export function validateAllOfficialPluginPacks(): Array<{
  id: OfficialPluginPackId;
  manifest: PiPackageManifestV1;
  scan: MarketSecretScan;
}> {
  const registryIndex = JSON.parse(
    readFileSync(join(OFFICIAL_PLUGINS_ROOT, "registry.json"), "utf8"),
  ) as {
    schemaVersion: number;
    plugins: Array<{ id: string; path: string }>;
  };
  if (registryIndex.schemaVersion !== 3) {
    throw new Error("Official plugin registry.json must use schemaVersion 3");
  }
  for (const id of OFFICIAL_PLUGIN_PACK_IDS) {
    if (!registryIndex.plugins.some((entry) => entry.id === id)) {
      throw new Error(`Official plugin registry.json is missing ${id}`);
    }
  }
  return OFFICIAL_PLUGIN_PACK_IDS.map((id) => ({
    id,
    ...buildOfficialPluginPackManifest(id),
  }));
}
