import "server-only";
import { z } from "zod";
import { db } from "@/lib/db";
import { workspaceScopeWhere } from "@/lib/workspace/scope";
import { listPlugins, PluginError } from "@/lib/plugins/catalog";
import {
  addPlugin,
  pluginMcpBindingsSchema,
  removePlugin,
  updatePlugin,
} from "@/lib/plugins/installs";
import {
  pluginAddEnvConfigSchema,
  pluginEnvUpdateSchema,
  updatePluginEnvConfig,
} from "@/lib/plugins/env-store";
import {
  createPluginSource,
  deletePluginSource,
  GithubRegistryError,
  listPluginSources,
  syncPluginSource,
} from "@/lib/plugins/sources";
import { frontmatterDescriptionUpdate } from "@/lib/skills/frontmatter";
import { parseCreateSkill } from "@/lib/skills/custom-skill";
import { fetchGithubSkillBundles } from "@/lib/skills/bundle";
import { skillSlugAllocator } from "@/lib/skills/slug";
import {
  ControlError,
  defineControlOperation,
  EmptyInputSchema,
  IdSchema,
} from "../types";

const CreatePluginSourceInput = z
  .object({
    name: z.string().trim().min(1).max(120),
    repository: z.string().trim().min(1).max(300),
    branch: z.string().trim().min(1).max(120).default("main"),
    visibility: z.enum(["public", "private"]).default("public"),
    token: z.string().trim().max(4096).optional(),
  })
  .strict();

const SourceIdInput = z.object({ sourceId: IdSchema }).strict();

const ListPluginsCatalogInput = z
  .object({
    sourceId: IdSchema.optional(),
    query: z.string().trim().max(200).optional(),
    installedOnly: z.boolean().optional(),
  })
  .strict();

const InstallPluginInput = z
  .object({
    listingId: IdSchema,
    mcpBindings: pluginMcpBindingsSchema.optional(),
    envConfig: pluginAddEnvConfigSchema.optional(),
  })
  .strict();

const PluginInstallIdInput = z.object({ installId: IdSchema }).strict();

const UpdatePluginEnvInput = z
  .object({
    installId: IdSchema,
    env: pluginEnvUpdateSchema,
  })
  .strict();

const SkillIdInput = z.object({ installId: IdSchema }).strict();

const CreateSkillInput = z
  .object({
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(500).default(""),
    content: z.string().max(200_000).optional(),
    userInvocable: z.boolean().default(true),
    agentInvocable: z.boolean().default(true),
  })
  .strict();

const UpdateSkillInput = z
  .object({
    installId: IdSchema,
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    content: z.string().max(200_000).optional(),
    userInvocable: z.boolean().optional(),
    agentInvocable: z.boolean().optional(),
    effort: z.enum(["default", "low", "medium", "high"]).optional(),
  })
  .strict();

const ImportSkillGithubInput = z
  .object({
    source: z.string().trim().min(1).max(500),
  })
  .strict();

function mapPluginError(error: unknown): never {
  if (error instanceof ControlError) throw error;
  if (error instanceof PluginError) {
    throw new ControlError(error.code, error.message, error.status);
  }
  if (error instanceof GithubRegistryError) {
    throw new ControlError(error.code, error.message, 400);
  }
  throw error;
}

const DEFAULT_SKILL_CONTENT = `## What this skill does

Describe instructions and workflows here.
`;

export const pluginAndSkillOperations = [
  defineControlOperation({
    name: "plugins.sources.list",
    domain: "plugins",
    description: "List GitHub plugin sources configured for this workspace.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: EmptyInputSchema,
    async execute({ scope }) {
      return { sources: await listPluginSources(scope) };
    },
  }),

  defineControlOperation({
    name: "plugins.sources.create",
    domain: "plugins",
    description:
      "Register a new GitHub repository as a workspace plugin source.",
    capability: "plugins",
    allowInternalAgent: true,
    schema: CreatePluginSourceInput,
    async execute({ scope }, input) {
      try {
        return { source: await createPluginSource(scope, input) };
      } catch (error) {
        mapPluginError(error);
      }
    },
  }),

  defineControlOperation({
    name: "plugins.sources.sync",
    domain: "plugins",
    description: "Sync a GitHub plugin source to index its latest commit.",
    capability: "plugins",
    allowInternalAgent: true,
    schema: SourceIdInput,
    async execute({ scope }, input) {
      try {
        return await syncPluginSource(scope, input.sourceId);
      } catch (error) {
        mapPluginError(error);
      }
    },
  }),

  defineControlOperation({
    name: "plugins.sources.delete",
    domain: "plugins",
    description: "Delete a workspace GitHub plugin source.",
    capability: "plugins",
    allowInternalAgent: true,
    destructive: true,
    schema: SourceIdInput,
    async execute({ scope }, input) {
      try {
        await deletePluginSource(scope, input.sourceId);
        return { deleted: true, sourceId: input.sourceId };
      } catch (error) {
        mapPluginError(error);
      }
    },
  }),

  defineControlOperation({
    name: "plugins.catalog.list",
    domain: "plugins",
    description:
      "Browse available or installed plugins in the workspace plugin center.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: ListPluginsCatalogInput,
    async execute({ scope }, input) {
      try {
        return await listPlugins(scope, input);
      } catch (error) {
        mapPluginError(error);
      }
    },
  }),

  defineControlOperation({
    name: "plugins.installs.list",
    domain: "plugins",
    description: "List active plugin installations in this workspace.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: EmptyInputSchema,
    async execute({ scope }) {
      const installs = await db.marketInstall.findMany({
        where: { targetWorkspaceId: scope.id, status: "active" },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          status: true,
          createdAt: true,
          listing: { select: { id: true, slug: true, name: true, kind: true } },
          currentRelease: { select: { id: true, version: true } },
        },
      });
      return { installs };
    },
  }),

  defineControlOperation({
    name: "plugins.installs.install",
    domain: "plugins",
    description: "Install a plugin listing into this workspace.",
    capability: "plugins",
    allowInternalAgent: true,
    schema: InstallPluginInput,
    async execute({ scope }, input) {
      try {
        return await addPlugin(
          scope,
          input.listingId,
          input.mcpBindings,
          input.envConfig,
        );
      } catch (error) {
        mapPluginError(error);
      }
    },
  }),

  defineControlOperation({
    name: "plugins.installs.update",
    domain: "plugins",
    description: "Update an installed plugin to its latest indexed release.",
    capability: "plugins",
    allowInternalAgent: true,
    schema: z
      .object({
        installId: IdSchema,
        targetReleaseId: IdSchema.optional(),
      })
      .strict(),
    async execute({ scope }, input) {
      try {
        let targetReleaseId = input.targetReleaseId;
        if (!targetReleaseId) {
          const install = await db.marketInstall.findFirst({
            where: { id: input.installId, targetWorkspaceId: scope.id },
            select: {
              listing: {
                select: {
                  releases: {
                    orderBy: { createdAt: "desc" },
                    take: 1,
                    select: { id: true },
                  },
                },
              },
            },
          });
          targetReleaseId = install?.listing.releases[0]?.id;
          if (!targetReleaseId) {
            throw new ControlError(
              "not_found",
              "Plugin installation or target release not found.",
              404,
            );
          }
        }
        return await updatePlugin(scope, input.installId, targetReleaseId);
      } catch (error) {
        mapPluginError(error);
      }
    },
  }),

  defineControlOperation({
    name: "plugins.installs.set_env",
    domain: "plugins",
    description:
      "Configure encrypted environment variables for an installed plugin.",
    capability: "plugins",
    allowInternalAgent: true,
    schema: UpdatePluginEnvInput,
    async execute({ scope }, input) {
      try {
        return await updatePluginEnvConfig(scope, input.installId, input.env);
      } catch (error) {
        mapPluginError(error);
      }
    },
  }),

  defineControlOperation({
    name: "plugins.installs.remove",
    domain: "plugins",
    description: "Uninstall a plugin from this workspace.",
    capability: "plugins",
    allowInternalAgent: true,
    destructive: true,
    schema: PluginInstallIdInput,
    async execute({ scope }, input) {
      try {
        await removePlugin(scope, input.installId);
        return { removed: true, installId: input.installId };
      } catch (error) {
        mapPluginError(error);
      }
    },
  }),

  defineControlOperation({
    name: "skills.list",
    domain: "skills",
    description: "List all installed and custom skills in this workspace.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: EmptyInputSchema,
    async execute({ scope }) {
      const rows = await db.installedSkill.findMany({
        where: { workspace: workspaceScopeWhere(scope) },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          source: true,
          sourceRef: true,
          status: true,
          userInvocable: true,
          agentInvocable: true,
          effort: true,
          createdAt: true,
          skill: {
            select: { id: true, name: true, slug: true, description: true },
          },
        },
      });
      return {
        skills: rows.map((row) => ({
          id: row.id,
          name: row.name ?? row.skill?.name ?? "Untitled skill",
          slug: row.slug ?? row.skill?.slug ?? null,
          description: row.description ?? row.skill?.description ?? null,
          source: row.source ?? "catalog",
          sourceRef: row.sourceRef,
          status: row.status,
          userInvocable: row.userInvocable,
          agentInvocable: row.agentInvocable,
          effort: row.effort,
          createdAt: row.createdAt,
        })),
      };
    },
  }),

  defineControlOperation({
    name: "skills.get",
    domain: "skills",
    description:
      "Get one installed skill including its markdown instructions content.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: SkillIdInput,
    async execute({ scope }, input) {
      const row = await db.installedSkill.findFirst({
        where: {
          id: input.installId,
          workspace: workspaceScopeWhere(scope),
        },
        select: {
          id: true,
          name: true,
          slug: true,
          description: true,
          content: true,
          source: true,
          sourceRef: true,
          status: true,
          userInvocable: true,
          agentInvocable: true,
          effort: true,
          createdAt: true,
          skill: {
            select: { id: true, name: true, slug: true, description: true },
          },
        },
      });
      if (!row) {
        throw new ControlError("not_found", "Skill not found.", 404);
      }
      return { skill: row };
    },
  }),

  defineControlOperation({
    name: "skills.create",
    domain: "skills",
    description: "Create a custom workspace skill with markdown content.",
    capability: "resources",
    allowInternalAgent: true,
    schema: CreateSkillInput,
    async execute({ scope }, input) {
      let parsed: { name: string; description: string };
      try {
        parsed = parseCreateSkill({
          name: input.name,
          description: input.description,
        });
      } catch {
        throw new ControlError(
          "invalid_arguments",
          "Invalid skill name or description.",
          400,
        );
      }
      const created = await db.installedSkill.create({
        data: {
          workspaceId: scope.id,
          skillId: null,
          source: "custom",
          name: parsed.name,
          slug: (await skillSlugAllocator(scope.id))(parsed.name),
          description: parsed.description || null,
          content: input.content ?? DEFAULT_SKILL_CONTENT,
          status: "published",
          userInvocable: input.userInvocable,
          agentInvocable: input.agentInvocable,
        },
      });
      return { created: true, skill: created };
    },
  }),

  defineControlOperation({
    name: "skills.update",
    domain: "skills",
    description:
      "Update a custom workspace skill's metadata, content, or invocation flags.",
    capability: "resources",
    allowInternalAgent: true,
    schema: UpdateSkillInput,
    async execute({ scope }, input) {
      const existing = await db.installedSkill.findFirst({
        where: {
          id: input.installId,
          workspace: workspaceScopeWhere(scope),
        },
        select: { id: true, skillId: true },
      });
      if (!existing) {
        throw new ControlError("not_found", "Skill not found.", 404);
      }
      if (existing.skillId !== null && input.content !== undefined) {
        throw new ControlError(
          "forbidden",
          "Catalog skills are read-only; only custom skills can edit content.",
          400,
        );
      }
      const updated = await db.installedSkill.update({
        where: { id: existing.id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.content !== undefined
            ? {
                content: input.content,
                ...frontmatterDescriptionUpdate(input.content),
              }
            : {}),
          ...(input.description !== undefined
            ? { description: input.description }
            : {}),
          ...(input.userInvocable !== undefined
            ? { userInvocable: input.userInvocable }
            : {}),
          ...(input.agentInvocable !== undefined
            ? { agentInvocable: input.agentInvocable }
            : {}),
          ...(input.effort !== undefined ? { effort: input.effort } : {}),
        },
      });
      return { updated: true, skill: updated };
    },
  }),

  defineControlOperation({
    name: "skills.import_github",
    domain: "skills",
    description: "Import one or more skills from a GitHub repository path/URL.",
    capability: "resources",
    allowInternalAgent: true,
    schema: ImportSkillGithubInput,
    async execute({ scope }, input) {
      const bundles = await fetchGithubSkillBundles(input.source);
      const nextSlug = await skillSlugAllocator(scope.id);
      const created = [];
      for (const bundle of bundles) {
        const row = await db.installedSkill.create({
          data: {
            workspaceId: scope.id,
            skillId: null,
            source: "github",
            sourceRef: bundle.source.normalized,
            name: bundle.name,
            slug: nextSlug(bundle.name),
            description: bundle.description,
            content: bundle.content,
            files: bundle.files.length ? bundle.files : undefined,
            status: "published",
          },
          select: { id: true, name: true, slug: true, sourceRef: true },
        });
        created.push(row);
      }
      return { imported: created.length, skills: created };
    },
  }),

  defineControlOperation({
    name: "skills.delete",
    domain: "skills",
    description: "Delete or uninstall a skill from this workspace.",
    capability: "resources",
    allowInternalAgent: true,
    destructive: true,
    schema: SkillIdInput,
    async execute({ scope }, input) {
      const deleted = await db.installedSkill.deleteMany({
        where: { id: input.installId, workspaceId: scope.id },
      });
      if (!deleted.count) {
        throw new ControlError("not_found", "Skill not found.", 404);
      }
      return { deleted: true, installId: input.installId };
    },
  }),
];
