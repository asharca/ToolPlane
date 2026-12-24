import "server-only";
import "./approval-webhook";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { requestCancellation } from "@/lib/a2a/store";
import type { LocalA2AGrant } from "@/lib/a2a/principal";
import { cancelChatRun } from "@/lib/chat/run-control";
import { db } from "@/lib/db";
import { writeAudit } from "@/lib/observability/audit";
import { encryptSecretText } from "@/lib/security/secrets";
import {
  resolveWorkspaceScope,
  workspaceScopeWhere,
} from "@/lib/workspace/scope";
import type { WorkspaceScope } from "@/lib/workspace/scope";
import { isValidApprovalWebhookUrl } from "./approval-webhook";
import {
  externalAppTarget,
  generateExternalAppKey,
  type ExternalAppTarget,
} from "./auth";
import {
  EXTERNAL_APP_MCP_DEPLOYMENT_SELECT,
  externalAppMcp,
  mapExternalAppMcp,
  type ExternalAppMcpView,
} from "./connections";
import { ACTIVE_TASKS, removeConversation } from "./conversations";
import { ExternalAppError } from "./errors";
import { removeAppFiles } from "./files";
import type { McpIdentity } from "./mcp-identity";
import {
  ExternalAppWidgetConfigSchema,
  generateWidgetPublicId,
  normalizeWidgetOrigins,
  parseWidgetConfig,
  WIDGET_AGENT_MAX_CONCURRENT,
  WIDGET_ASSISTANT_MAX_CONCURRENT,
  WIDGET_MAX_ORIGINS,
  type ExternalAppWidgetConfig,
} from "./widget";

const MAX_KEYS = 10;
type ManageScope = WorkspaceScope<"agents">;

export const ExternalAppInput = z.object({
  name: z.string().trim().min(1).max(80),
  target: z.object({
    kind: z.enum(["assistant", "agent"]),
    id: z.string().min(1).max(100),
  }),
  sharedMcpIds: z.array(z.string().min(1).max(100)).max(200).optional(),
  requireUserMcpTokens: z.boolean().optional(),
});

export const ExternalAppSettings = z.object({
  name: z.string().trim().min(1).max(80),
  sharedMcpIds: z.array(z.string().min(1).max(100)).max(200),
  requireUserMcpTokens: z.boolean().optional(),
  rpmLimit: z.number().int().min(1).max(10_000),
  dailyTurnLimit: z.number().int().min(1).max(1_000_000),
  maxConcurrent: z.number().int().min(1).max(100),
  approvalWebhookUrl: z.string().trim().max(2_048).nullable().optional(),
  approvalWebhookSecret: z.string().min(1).max(512).nullable().optional(),
  clearApprovalWebhookSecret: z.boolean().optional(),
});

export type ExternalAppTargetMcp = ExternalAppMcpView;

export type ExternalAppTargetOption = {
  id: string;
  name: string;
  mcp: ExternalAppTargetMcp[];
};

export const ExternalAppWidgetSettings = z.object({
  enabled: z.boolean(),
  allowedOrigins: z
    .array(z.string().trim().min(1).max(200))
    .max(WIDGET_MAX_ORIGINS),
  visitorRpm: z.number().int().min(1).max(120),
  visitorDaily: z.number().int().min(1).max(5_000),
  maxConcurrent: z.number().int().min(1).max(WIDGET_ASSISTANT_MAX_CONCURRENT),
  config: ExternalAppWidgetConfigSchema,
  confirmPublicAgent: z.boolean().optional(),
});

export type ExternalAppWidgetDetail = {
  enabled: boolean;
  publicId: string | null;
  allowedOrigins: string[];
  visitorRpm: number;
  visitorDaily: number;
  maxConcurrent: number;
  config: ExternalAppWidgetConfig;
};

export type ExternalAppListItem = {
  id: string;
  name: string;
  active: boolean;
  target: { kind: ExternalAppTarget["kind"]; name: string };
};

export type ExternalAppDetail = ExternalAppListItem & {
  /** False once the member it runs as lost access; saving takes it over. */
  authorized: boolean;
  rpmLimit: number;
  dailyTurnLimit: number;
  maxConcurrent: number;
  requireUserMcpTokens: boolean;
  mcp: Array<{
    id: string;
    name: string;
    url: string | null;
    identity: McpIdentity;
    shared: boolean;
  }>;
  keys: Array<{
    id: string;
    name: string;
    prefix: string;
    createdAt: Date;
    lastUsedAt: Date | null;
  }>;
  widget: ExternalAppWidgetDetail;
  approvalWebhook: {
    url: string | null;
    hasSecret: boolean;
  };
};

const targetNames = {
  assistant: { select: { name: true } },
  agent: { select: { name: true } },
} as const;

const targetView = (app: {
  assistantId: string | null;
  agentId: string | null;
  assistant: { name: string } | null;
  agent: { name: string } | null;
}) => ({
  kind: externalAppTarget(app).kind,
  name: app.assistant?.name ?? app.agent?.name ?? "",
});

export async function listExternalApps(
  scope: ManageScope,
): Promise<ExternalAppListItem[]> {
  const apps = await db.externalApp.findMany({
    where: { workspace: workspaceScopeWhere(scope) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    include: targetNames,
  });
  return apps.map((app) => ({
    id: app.id,
    name: app.name,
    active: app.status === "active",
    target: targetView(app),
  }));
}

/** Everything in the workspace an app can be pointed at. */
export async function listExternalAppTargets(scope: ManageScope): Promise<{
  assistants: ExternalAppTargetOption[];
  agents: ExternalAppTargetOption[];
}> {
  const [assistants, agents] = await Promise.all([
    db.chatAssistant.findMany({
      where: { workspace: workspaceScopeWhere(scope) },
      orderBy: { name: "asc" },
      select: {
        id: true,
        name: true,
        mcpGrants: {
          orderBy: { deploymentId: "asc" },
          select: {
            deployment: { select: EXTERNAL_APP_MCP_DEPLOYMENT_SELECT },
          },
        },
      },
    }),
    db.agent.findMany({
      where: { workspace: workspaceScopeWhere(scope), runtimeKind: "pi-sdk" },
      orderBy: { name: "asc" },
      select: {
        id: true,
        name: true,
        servers: {
          orderBy: { deploymentId: "asc" },
          select: {
            deployment: { select: EXTERNAL_APP_MCP_DEPLOYMENT_SELECT },
          },
        },
      },
    }),
  ]);
  return {
    assistants: assistants.map(({ id, name, mcpGrants }) => ({
      id,
      name,
      mcp: mapExternalAppMcp(
        mcpGrants.map(({ deployment }) => deployment),
        [],
      ),
    })),
    agents: agents.map(({ id, name, servers }) => ({
      id,
      name,
      mcp: mapExternalAppMcp(
        servers.map(({ deployment }) => deployment),
        [],
      ),
    })),
  };
}

export async function getExternalApp(
  scope: ManageScope,
  id: string,
): Promise<ExternalAppDetail | null> {
  const app = await db.externalApp.findFirst({
    where: { id, workspace: workspaceScopeWhere(scope) },
    include: {
      ...targetNames,
      keys: {
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          name: true,
          prefix: true,
          createdAt: true,
          lastUsedAt: true,
        },
      },
    },
  });
  if (!app) return null;
  const mcp = await externalAppMcp({
    target: externalAppTarget(app),
    sharedMcpIds: [],
  });
  return {
    id: app.id,
    name: app.name,
    active: app.status === "active",
    target: targetView(app),
    authorized: Boolean(await liveActor(app)),
    rpmLimit: app.rpmLimit,
    dailyTurnLimit: app.dailyTurnLimit,
    maxConcurrent: app.maxConcurrent,
    requireUserMcpTokens: app.requireUserMcpTokens,
    mcp: mcp.map(({ id, name, url, identity }) => ({
      id,
      name,
      url,
      identity,
      shared: app.sharedMcpIds.includes(id),
    })),
    keys: app.keys,
    widget: {
      enabled: app.widgetEnabled,
      publicId: app.widgetPublicId,
      allowedOrigins: app.widgetAllowedOrigins,
      visitorRpm: app.widgetVisitorRpm,
      visitorDaily: app.widgetVisitorDaily,
      maxConcurrent: app.widgetMaxConcurrent,
      config: parseWidgetConfig(app.widgetConfig),
    },
    approvalWebhook: {
      url: app.approvalWebhookUrl ?? null,
      hasSecret: Boolean(app.approvalWebhookSecret),
    },
  };
}

function liveActor(app: { workspaceId: string; actorId: string | null }) {
  return app.actorId
    ? resolveWorkspaceScope({ id: app.workspaceId }, app.actorId)
    : null;
}

export async function createExternalApp(
  scope: ManageScope,
  input: z.infer<typeof ExternalAppInput>,
): Promise<string> {
  const { kind, id } = input.target;
  return db.$transaction(async (tx) => {
    const target =
      kind === "assistant"
        ? await tx.chatAssistant.findFirst({
            where: { id, workspace: workspaceScopeWhere(scope) },
            select: {
              id: true,
              mcpGrants: { select: { deploymentId: true } },
            },
          })
        : await tx.agent.findFirst({
            where: {
              id,
              workspace: workspaceScopeWhere(scope),
              runtimeKind: "pi-sdk",
            },
            select: {
              id: true,
              servers: { select: { deploymentId: true } },
            },
          });
    if (!target) throw new ExternalAppError("target_unavailable");
    const linked = new Set(
      ("mcpGrants" in target ? target.mcpGrants : target.servers).map(
        (link) => link.deploymentId,
      ),
    );
    const sharedMcpIds = [
      ...new Set((input.sharedMcpIds ?? []).filter((id) => linked.has(id))),
    ];
    const requireUserMcpTokens = input.requireUserMcpTokens ?? false;
    const app = await tx.externalApp.create({
      data: {
        workspaceId: scope.id,
        name: input.name,
        actorId: scope.actorUserId,
        sharedMcpIds,
        requireUserMcpTokens,
        ...(kind === "assistant" ? { assistantId: id } : { agentId: id }),
      },
      select: { id: true },
    });
    await writeAudit(tx, {
      actorId: scope.actorUserId,
      workspaceId: scope.id,
      action: "external_app.create",
      targetType: "external-app",
      targetId: app.id,
      changes: {
        target: kind,
        targetId: id,
        sharedMcpIds,
        requireUserMcpTokens,
      },
    });
    return app.id;
  });
}

export async function updateExternalApp(
  scope: ManageScope,
  id: string,
  input: z.infer<typeof ExternalAppSettings>,
): Promise<boolean> {
  const app = await db.externalApp.findFirst({
    where: { id, workspace: workspaceScopeWhere(scope) },
  });
  if (!app) return false;
  const linked = new Set(
    (
      await externalAppMcp({ target: externalAppTarget(app), sharedMcpIds: [] })
    ).map((mcp) => mcp.id),
  );
  const sharedMcpIds = [
    ...new Set(input.sharedMcpIds.filter((mcpId) => linked.has(mcpId))),
  ];
  const takeOver = !(await liveActor(app));
  let approvalWebhookUrlUpdate: string | null | undefined;
  if (input.approvalWebhookUrl !== undefined) {
    const trimmedUrl = input.approvalWebhookUrl?.trim() || null;
    if (trimmedUrl && !isValidApprovalWebhookUrl(trimmedUrl)) {
      throw new ExternalAppError("invalid_request", {
        param: "approvalWebhookUrl",
      });
    }
    approvalWebhookUrlUpdate = trimmedUrl;
  }
  let approvalWebhookSecretUpdate:
    | Prisma.InputJsonValue
    | typeof Prisma.DbNull
    | undefined;
  if (input.clearApprovalWebhookSecret || approvalWebhookUrlUpdate === null) {
    approvalWebhookSecretUpdate = Prisma.DbNull;
  } else if (input.approvalWebhookSecret) {
    approvalWebhookSecretUpdate = encryptSecretText(
      input.approvalWebhookSecret,
    ) as unknown as Prisma.InputJsonValue;
  }
  return db.$transaction(async (tx) => {
    const updated = await tx.externalApp.updateMany({
      where: { id, workspace: workspaceScopeWhere(scope) },
      data: {
        name: input.name,
        rpmLimit: input.rpmLimit,
        dailyTurnLimit: input.dailyTurnLimit,
        maxConcurrent: input.maxConcurrent,
        sharedMcpIds,
        ...(input.requireUserMcpTokens !== undefined
          ? { requireUserMcpTokens: input.requireUserMcpTokens }
          : {}),
        ...(approvalWebhookUrlUpdate !== undefined
          ? { approvalWebhookUrl: approvalWebhookUrlUpdate }
          : {}),
        ...(approvalWebhookSecretUpdate !== undefined
          ? { approvalWebhookSecret: approvalWebhookSecretUpdate }
          : {}),
        ...(takeOver ? { actorId: scope.actorUserId } : {}),
      },
    });
    if (!updated.count) return false;
    const { approvalWebhookSecret: _secret, ...auditInput } = input;
    await writeAudit(tx, {
      actorId: scope.actorUserId,
      workspaceId: scope.id,
      action: "external_app.update",
      targetType: "external-app",
      targetId: id,
      changes: {
        ...auditInput,
        ...(approvalWebhookSecretUpdate !== undefined
          ? { approvalWebhookSecretUpdated: true }
          : {}),
        sharedMcpIds,
        takeOver,
      },
    });
    return true;
  });
}

export async function setExternalAppActive(
  scope: ManageScope,
  id: string,
  active: boolean,
): Promise<boolean> {
  const updated = await db.$transaction(async (tx) => {
    const result = await tx.externalApp.updateMany({
      where: { id, workspace: workspaceScopeWhere(scope) },
      data: { status: active ? "active" : "disabled" },
    });
    if (!result.count) return false;
    await writeAudit(tx, {
      actorId: scope.actorUserId,
      workspaceId: scope.id,
      action: active ? "external_app.enable" : "external_app.disable",
      targetType: "external-app",
      targetId: id,
    });
    return true;
  });
  if (updated && !active) await stopRunningTurns(scope, id);
  return updated;
}

export async function updateExternalAppWidget(
  scope: ManageScope,
  id: string,
  input: z.infer<typeof ExternalAppWidgetSettings>,
): Promise<boolean> {
  const app = await db.externalApp.findFirst({
    where: { id, workspace: workspaceScopeWhere(scope) },
  });
  if (!app) return false;
  const target = externalAppTarget(app);
  const allowedOrigins = normalizeWidgetOrigins(input.allowedOrigins);
  if (!allowedOrigins)
    throw new ExternalAppError("invalid_request", { param: "allowedOrigins" });
  if (input.enabled && allowedOrigins.length === 0)
    throw new ExternalAppError("invalid_request", { param: "allowedOrigins" });
  if (target.kind === "agent") {
    if (input.maxConcurrent > WIDGET_AGENT_MAX_CONCURRENT)
      throw new ExternalAppError("invalid_request", { param: "maxConcurrent" });
    if (input.enabled && !app.widgetEnabled && !input.confirmPublicAgent)
      throw new ExternalAppError("invalid_request", {
        param: "confirmPublicAgent",
      });
  }
  const widgetPublicId =
    app.widgetPublicId ?? (input.enabled ? generateWidgetPublicId() : null);
  const takeOver = !(await liveActor(app));
  const turningOff = app.widgetEnabled && !input.enabled;
  const updated = await db.$transaction(async (tx) => {
    const result = await tx.externalApp.updateMany({
      where: { id, workspace: workspaceScopeWhere(scope) },
      data: {
        widgetEnabled: input.enabled,
        widgetPublicId,
        widgetAllowedOrigins: allowedOrigins,
        widgetVisitorRpm: input.visitorRpm,
        widgetVisitorDaily: input.visitorDaily,
        widgetMaxConcurrent: input.maxConcurrent,
        widgetConfig: input.config,
        ...(takeOver ? { actorId: scope.actorUserId } : {}),
      },
    });
    if (!result.count) return false;
    await writeAudit(tx, {
      actorId: scope.actorUserId,
      workspaceId: scope.id,
      action: "external_app.widget.update",
      targetType: "external-app",
      targetId: id,
      changes: {
        enabled: input.enabled,
        allowedOrigins,
        visitorRpm: input.visitorRpm,
        visitorDaily: input.visitorDaily,
        maxConcurrent: input.maxConcurrent,
        takeOver,
      },
    });
    return true;
  });
  if (updated && turningOff)
    await stopRunningTurns(scope, id, { widgetOnly: true });
  return updated;
}

export async function rotateExternalAppWidgetId(
  scope: ManageScope,
  id: string,
): Promise<string | null> {
  const widgetPublicId = generateWidgetPublicId();
  const updated = await db.$transaction(async (tx) => {
    const result = await tx.externalApp.updateMany({
      where: { id, workspace: workspaceScopeWhere(scope) },
      data: { widgetPublicId },
    });
    if (!result.count) return false;
    await writeAudit(tx, {
      actorId: scope.actorUserId,
      workspaceId: scope.id,
      action: "external_app.widget.rotate",
      targetType: "external-app",
      targetId: id,
    });
    return true;
  });
  if (!updated) return null;
  await stopRunningTurns(scope, id, { widgetOnly: true });
  return widgetPublicId;
}

/** New turns are already refused, so this covers everything still running. */
async function stopRunningTurns(
  scope: ManageScope,
  appId: string,
  options: { widgetOnly?: boolean } = {},
) {
  const conversations = await db.externalAppConversation.findMany({
    where: {
      appId,
      ...(options.widgetOnly ? { widgetPublicId: { not: null } } : {}),
      app: { workspace: workspaceScopeWhere(scope) },
    },
    select: { chatThreadId: true, conversationId: true },
  });
  const [turns, tasks] = await Promise.all([
    db.chatTurn.findMany({
      where: {
        status: "pending",
        threadId: {
          in: conversations.flatMap((row) => row.chatThreadId ?? []),
        },
      },
      select: { id: true, threadId: true },
    }),
    db.a2ATask.findMany({
      where: {
        state: { in: ACTIVE_TASKS },
        entryReceipts: {
          some: {
            binding: {
              kind: "chat",
              sourceId: {
                in: conversations.flatMap((row) => row.conversationId ?? []),
              },
            },
          },
        },
      },
      select: { id: true, grant: true },
    }),
  ]);
  await Promise.allSettled([
    ...turns.map((turn) => cancelChatRun(scope, turn.threadId, turn.id)),
    ...tasks.map((task) =>
      requestCancellation(task.grant as unknown as LocalA2AGrant, task.id),
    ),
  ]);
}

/**
 * Removes the app only after its conversations, so none of them survives as an
 * ordinary workspace conversation. A conversation still stopping interrupts it;
 * the app stays disabled and deleting again continues.
 */
export async function deleteExternalApp(
  scope: ManageScope,
  id: string,
): Promise<boolean> {
  if (!(await setExternalAppActive(scope, id, false))) return false;
  const app = await db.externalApp.findFirst({
    where: { id, workspace: workspaceScopeWhere(scope) },
    include: { conversations: true },
  });
  if (!app) return false;
  for (const conversation of app.conversations)
    await removeConversation(
      scope.id,
      scope.actorUserId,
      externalAppTarget(app).id,
      conversation,
    );
  await removeAppFiles(id);
  return db.$transaction(async (tx) => {
    const removed = await tx.externalApp.deleteMany({
      where: { id, workspace: workspaceScopeWhere(scope) },
    });
    if (!removed.count) return false;
    await writeAudit(tx, {
      actorId: scope.actorUserId,
      workspaceId: scope.id,
      action: "external_app.delete",
      targetType: "external-app",
      targetId: id,
    });
    return true;
  });
}

/** The only place a plaintext key exists; the database keeps its hash. */
export async function createExternalAppKey(
  scope: ManageScope,
  appId: string,
  name: string,
): Promise<string | null> {
  const { token, tokenHash, prefix } = generateExternalAppKey();
  return db.$transaction(async (tx) => {
    const app = await tx.externalApp.findFirst({
      where: { id: appId, workspace: workspaceScopeWhere(scope) },
      select: { _count: { select: { keys: true } } },
    });
    if (!app || app._count.keys >= MAX_KEYS) return null;
    const key = await tx.externalAppKey.create({
      data: { appId, name, tokenHash, prefix },
      select: { id: true },
    });
    await writeAudit(tx, {
      actorId: scope.actorUserId,
      workspaceId: scope.id,
      action: "external_app.key.create",
      targetType: "external-app",
      targetId: appId,
      changes: { keyId: key.id, prefix },
    });
    return token;
  });
}

export async function revokeExternalAppKey(
  scope: ManageScope,
  appId: string,
  keyId: string,
): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const removed = await tx.externalAppKey.deleteMany({
      where: {
        id: keyId,
        appId,
        app: { workspace: workspaceScopeWhere(scope) },
      },
    });
    if (!removed.count) return false;
    await writeAudit(tx, {
      actorId: scope.actorUserId,
      workspaceId: scope.id,
      action: "external_app.key.revoke",
      targetType: "external-app",
      targetId: appId,
      changes: { keyId },
    });
    return true;
  });
}
