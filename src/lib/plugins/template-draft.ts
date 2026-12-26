import type { PiPackageSnapshotV1 } from "@/lib/pi-packages/manifest";
import { agentRuntimeBuiltinTools } from "@/lib/agents/runtime-kind";
import { parseSkillFrontmatter } from "@/lib/skills/frontmatter";
import { PluginError } from "./errors";

/** Template metadata is untrusted. Only copy its display name and Markdown body. */
export function templateDraftConfig(
  snapshot: PiPackageSnapshotV1,
  path: string,
) {
  const entry = snapshot.entries.find((item) => item.path === path);
  if (
    snapshot.runtime.kind !== "pi-sdk" ||
    !snapshot.resources.templates?.includes(path) ||
    entry?.type !== "file"
  )
    throw new PluginError("not_found", "Unknown agent template.", 404);
  const content = new TextDecoder("utf-8", { fatal: true }).decode(
    Buffer.from(entry.content, "base64"),
  );
  const name =
    parseSkillFrontmatter(content).name?.trim() ||
    path.split("/").at(-1)?.replace(/\.md$/i, "");
  const systemPrompt = content
    .replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "")
    .trim();
  if (
    !name ||
    name.length > 120 ||
    !systemPrompt ||
    systemPrompt.includes("\0")
  )
    throw new PluginError("invalid_input", "Invalid agent template.");
  return {
    name,
    systemPrompt,
    contextFiles: false,
    providerId: null,
    model: null,
    maxSteps: 100,
    disabledBuiltinTools: [...agentRuntimeBuiltinTools("pi-sdk")],
    optionalBuiltinTools: [],
  };
}
