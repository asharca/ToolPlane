import "server-only";
import { createHash } from "node:crypto";
import { TaskState } from "@a2a-js/sdk";
import { db } from "@/lib/db";
import { isLocalGrant, type TaskGrant } from "@/lib/a2a/principal";
import {
  nativeUiProjection,
  nativeUiView,
} from "@/lib/agents/execution/native-ui";
import {
  type WorkspaceScope,
  workspaceScopeWhere,
} from "@/lib/workspace/scope";
import { listWorkspaceApprovals } from "./approvals";
import { workFailureText } from "./failures";

type InboxItem = {
  key: string;
  kind:
    | "reply"
    | "failed"
    | "completed"
    | "agent"
    | "gateway"
    | "approved"
    | "denied";
  agentId: string | null;
  title: string | null;
  workSessionId?: string | null;
  conversationId?: string | null;
  detail?: string | null;
  at: number;
  turnStartedAt?: number;
  expiresAt?: number;
  snoozedUntil?: number;
  approval?: {
    id: string;
    entryKind: string;
    toolName: string;
    argumentSummary: string;
    expiresAt: string;
    shortCode: string;
  };
};
export type WorkInbox = {
  userId: string;
  items: InboxItem[];
  bindings: { id: string; name: string; agentId: string }[];
};

function addDialogs(
  items: InboxItem[],
  target: Pick<
    InboxItem,
    "workSessionId" | "conversationId" | "agentId" | "title" | "at"
  >,
  projection: unknown,
  lease: string | null,
) {
  const requests = nativeUiView(projection, lease, true).uiRequests;
  if (!requests.length) return;
  const dialogs = nativeUiProjection(projection).dialogs;
  for (const request of requests) {
    const expiresAt = dialogs.find(
      (dialog) => dialog.request === request,
    )?.expiresAt;
    const key = createHash("sha256")
      .update(JSON.stringify([lease, request.id]))
      .digest("hex");
    items.push({
      ...target,
      kind: "reply",
      key: `dialog:${key}`,
      expiresAt,
      detail: "title" in request ? request.title.slice(0, 500) : null,
    });
  }
}

async function sessionItems(scope: WorkspaceScope) {
  const workspace = workspaceScopeWhere(scope);
  const owned = {
    workspaceId: scope.id,
    workspace,
    a2aActorId: scope.actorUserId,
    conversation: { externalConversation: { is: null } },
  };
  const fields = {
    id: true,
    agentId: true,
    title: true,
    updatedAt: true,
    turnStartedAt: true,
  } as const;
  const [sessions, running, bindings] = await Promise.all([
    db.workSession.findMany({
      where: {
        ...owned,
        OR: [
          { status: { in: ["waiting_user", "failed"] } },
          {
            status: { in: ["idle", "completed"] },
            cancelRequestedAt: null,
            completedAt: { not: null },
            startedAt: { not: null },
          },
        ],
      },
      select: {
        ...fields,
        status: true,
        waitingQuestion: true,
        error: true,
        completedAt: true,
      },
    }),
    db.workSession.findMany({
      where: {
        ...owned,
        status: "running",
        uiLease: { not: null },
        cancelRequestedAt: null,
      },
      select: { ...fields, uiProjection: true, uiLease: true },
    }),
    db.a2AEntryBinding.findMany({
      where: {
        kind: { in: ["chat", "control", "channel"] },
        context: { workspaceId: scope.id, workspace, targetKind: "local" },
        lastTask: {
          grant: { path: ["actorId"], equals: scope.actorUserId },
          phase: "executing",
          cancelRequestedAt: null,
          state: TaskState.TASK_STATE_WORKING,
          deadlineAt: { gt: new Date() },
        },
      },
      select: {
        sourceId: true,
        kind: true,
        lastTask: {
          select: {
            grant: true,
            uiProjection: true,
            leaseToken: true,
            createdAt: true,
          },
        },
      },
    }),
  ]);
  const items: InboxItem[] = [];
  for (const session of sessions) {
    const kind =
      session.status === "waiting_user"
        ? "reply"
        : session.status === "failed"
          ? "failed"
          : "completed";
    const at = (
      session.completedAt ??
      session.turnStartedAt ??
      session.updatedAt
    ).getTime();
    items.push({
      kind,
      key: [kind, session.id, at].join(":"),
      agentId: session.agentId,
      title: session.title,
      workSessionId: session.id,
      detail:
        kind === "failed"
          ? workFailureText(session.error)
          : session.waitingQuestion,
      at,
      turnStartedAt: session.turnStartedAt?.getTime(),
    });
  }
  for (const work of running) {
    addDialogs(
      items,
      {
        agentId: work.agentId,
        title: work.title,
        workSessionId: work.id,
        at: (work.turnStartedAt ?? work.updatedAt).getTime(),
      },
      work.uiProjection,
      work.uiLease,
    );
  }
  if (bindings.length) {
    const conversations = await db.conversation.findMany({
      where: {
        id: { in: bindings.map((b) => b.sourceId) },
        externalConversation: { is: null },
        agent: { workspaceId: scope.id, workspace },
      },
      select: { id: true, title: true, agentId: true },
    });
    const byId = new Map(conversations.map((c) => [c.id, c]));
    for (const { sourceId, kind, lastTask } of bindings) {
      const grant = lastTask.grant as unknown as TaskGrant;
      const conversation = byId.get(sourceId);
      if (
        !conversation ||
        !isLocalGrant(grant) ||
        grant.workspaceId !== scope.id ||
        grant.agentId !== conversation.agentId ||
        grant.entryPolicy?.externalAppId ||
        grant.entryPolicy?.kind !== kind ||
        grant.entryPolicy.sourceId !== sourceId
      )
        continue;
      addDialogs(
        items,
        {
          conversationId: conversation.id,
          title: conversation.title,
          agentId: conversation.agentId,
          at: lastTask.createdAt.getTime(),
        },
        lastTask.uiProjection,
        lastTask.leaseToken,
      );
    }
  }
  return items;
}

export async function workInboxItems(scope: WorkspaceScope) {
  const [items, approvals] = await Promise.all([
    sessionItems(scope),
    listWorkspaceApprovals(scope, "inbox"),
  ]);
  for (const row of approvals) {
    const base = {
      agentId: row.kind === "agent" ? row.agentId : null,
      title: row.title,
      workSessionId: row.kind === "agent" ? row.workSessionId : null,
      conversationId: row.kind === "agent" ? row.conversationId : null,
    };
    const key = `${row.kind}:${row.id}`;
    if (row.decidedAt) {
      if (["approved", "consumed", "denied"].includes(row.status))
        items.push({
          ...base,
          key: `decision:${key}`,
          kind: row.status === "denied" ? "denied" : "approved",
          at: Date.parse(row.decidedAt),
          detail: row.toolName,
        });
    } else if (row.status === "pending") {
      items.push({
        ...base,
        key,
        kind: row.kind,
        at: Date.parse(row.createdAt),
        expiresAt: Date.parse(row.expiresAt),
        approval: {
          id: row.id,
          toolName: row.toolName,
          entryKind: row.kind === "agent" ? row.entryKind : "gateway",
          argumentSummary: row.argumentSummary,
          shortCode: row.shortCode,
          expiresAt: row.expiresAt,
        },
      });
    }
  }
  if (!items.length) return items;
  const receipts = await db.workInboxReceipt.findMany({
    where: {
      workspaceId: scope.id,
      workspace: workspaceScopeWhere(scope),
      userId: scope.actorUserId,
      eventKey: { in: items.map((i) => i.key) },
    },
  });
  const byKey = new Map(receipts.map((r) => [r.eventKey, r]));
  const now = Date.now();
  return items
    .filter((item) => {
      const receipt = byKey.get(item.key);
      if (receipt?.readAt || (item.expiresAt && item.expiresAt <= now))
        return false;
      if (receipt?.snoozedUntil && receipt.snoozedUntil.getTime() > now)
        item.snoozedUntil = receipt.snoozedUntil.getTime();
      return true;
    })
    .sort((a, b) => b.at - a.at);
}

export async function updateInboxReceipt(
  scope: WorkspaceScope,
  eventKey: string,
  action: "read" | "snooze" | "restore",
) {
  const item = (await workInboxItems(scope)).find((i) => i.key === eventKey);
  if (
    !item ||
    (action === "read" && item.kind !== "completed" && item.kind !== "failed")
  )
    return false;
  const identity = {
    workspaceId: scope.id,
    userId: scope.actorUserId,
    eventKey,
  };
  const now = Date.now();
  // Short approvals wake midway through the remaining window. Never touch the approval deadline.
  const interval = item.expiresAt
    ? Math.min(60_000, Math.floor((item.expiresAt - now) / 2))
    : 15 * 60_000;
  if (interval <= 0) return false;
  const data = {
    ...(action === "read" ? { readAt: new Date(now) } : {}),
    snoozedUntil: action === "snooze" ? new Date(now + interval) : null,
  };
  await db.workInboxReceipt.upsert({
    where: { workspaceId_userId_eventKey: identity },
    create: { ...identity, ...data },
    update: data,
  });
  return true;
}
