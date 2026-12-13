import "server-only";
import { z } from "zod";
import { db } from "@/lib/db";
import { listAgentControlResources } from "@/lib/agents/control-service";
import { workspaceScopeWhere } from "@/lib/workspace/scope";
import {
  inviteWorkspaceMember,
  removeWorkspaceMember,
  renameWorkspace,
  revokeWorkspaceInvitation,
  setWorkspaceMemberRole,
  WorkspaceManagementError,
} from "@/lib/workspace/management";
import { writeAudit } from "@/lib/observability/audit";
import {
  ControlError,
  defineControlOperation,
  EmptyInputSchema,
  IdSchema,
} from "../types";

const WorkspaceUpdateInput = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    defaultModelProviderId: IdSchema.nullable().optional(),
    defaultModel: z.string().trim().min(1).max(200).nullable().optional(),
    titleModelProviderId: IdSchema.nullable().optional(),
    titleModel: z.string().trim().min(1).max(200).nullable().optional(),
    modelRetryAttempts: z.number().int().min(0).max(10).optional(),
  })
  .strict();

const InviteMemberInput = z
  .object({
    email: z.string().trim().email().max(254),
    recipientId: IdSchema.nullable().optional(),
  })
  .strict();

const SetMemberRoleInput = z
  .object({
    memberId: IdSchema,
    role: z.enum(["admin", "member"]),
  })
  .strict();

const RemoveMemberInput = z
  .object({
    memberId: IdSchema,
  })
  .strict();

const RevokeInvitationInput = z
  .object({
    invitationId: IdSchema,
  })
  .strict();

function mapManagementError(error: unknown): never {
  if (error instanceof WorkspaceManagementError) {
    throw new ControlError("workspace_error", error.message, 400);
  }
  throw error;
}

export const workspaceOperations = [
  defineControlOperation({
    name: "workspace.get",
    domain: "workspace",
    description:
      "Get workspace details, default model preferences, retry policy, and resource counts.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: EmptyInputSchema,
    async execute({ scope }) {
      const workspace = await db.workspace.findFirst({
        where: workspaceScopeWhere(scope),
        select: {
          id: true,
          slug: true,
          name: true,
          status: true,
          defaultModelProviderId: true,
          defaultModel: true,
          titleModelProviderId: true,
          titleModel: true,
          modelRetryAttempts: true,
          createdAt: true,
          updatedAt: true,
          _count: {
            select: {
              agents: true,
              modelProviders: true,
              deployments: true,
              installedSkills: true,
              sandboxes: true,
              knowledgeBases: true,
              chatAssistants: true,
              members: true,
              marketInstalls: true,
            },
          },
        },
      });
      if (!workspace) {
        throw new ControlError("not_found", "Workspace not found.", 404);
      }
      return workspace;
    },
  }),

  defineControlOperation({
    name: "workspace.resources",
    domain: "workspace",
    description:
      "List all safe, attachable workspace resources (providers, MCP deployments, skills, toolkits, external sandboxes, knowledge bases, and installed Pi packages). Never returns secrets.",
    capability: "read",
    allowInternalAgent: true,
    readOnly: true,
    schema: EmptyInputSchema,
    async execute({ scope }) {
      const [base, knowledgeBases, piPackages] = await Promise.all([
        listAgentControlResources(scope.id),
        db.knowledgeBase.findMany({
          where: { workspaceId: scope.id },
          orderBy: { updatedAt: "desc" },
          select: {
            id: true,
            name: true,
            providerId: true,
            embeddingModel: true,
            _count: { select: { documents: true } },
          },
        }),
        db.marketInstall.findMany({
          where: { targetWorkspaceId: scope.id, status: "active" },
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            listing: {
              select: { id: true, slug: true, name: true, kind: true },
            },
            currentRelease: { select: { id: true, version: true } },
          },
        }),
      ]);
      return {
        ...base,
        knowledgeBases: knowledgeBases.map((kb) => ({
          id: kb.id,
          name: kb.name,
          providerId: kb.providerId,
          embeddingModel: kb.embeddingModel,
          documentCount: kb._count.documents,
        })),
        piPackages: piPackages.map((install) => ({
          marketInstallId: install.id,
          listingId: install.listing.id,
          slug: install.listing.slug,
          name: install.listing.name,
          kind: install.listing.kind,
          releaseId: install.currentRelease.id,
          version: install.currentRelease.version,
        })),
      };
    },
  }),

  defineControlOperation({
    name: "workspace.update",
    domain: "workspace",
    description:
      "Update workspace name (owner only for external callers), default/title model preference, or model retry attempts.",
    capability: "resources",
    allowInternalAgent: true,
    schema: WorkspaceUpdateInput,
    async execute({ caller, scope, actorUserId }, input) {
      if (input.name !== undefined) {
        if (caller.kind === "agent-runtime") {
          throw new ControlError(
            "forbidden",
            "Internal agents cannot rename the workspace.",
            403,
          );
        }
        try {
          await renameWorkspace(actorUserId, scope.slug, input.name);
        } catch (error) {
          mapManagementError(error);
        }
      }

      const data: {
        defaultModelProviderId?: string | null;
        defaultModel?: string | null;
        titleModelProviderId?: string | null;
        titleModel?: string | null;
        modelRetryAttempts?: number;
      } = {};

      if (input.defaultModelProviderId !== undefined) {
        if (input.defaultModelProviderId !== null) {
          const provider = await db.modelProvider.findFirst({
            where: {
              id: input.defaultModelProviderId,
              workspaceId: scope.id,
            },
            select: { id: true },
          });
          if (!provider) {
            throw new ControlError(
              "invalid_arguments",
              "defaultModelProviderId does not belong to this workspace.",
              400,
            );
          }
        }
        data.defaultModelProviderId = input.defaultModelProviderId;
      }
      if (input.defaultModel !== undefined) {
        data.defaultModel = input.defaultModel;
      }
      if (input.titleModelProviderId !== undefined) {
        if (input.titleModelProviderId !== null) {
          const provider = await db.modelProvider.findFirst({
            where: {
              id: input.titleModelProviderId,
              workspaceId: scope.id,
            },
            select: { id: true },
          });
          if (!provider) {
            throw new ControlError(
              "invalid_arguments",
              "titleModelProviderId does not belong to this workspace.",
              400,
            );
          }
        }
        data.titleModelProviderId = input.titleModelProviderId;
      }
      if (input.titleModel !== undefined) {
        data.titleModel = input.titleModel;
      }
      if (input.modelRetryAttempts !== undefined) {
        data.modelRetryAttempts = input.modelRetryAttempts;
      }

      if (Object.keys(data).length > 0) {
        await db.$transaction(async (tx) => {
          await tx.workspace.update({
            where: { id: scope.id },
            data,
          });
          await writeAudit(tx, {
            actorId: actorUserId,
            workspaceId: scope.id,
            action: "workspace.settings.updated",
            targetType: "workspace",
            targetId: scope.id,
            changes: data,
          });
        });
      }

      return db.workspace.findFirst({
        where: workspaceScopeWhere(scope),
        select: {
          id: true,
          slug: true,
          name: true,
          defaultModelProviderId: true,
          defaultModel: true,
          titleModelProviderId: true,
          titleModel: true,
          modelRetryAttempts: true,
        },
      });
    },
  }),

  defineControlOperation({
    name: "workspace.members.list",
    domain: "workspace",
    description: "List workspace members and pending invitations.",
    capability: "read",
    allowInternalAgent: false,
    readOnly: true,
    schema: EmptyInputSchema,
    async execute({ scope }) {
      const [members, invitations] = await Promise.all([
        db.membership.findMany({
          where: { workspaceId: scope.id },
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            userId: true,
            role: true,
            createdAt: true,
            user: { select: { id: true, email: true, name: true } },
          },
        }),
        db.workspaceInvitation.findMany({
          where: {
            workspaceId: scope.id,
            expiresAt: { gt: new Date() },
          },
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            email: true,
            expiresAt: true,
            createdAt: true,
          },
        }),
      ]);
      return { members, invitations };
    },
  }),

  defineControlOperation({
    name: "workspace.members.invite",
    domain: "workspace",
    description:
      "Invite a user to this workspace by email (workspace owner only).",
    capability: "resources",
    allowInternalAgent: false,
    schema: InviteMemberInput,
    async execute({ scope, actorUserId }, input) {
      try {
        const invitePath = await inviteWorkspaceMember(
          actorUserId,
          scope.slug,
          {
            email: input.email,
            recipientId: input.recipientId ?? null,
          },
        );
        return { invited: true, invitePath };
      } catch (error) {
        mapManagementError(error);
      }
    },
  }),

  defineControlOperation({
    name: "workspace.members.set_role",
    domain: "workspace",
    description:
      "Change a workspace member's role between admin and member (owner only).",
    capability: "resources",
    allowInternalAgent: false,
    schema: SetMemberRoleInput,
    async execute({ scope, actorUserId }, input) {
      try {
        await setWorkspaceMemberRole(
          actorUserId,
          scope.slug,
          input.memberId,
          input.role,
        );
        return { ok: true, memberId: input.memberId, role: input.role };
      } catch (error) {
        mapManagementError(error);
      }
    },
  }),

  defineControlOperation({
    name: "workspace.members.remove",
    domain: "workspace",
    description: "Remove a member from this workspace (owner only).",
    capability: "resources",
    allowInternalAgent: false,
    destructive: true,
    schema: RemoveMemberInput,
    async execute({ scope, actorUserId }, input) {
      try {
        await removeWorkspaceMember(actorUserId, scope.slug, input.memberId);
        return { removed: true, memberId: input.memberId };
      } catch (error) {
        mapManagementError(error);
      }
    },
  }),

  defineControlOperation({
    name: "workspace.invitations.revoke",
    domain: "workspace",
    description: "Revoke a pending workspace invitation (owner only).",
    capability: "resources",
    allowInternalAgent: false,
    destructive: true,
    schema: RevokeInvitationInput,
    async execute({ scope, actorUserId }, input) {
      try {
        await revokeWorkspaceInvitation(
          actorUserId,
          scope.slug,
          input.invitationId,
        );
        return { revoked: true, invitationId: input.invitationId };
      } catch (error) {
        mapManagementError(error);
      }
    },
  }),
];
