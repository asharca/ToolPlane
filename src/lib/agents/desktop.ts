import "server-only";
import { db } from "@/lib/db";
import { logSystemEvent } from "@/lib/observability/system";
import {
  desktopSandboxImage,
  isDesktopSandboxImage,
} from "@/lib/sandboxes/desktop";
import {
  getDefaultSandboxImage,
  resolveDockerImageDigest,
} from "@/lib/sandboxes/runtime";
import {
  resolveWorkspaceScope,
  workspaceScopeWhere,
  type WorkspaceScope,
} from "@/lib/workspace/scope";
import { isManageableAgent } from "./action-access";
import { ensureAgentConversationSandbox } from "./conversation-sandbox";
import {
  AgentConversationRevisionError,
  upgradeAgentConversationRevision,
} from "./conversation-revisions";
import type { AgentDesktopErrorCode, AgentDesktopState } from "./desktop-types";
import type { AgentEnvironmentSnapshot } from "./revision-types";
import {
  AgentRevisionError,
  publishAgentRevision,
  requireAgentRevision,
} from "./revisions";

export class AgentDesktopError extends Error {
  constructor(readonly code: AgentDesktopErrorCode) {
    super(code);
  }
}

function imageRepository(image: string) {
  const name = image.split("@")[0] ?? image;
  const slash = name.lastIndexOf("/");
  const colon = name.lastIndexOf(":");
  return colon > slash ? name.slice(0, colon) : name;
}

const RETIRED_DEFAULT_SANDBOX_REPOSITORIES = new Set([
  "mcr.microsoft.com/devcontainers/javascript-node",
]);

/**
 * Only ToolPlane default/retired-default and desktop images switch; custom
 * images keep their tools.
 */
export function sandboxImageVariant(
  image: string,
): "default" | "desktop" | "custom" {
  if (isDesktopSandboxImage(image)) return "desktop";
  const repository = imageRepository(image);
  if (
    repository === imageRepository(getDefaultSandboxImage()) ||
    RETIRED_DEFAULT_SANDBOX_REPOSITORIES.has(repository)
  )
    return "default";
  return "custom";
}

/** The environment with the desktop image switched on or off, pinned by digest. */
export async function environmentWithDesktop(
  environment: AgentEnvironmentSnapshot,
  enabled: boolean,
): Promise<AgentEnvironmentSnapshot> {
  const variant = sandboxImageVariant(environment.image);
  if (variant === "custom")
    throw new AgentDesktopError("AGENT_DESKTOP_UNSUPPORTED");
  if ((variant === "desktop") === enabled) return environment;
  return {
    ...environment,
    image: await resolveDockerImageDigest(
      enabled ? desktopSandboxImage() : getDefaultSandboxImage(),
    ),
  };
}

function revisionImage(config: unknown): string | null {
  const image = (config as { environment?: { image?: unknown } } | null)
    ?.environment?.image;
  return typeof image === "string" ? image : null;
}

async function canManageAgent(scope: WorkspaceScope, agentId: string) {
  const manage = await resolveWorkspaceScope(
    { id: scope.id },
    scope.actorUserId,
    "agents",
  );
  return Boolean(manage) && (await isManageableAgent(scope.id, agentId));
}

export async function getAgentDesktopState(
  scope: WorkspaceScope,
  agentId: string,
  conversationId?: string,
): Promise<AgentDesktopState> {
  const [canManage, agent, conversation] = await Promise.all([
    canManageAgent(scope, agentId),
    db.agent.findFirst({
      where: {
        id: agentId,
        workspace: workspaceScopeWhere(scope),
        retiredAt: null,
      },
      select: { id: true, runtimeKind: true, currentRevisionVersion: true },
    }),
    conversationId
      ? db.conversation.findFirst({
          where: {
            id: conversationId,
            agentId,
            agent: { workspace: workspaceScopeWhere(scope) },
          },
          select: { agentRevision: { select: { config: true } } },
        })
      : null,
  ]);
  const revision =
    agent && agent.runtimeKind === "pi-sdk"
      ? await db.agentRevision.findUnique({
          where: {
            agentId_version: {
              agentId: agent.id,
              version: agent.currentRevisionVersion,
            },
          },
          select: { config: true },
        })
      : null;
  const image = revisionImage(revision?.config);
  const sessionImage = revisionImage(conversation?.agentRevision?.config);
  return {
    available: Boolean(image) && sandboxImageVariant(image ?? "") !== "custom",
    canManage,
    enabled: Boolean(image) && sandboxImageVariant(image ?? "") === "desktop",
    sessionEnabled: sessionImage
      ? sandboxImageVariant(sessionImage) === "desktop"
      : null,
  };
}

/**
 * Switch the Agent's desktop: publish a revision that only swaps the environment
 * image, then move the requested conversation to it. Its sandbox restarts on the
 * new image in the background; workspace files are kept.
 */
export async function setAgentDesktopEnabled(
  scope: WorkspaceScope,
  agentId: string,
  enabled: boolean,
  conversationId?: string,
): Promise<AgentDesktopState> {
  if (!(await canManageAgent(scope, agentId)))
    throw new AgentDesktopError("AGENT_DESKTOP_FORBIDDEN");
  try {
    const current = await requireAgentRevision(db, agentId);
    const environment = await environmentWithDesktop(
      current.config.environment,
      enabled,
    );
    const version =
      environment === current.config.environment
        ? current.version
        : (
            await publishAgentRevision(scope.id, agentId, {
              expectedRevisionId: current.id,
              config: { ...current.config, environment },
            })
          ).version;
    if (conversationId) {
      await upgradeAgentConversationRevision({
        workspaceId: scope.id,
        agentId,
        conversationId,
        targetVersion: version,
      });
      void ensureAgentConversationSandbox({
        workspaceId: scope.id,
        agentId,
        conversationId,
      }).catch((error) =>
        logSystemEvent("agents.desktop.sandbox_start_failed", {
          domain: "agent",
          error,
          workspaceId: scope.id,
          agentId,
          conversationId,
        }),
      );
    }
  } catch (error) {
    if (error instanceof AgentDesktopError) throw error;
    if (
      (error instanceof AgentConversationRevisionError &&
        error.code === "busy") ||
      (error instanceof AgentRevisionError &&
        error.code === "AGENT_REVISION_CONFLICT")
    )
      throw new AgentDesktopError("AGENT_DESKTOP_BUSY");
    logSystemEvent("agents.desktop.toggle_failed", {
      domain: "agent",
      error,
      workspaceId: scope.id,
      agentId,
      conversationId,
      actorId: scope.actorUserId,
    });
    throw new AgentDesktopError("AGENT_DESKTOP_FAILED");
  }
  return getAgentDesktopState(scope, agentId, conversationId);
}
