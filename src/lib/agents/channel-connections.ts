import "server-only";
import { isDeepStrictEqual } from "node:util";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import {
  encryptSecretRecord,
  decryptSecretRecord,
} from "@/lib/security/secrets";
import {
  pairingFromConfig,
  type AgentChannelPairingState,
} from "@/lib/agents/channel-pairing-state";
import {
  getMessagingPlatform,
  missingCreateCredentialNames,
  missingStartCredentialNames,
  type MessagingPlatform,
  type MessagingPlatformSlug,
} from "@/lib/agents/platforms";
import { ORDINARY_AGENT_FILTER } from "@/lib/agents/queries";
import { writeAudit } from "@/lib/observability/audit";

export type AgentChannelStatus =
  | "running"
  | "starting"
  | "stopped"
  | "error"
  | "setup_required";
export type AgentChannelGroupTrigger = "mention" | "all" | "off";

export type AgentChannelAccess = {
  openToAll: boolean;
  unauthorizedDm: "pair" | "ignore" | "decline";
  adminUserIds: string[];
  allowedUserIds: string[];
  allowedChatIds: string[];
  allowedRoleIds: string[];
  groupTrigger: AgentChannelGroupTrigger;
  pendingCount: number;
};

export type AgentChannelConnectionView = {
  id: string;
  agentId: string;
  workspaceId: string;
  platform: MessagingPlatformSlug;
  platformLabel: string;
  name: string;
  status: AgentChannelStatus;
  credentialNames: string[];
  credentialValues: Record<string, string>;
  missingStartCredentialNames: string[];
  pairing: AgentChannelPairingState | null;
  access: AgentChannelAccess;
  sessions: { groupSessionsPerUser: boolean; threadSessionsPerUser: boolean };
  revisions: { currentVersion: number | null; outdatedConversations: number };
  operator: { id: string; name: string } | null;
  runnerPid: number | null;
  lastError: string | null;
  lastStartedAt: Date | null;
  lastEventAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

const channelInclude = {
  a2aActor: { select: { id: true, name: true, email: true } },
} satisfies Prisma.AgentChannelConnectionInclude;
type ChannelRow = Prisma.AgentChannelConnectionGetPayload<{
  include: typeof channelInclude;
}>;

const STATUSES: readonly string[] = [
  "running",
  "starting",
  "stopped",
  "error",
  "setup_required",
] satisfies AgentChannelStatus[];

function asCredentialNames(raw: Prisma.JsonValue | null): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  return Object.keys(raw).sort();
}

function cleanCredentials(credentials: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(credentials)
      .map(([key, value]) => [key, value.trim()])
      .filter(([, value]) => value),
  );
}

function platformCredentials(
  platform: MessagingPlatform,
  credentials: Record<string, string>,
) {
  return Object.fromEntries(
    platform.credentials
      .filter((field) => typeof credentials[field.name] === "string")
      .map((field) => [field.name, credentials[field.name].trim()]),
  );
}

async function hasChannelAgent(workspaceId: string, agentId: string) {
  return Boolean(
    await db.agent.findFirst({
      where: { id: agentId, workspaceId, ...ORDINARY_AGENT_FILTER },
      select: { id: true },
    }),
  );
}

function statusForCredentials(
  platform: MessagingPlatform,
  credentials: Record<string, string>,
) {
  return missingStartCredentialNames(platform, credentials).length
    ? "setup_required"
    : "stopped";
}

function isUniqueViolation(error: unknown) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

type ChannelSummary = {
  id: string;
  pendingCount: number;
  currentVersion: number | null;
  outdatedConversations: number;
};

async function channelViews(rows: ChannelRow[], workspaceId: string) {
  if (!rows.length) return [];
  const summaries = await db.$queryRaw<ChannelSummary[]>`
    WITH channels AS (
      SELECT ch.id, a.id AS "agentId", a."currentRevisionVersion" AS "currentVersion"
      FROM "AgentChannelConnection" ch
      LEFT JOIN "Agent" a ON a.id = ch."agentId" AND a."workspaceId" = ch."workspaceId"
      WHERE ch."workspaceId" = ${workspaceId} AND ch.id IN (${Prisma.join(rows.map((row) => row.id))})
    ), pending AS (
      SELECT p."connectionId", count(*)::int AS total
      FROM "AgentChannelPairingRequest" p JOIN channels ch ON ch.id = p."connectionId"
      WHERE p.status = 'pending' AND p."expiresAt" > ${new Date()}
      GROUP BY p."connectionId"
    ), outdated AS (
      SELECT ch.id, count(*)::int AS total FROM "Conversation" c
      JOIN channels ch ON ch."agentId" = c."agentId" AND ch.id = split_part(c."runtimeSessionKey", ':', 2)
      JOIN "AgentRevision" r ON r.id = c."agentRevisionId" AND r."agentId" = c."agentId"
      WHERE c."runtimeSessionKey" LIKE 'channel:%:%' AND r.version < ch."currentVersion"
      GROUP BY ch.id
    )
    SELECT ch.id, ch."currentVersion", COALESCE(p.total, 0) AS "pendingCount",
      COALESCE(o.total, 0) AS "outdatedConversations"
    FROM channels ch LEFT JOIN pending p ON p."connectionId" = ch.id
    LEFT JOIN outdated o ON o.id = ch.id`;
  const byId = new Map(summaries.map((summary) => [summary.id, summary]));
  return rows.flatMap((row) => {
    const summary = byId.get(row.id);
    const view = summary && toView(row, summary);
    return view ? [view] : [];
  });
}

function toView(
  row: ChannelRow,
  { pendingCount, currentVersion, outdatedConversations }: ChannelSummary,
): AgentChannelConnectionView | null {
  const platform = getMessagingPlatform(row.platform);
  if (!platform) return null;
  const credentials = decryptChannelCredentials(row.credentials);
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    agentId: row.agentId,
    platform: platform.slug,
    platformLabel: platform.label,
    name: row.name,
    status: STATUSES.includes(row.status)
      ? (row.status as AgentChannelStatus)
      : "stopped",
    credentialNames: asCredentialNames(row.credentials),
    credentialValues: Object.fromEntries(
      platform.credentials
        .filter(
          (field) => !field.secret && credentials[field.name] !== undefined,
        )
        .map((field) => [field.name, credentials[field.name]]),
    ),
    missingStartCredentialNames: missingStartCredentialNames(
      platform,
      credentials,
    ),
    pairing: pairingFromConfig(row.config),
    access: {
      openToAll: row.openToAll,
      unauthorizedDm:
        row.unauthorizedDm === "ignore" || row.unauthorizedDm === "decline"
          ? row.unauthorizedDm
          : "pair",
      adminUserIds: row.adminUserIds,
      allowedUserIds: row.allowedUserIds,
      allowedChatIds: row.allowedChatIds,
      allowedRoleIds: row.allowedRoleIds,
      groupTrigger:
        row.groupTrigger === "all" || row.groupTrigger === "off"
          ? row.groupTrigger
          : "mention",
      pendingCount,
    },
    sessions: {
      groupSessionsPerUser: row.groupSessionsPerUser,
      threadSessionsPerUser: row.threadSessionsPerUser,
    },
    revisions: { currentVersion, outdatedConversations },
    operator: row.a2aActor
      ? {
          id: row.a2aActor.id,
          name: row.a2aActor.name ?? row.a2aActor.email,
        }
      : null,
    runnerPid: row.runnerPid,
    lastError: row.lastError,
    lastStartedAt: row.lastStartedAt,
    lastEventAt: row.lastEventAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function listAgentChannelConnections(
  workspaceId: string,
  agentId?: string,
) {
  const rows = await db.agentChannelConnection.findMany({
    where: { workspaceId, agentId },
    include: channelInclude,
    orderBy: [{ status: "asc" }, { createdAt: "desc" }],
  });
  return channelViews(rows, workspaceId);
}

export async function getAgentChannelConnection(
  workspaceId: string,
  connectionId: string,
) {
  const row = await db.agentChannelConnection.findFirst({
    where: { id: connectionId, workspaceId },
    include: channelInclude,
  });
  return row ? ((await channelViews([row], workspaceId))[0] ?? null) : null;
}

export async function createAgentChannelConnection(params: {
  workspaceId: string;
  agentId: string;
  platform: string;
  name?: string;
  credentials: Record<string, string>;
  draft?: boolean;
}) {
  const platform = getMessagingPlatform(params.platform);
  if (!platform) return { error: `Unsupported platform: ${params.platform}` };
  if (!(await hasChannelAgent(params.workspaceId, params.agentId)))
    return { error: "Agent not found." };

  const cleaned = cleanCredentials(
    platformCredentials(platform, params.credentials),
  );
  const missing = missingCreateCredentialNames(platform, cleaned);
  if (!params.draft && missing.length)
    return { error: `Missing required credentials: ${missing.join(", ")}` };

  const name = params.name?.trim() || platform.label;
  try {
    const row = await db.agentChannelConnection.create({
      data: {
        workspaceId: params.workspaceId,
        agentId: params.agentId,
        platform: platform.slug,
        name,
        status: statusForCredentials(platform, cleaned),
        credentials: encryptSecretRecord(cleaned) as Prisma.InputJsonValue,
      },
      include: channelInclude,
    });
    return {
      connection: (await channelViews([row], params.workspaceId))[0] ?? null,
    };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    return {
      error: "This Agent already has a channel with that platform and name.",
    };
  }
}

export async function updateAgentChannelConnectionCredentials(params: {
  workspaceId: string;
  connectionId: string;
  credentials: Record<string, string>;
  name?: string;
  actorId?: string;
  access?: Partial<Omit<AgentChannelAccess, "pendingCount">>;
  sessions?: Partial<AgentChannelConnectionView["sessions"]>;
}): Promise<{
  error?: string;
  connection?: AgentChannelConnectionView | null;
}> {
  const row = await db.agentChannelConnection.findFirst({
    where: { id: params.connectionId, workspaceId: params.workspaceId },
  });
  if (!row) return { error: "Channel connection not found." };
  const platform = getMessagingPlatform(row.platform);
  if (!platform) return { error: `Unsupported platform: ${row.platform}` };
  if (params.name !== undefined && !params.name.trim())
    return { error: "Channel name is required." };
  if (platform.slug !== "discord" && params.access?.allowedRoleIds?.length)
    return { error: "Role allowlists are only supported for Discord." };

  const current = decryptChannelCredentials(row.credentials);
  const changes = platformCredentials(platform, params.credentials);
  // Empty password inputs preserve secrets; empty non-secret fields clear the setting.
  for (const field of platform.credentials) {
    if (field.secret && !changes[field.name]) delete changes[field.name];
  }
  const next = cleanCredentials({ ...current, ...changes });
  const credentialsChanged = !isDeepStrictEqual(next, current);

  // channel-runtime imports this module; load it lazily to break the cycle.
  const {
    liveAgentChannelStatus,
    stopAgentChannelRunner,
    startAgentChannelRunner,
  } = await import("@/lib/agents/channel-runtime");
  // Only a transport change needs a new connection; access and sessions are read per message.
  const restart =
    credentialsChanged && liveAgentChannelStatus(row.id) !== "stopped";
  if (restart) await stopAgentChannelRunner(params.workspaceId, row.id);
  try {
    const updated = await db.$transaction(async (tx) => {
      const updated = await tx.agentChannelConnection.update({
        where: { id: row.id, workspaceId: params.workspaceId },
        data: {
          name: params.name?.trim(),
          ...(credentialsChanged
            ? {
                status: statusForCredentials(platform, next),
                lastError: null,
                credentials: encryptSecretRecord(next) as Prisma.InputJsonValue,
                workAlertBindings: { deleteMany: {} },
              }
            : {}),
          ...params.access,
          ...params.sessions,
        },
      });
      if (params.actorId)
        await writeAudit(tx, {
          actorId: params.actorId,
          workspaceId: params.workspaceId,
          action: "agent.channel.update",
          targetType: "AgentChannelConnection",
          targetId: row.id,
          changes: {
            access: params.access,
            sessions: params.sessions,
            credentialNames: Object.keys(changes),
          },
        });
      return updated;
    });
    if (restart && !missingStartCredentialNames(platform, next).length) {
      const result = await startAgentChannelRunner(params.workspaceId, row.id);
      if (result.error) return result;
    }
    return {
      connection: await getAgentChannelConnection(
        params.workspaceId,
        updated.id,
      ),
    };
  } catch (error) {
    if (restart) await startAgentChannelRunner(params.workspaceId, row.id);
    if (isUniqueViolation(error))
      return {
        error: "This Agent already has a channel with that platform and name.",
      };
    throw error;
  }
}

/** Rebinds a channel to another ordinary Agent of the same workspace. */
export async function moveAgentChannelConnection(
  workspaceId: string,
  connectionId: string,
  agentId: string,
) {
  const row = await db.agentChannelConnection.findFirst({
    where: { id: connectionId, workspaceId },
  });
  if (!row) return { error: "Channel connection not found." };
  if (row.agentId === agentId) return {};
  if (!(await hasChannelAgent(workspaceId, agentId)))
    return { error: "Agent not found." };
  // channel-runtime imports this module; load it lazily to break the cycle.
  const {
    liveAgentChannelStatus,
    startAgentChannelRunner,
    stopAgentChannelRunner,
  } = await import("./channel-runtime");
  const restart = liveAgentChannelStatus(connectionId) !== "stopped";
  await stopAgentChannelRunner(workspaceId, connectionId);
  let moved = false;
  try {
    await db.agentChannelConnection.update({
      where: { id: connectionId, workspaceId },
      data: {
        agentId,
        status: "stopped",
        runnerPid: null,
        lastError: null,
        workAlertBindings: { deleteMany: {} },
      },
    });
    moved = true;
    if (restart) {
      const result = await startAgentChannelRunner(workspaceId, connectionId);
      if (result.error) throw new Error(result.error);
    }
    return {};
  } catch (error) {
    if (moved) {
      await stopAgentChannelRunner(workspaceId, connectionId);
      await db.agentChannelConnection.update({
        where: { id: connectionId, workspaceId },
        data: { agentId: row.agentId, status: "stopped" },
      });
    }
    if (restart) await startAgentChannelRunner(workspaceId, connectionId);
    return {
      error: isUniqueViolation(error)
        ? "The target Agent already has a channel with this platform and name."
        : "Channel move failed; its original Agent was retained.",
    };
  }
}

export async function deleteAgentChannelConnection(
  workspaceId: string,
  connectionId: string,
) {
  await db.agentChannelConnection.deleteMany({
    where: { id: connectionId, workspaceId },
  });
}

export async function touchAgentChannelEvent(connectionId: string) {
  await db.agentChannelConnection.update({
    where: { id: connectionId },
    data: { lastEventAt: new Date(), lastError: null },
  });
}

export function decryptChannelCredentials(
  raw: Prisma.JsonValue | null,
): Record<string, string> {
  return decryptSecretRecord(raw);
}
