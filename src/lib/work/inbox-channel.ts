import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { createTranslator } from "next-intl";
import zh from "../../../messages/zh.json";
import { db } from "@/lib/db";
import { configuredAppOrigin } from "@/lib/http/origin";
import {
  resolveWorkspaceScope,
  workspaceScopeWhere,
  type WorkspaceScope,
} from "@/lib/workspace/scope";
import { admitChannelSender } from "@/lib/agents/channel-sender-access";
import { sendChannelNotice } from "@/lib/agents/channel-runtime";
import { workInboxItems } from "./inbox";
import { inboxAlertKeys, newInboxAlerts } from "./inbox-alerts";

const t = createTranslator({
  locale: "zh",
  messages: zh,
  namespace: "console.work.inbox",
});
const digest = (code: string) =>
  createHash("sha256").update(code).digest("hex");

/** Only the native adapter invokes this, after live sender admission. */
export async function issueAlertCode(
  connectionId: string,
  platformUserId: string,
  chatId: string,
) {
  const code = randomBytes(12).toString("hex");
  const data = {
    chatId,
    challengeHash: digest(code),
    expiresAt: new Date(Date.now() + 300_000),
  };
  await db.workAlertBinding.upsert({
    where: { connectionId_platformUserId: { connectionId, platformUserId } },
    create: { connectionId, platformUserId, ...data },
    update: { ...data, userId: null, seen: [] },
  });
  return t("pairCode", { code });
}

export async function bindAlerts(scope: WorkspaceScope, code: string) {
  const challengeHash = digest(code);
  const connection = {
    workspace: workspaceScopeWhere(scope),
    workspaceId: scope.id,
    status: "running",
  };
  const row = await db.workAlertBinding.findFirst({
    where: {
      challengeHash,
      userId: null,
      expiresAt: { gt: new Date() },
      connection,
    },
    include: { connection: true },
  });
  if (
    !row ||
    !(
      await admitChannelSender({
        connection: row.connection,
        source: {
          chatType: "dm",
          chatId: row.chatId,
          userId: row.platformUserId,
        },
      })
    ).allowed
  )
    return false;
  const seen = inboxAlertKeys(
    await workInboxItems(scope),
    row.connection.agentId,
  );
  const updated = await db.workAlertBinding.updateMany({
    where: {
      id: row.id,
      connection,
      challengeHash,
      userId: null,
      expiresAt: { gt: new Date() },
    },
    data: {
      userId: scope.actorUserId,
      challengeHash: null,
      expiresAt: null,
      seen,
    },
  });
  return updated.count === 1;
}

// Only the runtime owner holds channel adapters. Persist claims before delivery
// so a restart or competing drain cannot replay the same alert.
export async function deliverInboxAlerts() {
  const rows = await db.workAlertBinding.findMany({
    where: { userId: { not: null }, connection: { status: "running" } },
    include: { connection: true },
  });
  const snapshots = new Map<
    string,
    Awaited<ReturnType<typeof workInboxItems>>
  >();
  for (const row of rows) {
    const { connection, userId } = row;
    if (!userId) continue;
    const scope = await resolveWorkspaceScope(
      { id: connection.workspaceId },
      userId,
    );
    const where = { id: row.id, userId, updatedAt: row.updatedAt };
    if (
      !scope ||
      !(
        await admitChannelSender({
          connection,
          source: {
            chatType: "dm",
            chatId: row.chatId,
            userId: row.platformUserId,
          },
        })
      ).allowed
    ) {
      await db.workAlertBinding.deleteMany({ where });
      continue;
    }
    const owner = `${scope.id}:${userId}`;
    const items = snapshots.get(owner) ?? (await workInboxItems(scope));
    snapshots.set(owner, items);
    const seen = inboxAlertKeys(items, connection.agentId);
    const added = newInboxAlerts(row.seen, seen);
    if (!added.length && row.seen.length === seen.length) continue;
    const claim = await db.workAlertBinding.updateMany({
      where: {
        ...where,
        connection: {
          workspace: workspaceScopeWhere(scope),
          status: "running",
        },
      },
      data: { seen },
    });
    if (!claim.count || !added.length) continue;
    const origin = configuredAppOrigin();
    const url = origin
      ? `${origin}/app/${encodeURIComponent(scope.slug)}/work?inbox=1`
      : "";
    await sendChannelNotice(
      row.connectionId,
      row.chatId,
      [t("alert"), url].filter(Boolean).join("\n"),
    );
  }
}
