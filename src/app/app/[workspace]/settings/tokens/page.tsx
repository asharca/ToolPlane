import { redirect } from "next/navigation";
import { getLocale, getTranslations } from "next-intl/server";
import { ORDINARY_AGENT_FILTER } from "@/lib/agents/queries";
import { getCurrentUser } from "@/lib/auth/current-user";
import { listWorkspaceTokens } from "@/lib/auth/tokens";
import { db } from "@/lib/db";
import { formatInTimeZone, resolveUserTimeZone } from "@/lib/timezone";
import { deploymentLabel } from "@/lib/workspace/deployment-label";
import {
  resolveWorkspaceScope,
  workspaceScopeWhere,
} from "@/lib/workspace/scope";
import {
  AccessKeysHub,
  type AccessKeysHubTab,
  type ExternalAppKeyItem,
  type SandboxGrantItem,
} from "@/components/dashboard/AccessKeysHub";
import { DashboardHeader } from "@/components/dashboard/DashboardHeader";
import { DashboardPage } from "@/components/dashboard/DashboardUI";

export const dynamic = "force-dynamic";

export default async function TokensPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const [{ workspace: slug }, query] = await Promise.all([
    params,
    searchParams,
  ]);
  const user = await getCurrentUser();
  if (!user) redirect("/app/login");
  const ws = await resolveWorkspaceScope({ slug }, user.id);
  if (!ws) redirect("/app?view=workspaces&notice=unavailable");

  const canManageExternalApps = ws.permissions.includes("agents");
  const [t, locale, tokens, deployments, agents, externalApps, sandboxTokens] =
    await Promise.all([
      getTranslations("console.tokens"),
      getLocale(),
      listWorkspaceTokens({
        workspaceId: ws.id,
        userId: user.id,
        includeAllWorkspaceScoped: ws.role !== "member",
      }),
      db.deployment.findMany({
        where: {
          workspaceId: ws.id,
          OR: [{ source: null }, { source: { not: "sandbox" } }],
        },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          name: true,
          serverId: true,
          source: true,
          sourceRef: true,
          server: { select: { name: true } },
        },
      }),
      db.agent.findMany({
        where: {
          workspaceId: ws.id,
          ...ORDINARY_AGENT_FILTER,
        },
        orderBy: { name: "asc" },
        select: { id: true, name: true },
      }),
      canManageExternalApps
        ? db.externalApp.findMany({
            where: { workspace: workspaceScopeWhere(ws) },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            select: {
              id: true,
              name: true,
              agentId: true,
              assistant: { select: { name: true } },
              agent: { select: { name: true } },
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
          })
        : Promise.resolve([]),
      db.sandboxMcpToken.findMany({
        where: {
          revokedAt: null,
          expiresAt: { gt: new Date() },
          sandbox: { workspace: workspaceScopeWhere(ws) },
        },
        orderBy: { createdAt: "desc" },
        take: 100,
        select: {
          id: true,
          name: true,
          prefix: true,
          allowedTools: true,
          expiresAt: true,
          oauthExpiresAt: true,
          createdAt: true,
          sandboxId: true,
          sandbox: { select: { id: true, name: true } },
        },
      }),
    ]);

  const timeZone = resolveUserTimeZone(user);
  const formatDate = (value: Date | string | null | undefined) => {
    if (!value) return null;
    const date = typeof value === "string" ? new Date(value) : value;
    if (Number.isNaN(date.getTime())) return null;
    return formatInTimeZone(date, timeZone, { dateStyle: "medium" }, locale);
  };

  const externalAppKeys: ExternalAppKeyItem[] = externalApps.flatMap((app) =>
    app.keys.map((key) => ({
      id: key.id,
      appId: app.id,
      appName: app.name,
      targetKind: app.agentId ? ("agent" as const) : ("assistant" as const),
      targetName: app.agent?.name ?? app.assistant?.name ?? "",
      keyName: key.name,
      prefix: key.prefix,
      lastUsedAt: formatDate(key.lastUsedAt),
      createdAt: formatDate(key.createdAt) ?? "",
    })),
  );

  const sandboxGrants: SandboxGrantItem[] = sandboxTokens.map((grant) => ({
    id: grant.id,
    sandboxId: grant.sandboxId,
    sandboxName: grant.sandbox.name,
    name: grant.name,
    prefix: grant.prefix,
    allowedTools: grant.allowedTools,
    expiresAt:
      formatDate(grant.oauthExpiresAt ?? grant.expiresAt) ??
      grant.expiresAt.toISOString(),
    createdAt: formatDate(grant.createdAt) ?? "",
  }));

  const initialTab: AccessKeysHubTab =
    query.tab === "externalApps" || query.tab === "sandboxes"
      ? query.tab
      : "tokens";

  return (
    <DashboardPage className="max-w-5xl space-y-5">
      <div className="space-y-1">
        <DashboardHeader title={t("hubTitle")} visible />
        <p className="text-sm text-muted-foreground">{t("hubDescription")}</p>
      </div>
      <AccessKeysHub
        workspaceSlug={ws.slug}
        initialTab={initialTab}
        tokens={tokens.map((token) => ({
          id: token.id,
          name: token.name,
          prefix: token.prefix,
          scopeKind: token.scopeKind,
          deploymentIds: token.deploymentIds,
          agentIds: token.agentIds,
          toolMode: token.toolMode,
          allowedTools: token.allowedTools,
          rpmLimit: token.rpmLimit,
          expiresAt: formatDate(token.expiresAt),
          lastUsedAt: formatDate(token.lastUsedAt),
          createdAt: formatDate(token.createdAt) ?? "",
        }))}
        deployments={deployments.map((dep) => ({
          id: dep.id,
          name: deploymentLabel(dep).name,
        }))}
        agents={agents}
        canManageExternalApps={canManageExternalApps}
        externalAppKeys={externalAppKeys}
        sandboxGrants={sandboxGrants}
      />
    </DashboardPage>
  );
}
