"use server";

import { workspaceScopeWhere } from "@/lib/workspace/scope";
import { actionScope } from "@/lib/workspace/action-scope";

import { logSystemEvent } from "@/lib/observability/system";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import type { InstalledSkill } from "@prisma/client";
import { createHash } from "node:crypto";
import { readZip } from "@/lib/archives/zip";
import { db } from "@/lib/db";

import { getSkillImportSettings } from "@/lib/admin/settings";

import { parseCreateSkill, isGithubUrl, slugify } from "./custom-skill";
import {
  fetchGithubSkillBundles,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_IMPORT_BYTES,
  MAX_SKILL_IMPORT_FILES,
  GithubImportError,
  encodeSkillFile,
  parseUploadedSkillBundles,
  type SkillBundleFile,
  type SkillBundle,
  type UploadedSkillBundle,
} from "./bundle";

const STARTER = `## What this skill does

Describe the capability.

## How to use it

Describe how an agent should invoke this skill.
`;

async function ownCustomSkill(installId: string, workspaceId: string) {
  return db.installedSkill.findFirst({
    where: { id: installId, workspaceId, skillId: null },
  });
}

function isUploadedFile(value: FormDataEntryValue): value is File {
  return (
    typeof value === "object" &&
    value !== null &&
    "arrayBuffer" in value &&
    "name" in value &&
    "size" in value &&
    (value.name !== "" || value.size !== 0)
  );
}

function parseFilePathList(raw: FormDataEntryValue | null): string[] {
  try {
    const parsed = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(parsed)
      ? parsed.map((value) => String(value ?? ""))
      : [];
  } catch {
    return [];
  }
}

async function readUploadedSkillFiles(
  formData: FormData,
): Promise<SkillBundleFile[]> {
  const archive = formData.get("archive");
  if (archive && isUploadedFile(archive) && archive.size > 0) {
    if (formData.getAll("folderFiles").some(isUploadedFile))
      throw new Error("invalidUpload");
    if (archive.size > MAX_SKILL_IMPORT_BYTES) throw new Error("invalidUpload");
    return readZip(Buffer.from(await archive.arrayBuffer()), {
      maxArchiveBytes: MAX_SKILL_IMPORT_BYTES,
      maxBytes: MAX_SKILL_IMPORT_BYTES,
      maxFileBytes: MAX_SKILL_FILE_BYTES,
      maxFiles: MAX_SKILL_IMPORT_FILES,
    }).map(({ path, data }) => ({ path, ...encodeSkillFile(data, path) }));
  }
  const multipartFiles = formData.getAll("folderFiles").filter(isUploadedFile);
  if (multipartFiles.length > 0) {
    if (multipartFiles.length > MAX_SKILL_IMPORT_FILES) {
      throw new Error(
        `Skill import has too many files; max ${MAX_SKILL_IMPORT_FILES}.`,
      );
    }

    const paths = parseFilePathList(formData.get("filePaths"));
    let totalBytes = 0;
    const files: SkillBundleFile[] = [];
    for (const [index, file] of multipartFiles.entries()) {
      const path = paths[index] || file.name;
      if (file.size > MAX_SKILL_FILE_BYTES)
        throw new Error(`File too large: ${path}`);
      totalBytes += file.size;
      if (totalBytes > MAX_SKILL_IMPORT_BYTES)
        throw new Error("Skill import is too large.");

      const buffer = Buffer.from(await file.arrayBuffer());
      files.push({ path, ...encodeSkillFile(buffer, path, file.type) });
    }
    return files;
  }

  const legacy = JSON.parse(String(formData.get("files") ?? "[]"));
  if (!Array.isArray(legacy)) throw new Error("Invalid files payload.");
  return legacy.map((file) => ({
    path: String(file?.path ?? ""),
    content: String(file?.content ?? ""),
    ...(file?.encoding === "base64" ? { encoding: "base64" as const } : {}),
  }));
}

function uniqueSkillSlug(name: string, used: Set<string>): string {
  const base = slugify(name);
  let candidate = base;
  for (let i = 2; used.has(candidate); i += 1) {
    candidate = `${base}-${i}`;
  }
  used.add(candidate);
  return candidate;
}

export async function createCustomSkillAction(
  _previous: SkillActionState,
  formData: FormData,
): Promise<SkillActionState> {
  const t = await getTranslations("console.skills");
  const slug = String(formData.get("workspace") ?? "");
  const ctx = await actionScope({ slug });
  if (!ctx) return { error: t("formAccessDenied") };
  let parsed: { name: string; description: string; slug: string };
  try {
    parsed = parseCreateSkill({
      name: formData.get("name"),
      description: formData.get("description") ?? "",
    });
  } catch {
    return { error: t("invalidCreateInput") };
  }
  let created: InstalledSkill;
  try {
    created = await db.installedSkill.create({
      data: {
        workspaceId: ctx.ws.id,
        skillId: null,
        source: "custom",
        name: parsed.name,
        slug: parsed.slug,
        description: parsed.description || null,
        content: STARTER,
        status: "published",
      },
    });
  } catch (error) {
    logSystemEvent("skills.create.failed", {
      error,
      workspaceId: ctx.ws.id,
      actorId: ctx.user.id,
      payloadPolicy: "forbidden",
    });
    return { error: t("formSaveFailed") };
  }
  redirect(`/app/${slug}/skills/${created.id}`);
}

export async function updateSkillContentAction(
  _previous: SkillActionState,
  formData: FormData,
): Promise<SkillActionState> {
  const t = await getTranslations("console.skills");
  const slug = String(formData.get("workspace") ?? "");
  const installId = String(formData.get("installId") ?? "");
  const ctx = await actionScope({ slug });
  if (!ctx || !(await ownCustomSkill(installId, ctx.ws.id)))
    return { error: t("formAccessDenied") };
  try {
    const changed = await db.installedSkill.updateMany({
      where: {
        id: installId,
        workspace: workspaceScopeWhere(ctx.ws),
        skillId: null,
      },
      data: {
        content: String(formData.get("content") ?? ""),
        status: "published",
      },
    });
    if (!changed.count) return { error: t("formAccessDenied") };
  } catch (error) {
    logSystemEvent("skills.content.save_failed", {
      error,
      workspaceId: ctx.ws.id,
      actorId: ctx.user.id,
      attributes: { installId },
      payloadPolicy: "forbidden",
    });
    return { error: t("formSaveFailed") };
  }
  revalidatePath(`/app/${slug}/skills/${installId}`);
  return { saved: true };
}

export async function updateSkillAttributesAction(formData: FormData) {
  const slug = String(formData.get("workspace") ?? "");
  const installId = String(formData.get("installId") ?? "");
  const ctx = await actionScope({ slug });
  if (!ctx || !(await ownCustomSkill(installId, ctx.ws.id))) return;
  const data: {
    description?: string | null;
    userInvocable: boolean;
    agentInvocable: boolean;
    effort: string;
    status: string;
  } = {
    userInvocable: formData.get("userInvocable") === "on",
    agentInvocable: formData.get("agentInvocable") === "on",
    effort: String(formData.get("effort") ?? "default"),
    status: "published",
  };
  const descriptionChanged = formData.has("description");
  if (descriptionChanged) {
    data.description = String(formData.get("description") ?? "") || null;
  }
  const changed = await db.installedSkill.updateMany({
    where: {
      id: installId,
      workspace: workspaceScopeWhere(ctx.ws),
      skillId: null,
    },
    data,
  });
  if (!changed.count) return;
  revalidatePath(`/app/${slug}/skills/${installId}`);
}

export async function deleteCustomSkillAction(formData: FormData) {
  const slug = String(formData.get("workspace") ?? "");
  const installId = String(formData.get("installId") ?? "");
  const ctx = await actionScope({ slug });
  if (!ctx || !(await ownCustomSkill(installId, ctx.ws.id))) return;
  await db.installedSkill.deleteMany({
    where: { id: installId, workspaceId: ctx.ws.id },
  });
  redirect(`/app/${slug}/skills`);
}

export type SkillActionState = {
  error?: string;
  saved?: boolean;
  sourceDigest?: string;
  preview?: Array<{
    rootPath: string | null;
    name: string;
    description: string | null;
    fileCount: number;
  }>;
};

async function bundleDigest(
  bundles: Array<UploadedSkillBundle | SkillBundle>,
  formData: FormData,
): Promise<string> {
  const hash = createHash("sha256").update(JSON.stringify(bundles));
  const archive = formData.get("archive");
  if (archive && isUploadedFile(archive))
    hash.update(Buffer.from(await archive.arrayBuffer()));
  return hash.digest("hex");
}

async function selectBundles<T extends UploadedSkillBundle | SkillBundle>(
  bundles: T[],
  formData: FormData,
): Promise<T[]> {
  const digest = String(formData.get("sourceDigest") ?? "");
  const selecting = formData.get("selectionMode") === "explicit";
  const archive = formData.get("archive");
  if (selecting || (archive && isUploadedFile(archive) && archive.size > 0)) {
    if (!digest || digest !== (await bundleDigest(bundles, formData)))
      throw new Error("importSourceChanged");
  }
  if (!selecting) return bundles;
  const roots = formData.getAll("roots").map(String);
  if (!roots.length) throw new Error("importSelectRoots");
  const selected = bundles.filter((bundle) =>
    roots.includes(
      "rootPath" in bundle ? (bundle.rootPath ?? "") : bundle.source.path,
    ),
  );
  if (selected.length !== new Set(roots).size)
    throw new Error("importSourceChanged");
  return selected;
}

function logSkillImportFailure(
  eventName: string,
  error: unknown,
  ctx: { ws: { id: string }; user: { id: string } },
) {
  // The existing upload/bundle validators use plain Errors for expected input failures.
  if (
    error instanceof SyntaxError ||
    (error instanceof Error &&
      (/^(?:invalidUpload|importSourceChanged|importSelectRoots|Invalid files payload\.|Invalid or unsafe ZIP archive\.|Format must be |File too large: |Skill (?:bundle|import) (?:is too large\.|has too many)|Skill folder is empty\.|SKILL\.md (?:not found|must be a text file\.|is too large\.)|GitHub repository tree is too large\.)/.test(
        error.message,
      ) ||
        ("code" in error &&
          typeof error.code === "string" &&
          /^Z_/.test(error.code))))
  )
    return;
  logSystemEvent(eventName, {
    error,
    workspaceId: ctx.ws.id,
    actorId: ctx.user.id,
    payloadPolicy: "forbidden",
  });
}

function githubFailureKey(error: unknown): string {
  if (error instanceof GithubImportError)
    return {
      notFound: "githubNotFound",
      rateLimited: "githubRateLimited",
      noSkill: "githubNoSkill",
    }[error.reason];
  // `fetch` rejects with these when GitHub cannot be reached at all.
  if (
    error instanceof Error &&
    (error.name === "TypeError" || error.name === "TimeoutError")
  )
    return "githubUnreachable";
  return "githubImportFailed";
}

export async function previewSkillUploadAction(
  _previous: SkillActionState,
  formData: FormData,
): Promise<SkillActionState> {
  const t = await getTranslations("console.skills");
  const ctx = await actionScope({
    slug: String(formData.get("workspace") ?? ""),
  });
  if (!ctx) return { error: t("formAccessDenied") };
  if (formData.get("repo") && !isGithubUrl(String(formData.get("repo"))))
    return { error: t("githubInvalidUrl") };
  try {
    const { maxSkills } = await getSkillImportSettings();
    const bundles = formData.get("repo")
      ? await fetchGithubSkillBundles(String(formData.get("repo")), maxSkills)
      : parseUploadedSkillBundles(
          await readUploadedSkillFiles(formData),
          String(formData.get("name") ?? ""),
          maxSkills,
        );
    const sourceDigest = await bundleDigest(bundles, formData);
    return {
      sourceDigest,
      preview: bundles.map((bundle) => ({
        rootPath: "rootPath" in bundle ? bundle.rootPath : bundle.source.path,
        name: bundle.name,
        description: bundle.description,
        fileCount: bundle.files.length + 1,
      })),
    };
  } catch (error) {
    logSkillImportFailure("skills.import.preview_failed", error, ctx);
    return {
      error: t(
        formData.get("repo") ? githubFailureKey(error) : "invalidUpload",
      ),
    };
  }
}

export async function importSkillFromGithubAction(
  _previous: SkillActionState,
  formData: FormData,
): Promise<SkillActionState> {
  const t = await getTranslations("console.skills");
  const slug = String(formData.get("workspace") ?? "");
  const repo = String(formData.get("repo") ?? "").trim();
  const ctx = await actionScope({ slug });
  if (!ctx) return { error: t("formAccessDenied") };
  if (!isGithubUrl(repo)) return { error: t("githubInvalidUrl") };
  let bundles: SkillBundle[];
  try {
    const { maxSkills } = await getSkillImportSettings();
    bundles = await selectBundles(
      await fetchGithubSkillBundles(repo, maxSkills),
      formData,
    );
  } catch (error) {
    logSkillImportFailure("skills.github.import_failed", error, ctx);
    const key =
      error instanceof Error &&
      ["importSourceChanged", "importSelectRoots"].includes(error.message)
        ? error.message
        : githubFailureKey(error);
    return { error: t(key) };
  }
  const existing = await db.installedSkill.findMany({
    where: { workspaceId: ctx.ws.id },
    select: { slug: true, skill: { select: { slug: true } } },
  });
  const usedSlugs = new Set(
    existing
      .map((skill) => skill.slug || skill.skill?.slug || null)
      .filter((value): value is string => Boolean(value)),
  );
  let created: InstalledSkill[];
  try {
    created = await db.$transaction(
      bundles.map((bundle) =>
        db.installedSkill.create({
          data: {
            workspaceId: ctx.ws.id,
            skillId: null,
            source: "github",
            sourceRef: bundle.source.normalized,
            name: bundle.name,
            slug: uniqueSkillSlug(bundle.name, usedSlugs),
            description: bundle.description,
            content: bundle.content,
            files: bundle.files.length ? bundle.files : undefined,
            status: "published",
          },
        }),
      ),
    );
  } catch (error) {
    logSystemEvent("skills.github.save_failed", {
      error,
      workspaceId: ctx.ws.id,
      actorId: ctx.user.id,
      payloadPolicy: "forbidden",
    });
    return { error: t("formSaveFailed") };
  }
  revalidatePath(`/app/${slug}/skills`);
  if (created.length === 1) redirect(`/app/${slug}/skills/${created[0].id}`);
  redirect(
    `/app/${slug}/skills?imported=${encodeURIComponent(created.map((skill) => skill.id).join(","))}`,
  );
}

export async function uploadSkillFolderAction(
  _previous: SkillActionState,
  formData: FormData,
): Promise<SkillActionState> {
  const t = await getTranslations("console.skills");
  const slug = String(formData.get("workspace") ?? "");
  const name = String(formData.get("name") ?? "").trim();
  const ctx = await actionScope({ slug });
  if (!ctx) return { error: t("formAccessDenied") };
  let bundles: UploadedSkillBundle[];
  try {
    const files = await readUploadedSkillFiles(formData);
    const { maxSkills } = await getSkillImportSettings();
    bundles = await selectBundles(
      parseUploadedSkillBundles(files, name, maxSkills),
      formData,
    );
  } catch (error) {
    logSkillImportFailure("skills.upload.import_failed", error, ctx);
    const key =
      error instanceof Error &&
      ["importSourceChanged", "importSelectRoots"].includes(error.message)
        ? error.message
        : "invalidUpload";
    return { error: t(key) };
  }
  let created: InstalledSkill[];
  try {
    const existing = await db.installedSkill.findMany({
      where: { workspaceId: ctx.ws.id },
      select: { slug: true, skill: { select: { slug: true } } },
    });
    const usedSlugs = new Set(
      existing
        .map((skill) => skill.slug || skill.skill?.slug || null)
        .filter((value): value is string => Boolean(value)),
    );

    created = await db.$transaction(
      bundles.map((bundle) => {
        const nm = bundles.length === 1 && name ? name : bundle.name;
        return db.installedSkill.create({
          data: {
            workspaceId: ctx.ws.id,
            skillId: null,
            source: "upload",
            sourceRef: bundle.rootPath,
            name: nm,
            slug: uniqueSkillSlug(nm, usedSlugs),
            description: bundle.description,
            content: bundle.content,
            files: bundle.files.length ? bundle.files : undefined,
            status: "published",
          },
        });
      }),
    );
  } catch (error) {
    logSystemEvent("skills.upload.save_failed", {
      error,
      workspaceId: ctx.ws.id,
      actorId: ctx.user.id,
      payloadPolicy: "forbidden",
    });
    return { error: t("formSaveFailed") };
  }
  revalidatePath(`/app/${slug}/skills`);
  redirect(
    `/app/${slug}/skills?imported=${encodeURIComponent(created.map((skill) => skill.id).join(","))}`,
  );
}
