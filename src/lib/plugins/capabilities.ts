import { createHash } from "node:crypto";
import { type PluginTarget, resolvePluginResources } from "./compatibility";
import { z } from "zod";
import type { PiPackageManifestV1 } from "@/lib/pi-packages/manifest";

export type PluginCapabilities = {
  mcp: { key: string; tools: string[] }[];
  codeDigest: string;
  changes?: Record<string, string>;
};

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

export function computePluginCapabilities(
  manifest: PiPackageManifestV1,
  target?: PluginTarget,
): PluginCapabilities {
  const snapshot = manifest.package;
  const { toolplane, resources } = snapshot;
  const projection = target && resolvePluginResources(snapshot, target);
  const selected = new Set(projection?.resources.extensions);
  const native = new Set([
    ...resources.extensions,
    ...Object.values(toolplane?.engines ?? {}).flatMap(
      (item) => item.extensions ?? [],
    ),
  ]);
  const changes: Record<string, string> = {};
  function fingerprint(label: string, value: unknown) {
    changes[label] = createHash("sha256")
      .update(canonicalJson(value))
      .digest("hex");
  }
  for (const entry of snapshot.entries) {
    if (entry.type === "directory") continue;
    if (entry.type === "symlink") {
      fingerprint(entry.path, entry.target);
      continue;
    }
    // Skills and prompts may contain arbitrary scripts, binaries or config. Only
    // non-executable Markdown without a shebang is documentation.
    if (
      !entry.executable &&
      /\.md$/i.test(entry.path) &&
      !resources.templates?.includes(entry.path) &&
      !Buffer.from(entry.content.slice(0, 4), "base64")
        .toString()
        .startsWith("#!")
    )
      continue;
    if (projection && !selected.size && native.has(entry.path)) continue;
    let digest = entry.sha256;
    if (entry.path === `${snapshot.root}/package.json`) {
      const pkg = JSON.parse(
        Buffer.from(entry.content, "base64").toString("utf8"),
      );
      delete pkg.version;
      if (pkg.toolplane && typeof pkg.toolplane === "object") {
        delete pkg.toolplane.mcp;
        delete pkg.toolplane.engines;
      }
      digest = createHash("sha256").update(canonicalJson(pkg)).digest("hex");
    }
    fingerprint(entry.path, [digest, entry.executable]);
  }
  for (const variable of toolplane?.env ?? [])
    fingerprint(`env/${variable.name}`, variable);
  for (const proxy of toolplane?.httpProxies ?? [])
    fingerprint(`proxy/${proxy.key}`, proxy);
  for (const [name, value] of Object.entries(toolplane?.config ?? {}))
    fingerprint(`config/${name}`, value);
  fingerprint("runtime", {
    runtime: snapshot.runtime,
    engine: target?.engine ?? null,
    requirements: target?.engine
      ? (toolplane?.engines?.[target.engine] ?? null)
      : (toolplane?.engines ?? {}),
  });
  fingerprint(
    "extensions",
    projection?.resources.extensions ?? resources.extensions,
  );
  fingerprint("hooks", resources.hooks ?? []);
  fingerprint("tools", resources.tools ?? []);
  fingerprint("commands", resources.commands ?? []);
  fingerprint("features", toolplane?.enabledFeatures ?? null);
  fingerprint("roles", toolplane?.nativeRoleModels ?? {});
  return {
    mcp: (snapshot.toolplane?.mcp ?? [])
      .map(({ key, tools }) => ({ key, tools: [...new Set(tools)].sort() }))
      .sort((a, b) => a.key.localeCompare(b.key)),
    codeDigest: createHash("sha256")
      .update(canonicalJson(changes))
      .digest("hex"),
    changes,
  };
}

const capabilitiesSchema = z
  .object({
    mcp: z.array(
      z
        .object({ key: z.string().min(1), tools: z.array(z.string().min(1)) })
        .strict(),
    ),
    codeDigest: z.string().regex(/^[a-f0-9]{64}$/),
    changes: z
      .record(z.string(), z.string().regex(/^[a-f0-9]{64}$/))
      .optional(),
  })
  .strict();

export function readCapabilities(
  releaseSummary: unknown,
): PluginCapabilities | null {
  const parsed = z
    .object({ capabilities: capabilitiesSchema })
    .safeParse(releaseSummary);
  return parsed.success ? parsed.data.capabilities : null;
}

export function changedPluginScopes(
  from: PluginCapabilities,
  to: PluginCapabilities,
) {
  const keys = new Set([
    ...Object.keys(from.changes ?? {}),
    ...Object.keys(to.changes ?? {}),
  ]);
  return [...keys]
    .filter((key) => from.changes?.[key] !== to.changes?.[key])
    .sort();
}

export function requiresReview(
  from: PluginCapabilities | null,
  to: PluginCapabilities | null,
): boolean {
  if (!from || !to) return true;
  if (from.codeDigest !== to.codeDigest) return true;
  const previous = new Map(
    from.mcp.map(({ key, tools }) => [key, new Set(tools)]),
  );
  return to.mcp.some(
    ({ key, tools }) =>
      !previous.has(key) || tools.some((tool) => !previous.get(key)?.has(tool)),
  );
}
