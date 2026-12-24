import "server-only";
import { db } from "@/lib/db";
import { slugify } from "./custom-skill";

/**
 * A skill's slug is the name agents know it by (generated SKILL.md `name`), so
 * it must be unique in the workspace: Pi keeps only one skill per name.
 */
export async function skillSlugAllocator(
  workspaceId: string,
): Promise<(name: string) => string> {
  const existing = await db.installedSkill.findMany({
    where: { workspaceId },
    select: { slug: true, skill: { select: { slug: true } } },
  });
  const used = new Set(existing.map((s) => s.slug || s.skill?.slug));
  return (name) => {
    const base = slugify(name);
    let candidate = base;
    for (let i = 2; used.has(candidate); i += 1) candidate = `${base}-${i}`;
    used.add(candidate);
    return candidate;
  };
}
