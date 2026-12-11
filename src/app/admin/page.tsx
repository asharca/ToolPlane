/* DashboardTable consumes cell arrays as indexed values. */

import { ButtonLink } from "@/components/motion/button";
import { getLocale, getTranslations } from "next-intl/server";
import Link from "next/link";
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Bot,
  Cpu,
  Flag,
  Gauge,
  Users,
} from "lucide-react";
import { requireAdmin } from "@/lib/auth/admin";
import {
  ADMIN_OVERVIEW_RANGES,
  getSystemOverview,
  parseAdminOverviewRange,
} from "@/lib/admin/overview";
import {
  formatAdminUsd,
  formatCompactNumber,
  formatDeltaPercent,
} from "@/lib/admin/format";
import { getLogHealth } from "@/lib/observability/health";
import { formatInTimeZone, resolveUserTimeZone } from "@/lib/timezone";
import {
  AdminBadge,
  AdminMetric,
  AdminPage,
  AdminPageHeader,
  AdminPanel,
} from "@/components/admin/AdminUI";
import { AdminOverviewTrends } from "@/components/admin/AdminOverviewTrends";
import { LogHealth } from "@/components/admin/LogHealth";
import { LogOutcomeBadge, LogTimestamp } from "@/components/admin/LogUI";
import { DashboardTable } from "@/components/dashboard/DashboardTable";
import { adminHref } from "@/lib/admin/navigation";

export const dynamic = "force-dynamic";

function DeltaTag({
  current,
  previous,
  invertColor = false,
}: {
  current: number;
  previous: number;
  invertColor?: boolean;
}) {
  const delta = formatDeltaPercent(current, previous);
  if (!delta) return null;
  const tone =
    delta.direction === "flat"
      ? "text-muted-foreground"
      : (delta.direction === "up") !== invertColor
        ? "text-emerald-600 dark:text-emerald-400"
        : "text-destructive";
  return (
    <span className={`font-mono text-[11px] font-medium tabular-nums ${tone}`}>
      {delta.label}
    </span>
  );
}

export default async function AdminOverviewPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string }>;
}) {
  const admin = await requireAdmin();
  const params = await searchParams;
  const range = parseAdminOverviewRange(params.range);
  const [t, ops, fb, locale, overview, health] = await Promise.all([
    getTranslations("admin"),
    getTranslations("adminOps"),
    getTranslations("adminFeedback"),
    getLocale(),
    getSystemOverview(admin.id, range),
    getLogHealth(admin.id),
  ]);
  const timeZone = resolveUserTimeZone(admin);
  const number = (value: number) => value.toLocaleString(locale);
  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  });
  const deployTotal = Object.values(overview.counts.deployments).reduce(
    (a, b) => a + b,
    0,
  );
  const deploymentLabels: Record<string, string> = {
    running: t("deploymentStatusRunning"),
    provisioning: t("deploymentStatusProvisioning"),
    stopped: t("deploymentStatusStopped"),
    failed: t("deploymentStatusError"),
    error: t("deploymentStatusError"),
  };

  const windowSince = overview.window.since.toISOString();
  const windowUntil = overview.window.until.toISOString();
  const selfHref = range === "24h" ? "/admin" : `/admin?range=${range}`;
  const combinedRequests = overview.requests.total + overview.a2aRequests.total;
  const combinedErrors = overview.requests.errors + overview.a2aRequests.errors;
  const prevCombinedRequests =
    overview.requests.previousTotal + overview.a2aRequests.previousTotal;
  const combinedP95 = Math.max(
    overview.requests.p95Ms,
    overview.a2aRequests.p95Ms,
  );
  const totalAgentTokens =
    overview.agentUsage.inputTokens +
    overview.agentUsage.outputTokens +
    overview.agentUsage.cacheReadTokens +
    overview.agentUsage.cacheWriteTokens;
  const totalAttention =
    overview.attention.abnormalCount +
    overview.attention.unavailableWorkspaces +
    overview.attention.openFeedbackCount;

  const activityBuckets = overview.activityHistogram.map((bucket) => ({
    start: bucket.start,
    end: bucket.end,
    value: bucket.total,
    errorValue: bucket.errors,
    href: adminHref("/admin/logs", {
      tab: "all",
      since: bucket.start,
      until: bucket.end,
      returnTo: selfHref,
    }),
  }));
  const costBuckets = overview.usageHistogram.map((bucket) => ({
    start: bucket.start,
    end: bucket.end,
    value: bucket.costUsd,
    turns: bucket.turns,
    failedTurns: bucket.failedTurns,
    href: adminHref("/admin/logs", {
      tab: "runs",
      since: bucket.start,
      until: bucket.end,
      returnTo: selfHref,
    }),
  }));

  const workspaceUsesTokens = overview.topWorkspaces.some(
    (item) => item.totalTokens > 0,
  );
  const maxWorkspaceWeight = overview.topWorkspaces.reduce(
    (max, item) =>
      Math.max(
        max,
        workspaceUsesTokens ? item.totalTokens : item.turns || item.logErrors,
      ),
    0,
  );
  const modelUsesTokens = overview.topModels.some(
    (item) => item.totalTokens > 0,
  );
  const maxModelWeight = overview.topModels.reduce(
    (max, item) =>
      Math.max(max, modelUsesTokens ? item.totalTokens : item.turns),
    0,
  );

  return (
    <AdminPage>
      <AdminPageHeader
        title={t("systemOverview")}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <nav
              aria-label={t("logsTimeRange")}
              className="inline-flex items-center gap-1 rounded-lg border border-border p-0.5"
            >
              {ADMIN_OVERVIEW_RANGES.map((value) => {
                const hours =
                  value === "1h"
                    ? 1
                    : value === "24h"
                      ? 24
                      : value === "7d"
                        ? 168
                        : 720;
                return (
                  <ButtonLink
                    key={value}
                    href={value === "24h" ? "/admin" : `/admin?range=${value}`}
                    size="sm"
                    variant={range === value ? "primary" : "ghost"}
                    aria-current={range === value ? "page" : undefined}
                  >
                    {t(`logsRange_${hours}`)}
                  </ButtonLink>
                );
              })}
            </nav>
            <ButtonLink
              href={`/admin/performance?range=${range === "30d" ? "7d" : range}`}
              variant="secondary"
              size="md"
            >
              <Gauge className="size-4" aria-hidden="true" />
              {t("adminNavPerformance")}
            </ButtonLink>
            <ButtonLink
              href={adminHref("/admin/logs", {
                since: windowSince,
                until: windowUntil,
              })}
              variant="secondary"
              size="md"
            >
              <Activity className="size-4" aria-hidden="true" />
              {t("overviewViewLogs")}
            </ButtonLink>
          </div>
        }
      />

      <section className="grid grid-cols-2 gap-px border-y border-border bg-border xl:grid-cols-4">
        <AdminMetric
          icon={Bot}
          label={t("analyticsAgentSpend")}
          value={
            <span className="inline-flex flex-wrap items-baseline gap-2">
              <span>{formatAdminUsd(overview.agentUsage.costUsd)}</span>
              <DeltaTag
                current={overview.agentUsage.turns}
                previous={overview.agentUsage.previousTurns}
              />
            </span>
          }
          href={adminHref("/admin/logs", {
            tab: "runs",
            since: windowSince,
            until: windowUntil,
          })}
          note={
            <span
              className={
                overview.agentUsage.failedTurns ? "text-destructive" : undefined
              }
            >
              {t("analyticsAgentSpendNote", {
                turns: number(overview.agentUsage.turns),
                tokens: formatCompactNumber(totalAgentTokens, locale),
                failed: number(overview.agentUsage.failedTurns),
              })}
            </span>
          }
        />
        <AdminMetric
          icon={Activity}
          label={t("analyticsPlatformRequests")}
          value={
            <span className="inline-flex flex-wrap items-baseline gap-2">
              <span>{number(combinedRequests)}</span>
              <DeltaTag
                current={combinedRequests}
                previous={prevCombinedRequests}
              />
            </span>
          }
          href={adminHref("/admin/logs", {
            tab: "mcp",
            since: windowSince,
            until: windowUntil,
          })}
          note={
            <span className={combinedErrors ? "text-destructive" : undefined}>
              {t("overviewRequestStats", {
                errorRate: combinedRequests
                  ? percent.format(combinedErrors / combinedRequests)
                  : "—",
                p95: combinedRequests ? number(combinedP95) : "—",
              })}
            </span>
          }
        />
        <AdminMetric
          icon={AlertTriangle}
          label={ops("needsAttention")}
          value={number(totalAttention)}
          valueClassName={totalAttention > 0 ? "text-destructive" : undefined}
          href="#needs-attention"
          note={t("analyticsAttentionNote", {
            deployments: number(overview.attention.abnormalCount),
            feedback: number(overview.attention.openFeedbackCount),
          })}
        />
        <AdminMetric
          icon={Users}
          label={t("overviewAccess")}
          value={`${number(overview.counts.users)} / ${number(overview.counts.workspaces)}`}
          href="/admin/workspaces"
          note={t("analyticsActiveWorkspacesNote", {
            active: number(overview.counts.activeWorkspaces),
            newUsers: number(overview.counts.newUsersInWindow),
          })}
        />
      </section>

      <AdminOverviewTrends
        activityBuckets={activityBuckets}
        costBuckets={costBuckets}
      />

      <div className="grid min-w-0 gap-8 xl:grid-cols-2">
        <AdminPanel
          title={t("analyticsTopWorkspaces")}
          actions={
            <ButtonLink href="/admin/workspaces" variant="ghost" size="sm">
              {t("analyticsViewAll")}
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </ButtonLink>
          }
          padded={false}
        >
          {overview.topWorkspaces.length ? (
            <ul className="divide-y divide-border">
              {overview.topWorkspaces.map((ws) => {
                const weight = workspaceUsesTokens
                  ? ws.totalTokens
                  : ws.turns || ws.logErrors;
                const pct =
                  maxWorkspaceWeight > 0 && weight > 0
                    ? Math.max(
                        4,
                        Math.round((weight / maxWorkspaceWeight) * 100),
                      )
                    : 0;
                return (
                  <li key={ws.workspaceId} className="space-y-1.5 py-3">
                    <div className="flex min-w-0 items-center justify-between gap-3 text-sm">
                      <Link
                        href={
                          ws.exists
                            ? adminHref(`/admin/workspaces/${ws.workspaceId}`, {
                                returnTo: selfHref,
                              })
                            : adminHref("/admin/logs", {
                                tab: "all",
                                workspaceId: ws.workspaceId,
                                since: windowSince,
                                until: windowUntil,
                                returnTo: selfHref,
                              })
                        }
                        className="min-w-0 truncate font-medium hover:underline"
                      >
                        {ws.name}
                      </Link>
                      <div className="flex shrink-0 items-center gap-3 font-mono text-xs tabular-nums">
                        <span className="font-medium text-foreground">
                          {formatAdminUsd(ws.costUsd)}
                        </span>
                        <span className="text-muted-foreground">
                          {t("analyticsTurnsCount", {
                            count: number(ws.turns),
                          })}
                        </span>
                        {ws.logErrors > 0 ? (
                          <Link
                            href={adminHref("/admin/logs", {
                              tab: "all",
                              workspaceId: ws.workspaceId,
                              outcome: "error",
                              since: windowSince,
                              until: windowUntil,
                              returnTo: selfHref,
                            })}
                            className="font-medium text-destructive hover:underline"
                          >
                            {t("analyticsErrorsCount", {
                              count: number(ws.logErrors),
                            })}
                          </Link>
                        ) : null}
                      </div>
                    </div>
                    <div className="flex items-center gap-3">
                      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                        <div
                          className={`h-full rounded-full ${
                            ws.failedTurns > 0 || ws.logErrors > 0
                              ? "bg-amber-500/80 dark:bg-amber-400/75"
                              : "bg-foreground/55"
                          }`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                        {formatCompactNumber(ws.totalTokens, locale)} tok
                      </span>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="py-6 text-sm text-muted-foreground">
              {t("analyticsNoWorkspaceActivity")}
            </p>
          )}
        </AdminPanel>

        <AdminPanel
          title={t("analyticsTopModels")}
          actions={
            <ButtonLink
              href={`/admin/performance?dimension=model&range=${range === "30d" ? "7d" : range}`}
              variant="ghost"
              size="sm"
            >
              {t("adminNavPerformance")}
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </ButtonLink>
          }
          padded={false}
        >
          {overview.topModels.length ? (
            <ul className="divide-y divide-border">
              {overview.topModels.map((item) => {
                const weight = modelUsesTokens ? item.totalTokens : item.turns;
                const pct =
                  maxModelWeight > 0 && weight > 0
                    ? Math.max(4, Math.round((weight / maxModelWeight) * 100))
                    : 0;
                const failRate = item.turns ? item.failedTurns / item.turns : 0;
                return (
                  <li key={item.model} className="space-y-1.5 py-3">
                    <div className="flex min-w-0 items-center justify-between gap-3 text-sm">
                      <Link
                        href={adminHref("/admin/logs", {
                          tab: "all",
                          model:
                            item.model === "unknown" ? undefined : item.model,
                          since: windowSince,
                          until: windowUntil,
                          returnTo: selfHref,
                        })}
                        className="inline-flex min-w-0 items-center gap-1.5 font-mono text-xs font-medium hover:underline"
                      >
                        <Cpu
                          className="size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <span className="truncate">{item.model}</span>
                      </Link>
                      <div className="flex shrink-0 items-center gap-3 font-mono text-xs tabular-nums">
                        <span className="font-medium text-foreground">
                          {formatAdminUsd(item.costUsd)}
                        </span>
                        <span className="text-muted-foreground">
                          {t("analyticsTurnsCount", {
                            count: number(item.turns),
                          })}
                        </span>
                        {item.failedTurns > 0 ? (
                          <span className="font-medium text-destructive">
                            {percent.format(failRate)}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <div className="flex items-center gap-3">
                      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                        <div
                          className={`h-full rounded-full ${
                            failRate >= 0.1
                              ? "bg-destructive/80"
                              : "bg-foreground/55"
                          }`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                        {formatCompactNumber(item.totalTokens, locale)} tok
                      </span>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="py-6 text-sm text-muted-foreground">
              {t("analyticsNoModelActivity")}
            </p>
          )}
        </AdminPanel>
      </div>

      <div id="needs-attention" className="scroll-mt-6">
        <AdminPanel
          title={ops("needsAttention")}
          actions={
            overview.attention.openFeedbackCount > 0 ? (
              <ButtonLink
                href="/admin/feedback?status=open"
                variant="ghost"
                size="sm"
              >
                <Flag className="size-3.5" aria-hidden="true" />
                {t("analyticsOpenFeedback", {
                  count: overview.attention.openFeedbackCount,
                })}
              </ButtonLink>
            ) : undefined
          }
          padded={false}
        >
          <div className="grid min-w-0 gap-6 xl:grid-cols-2">
            <div className="min-w-0">
              <ul className="divide-y divide-border">
                {overview.attention.unavailableWorkspaces ? (
                  <li>
                    <Link
                      href="/admin/workspaces?status=delete_failed"
                      className="flex items-center justify-between gap-3 py-3 text-sm hover:underline"
                    >
                      <span>
                        {t("workspaces")} / {ops("delete_failed")}
                      </span>
                      <AdminBadge tone="danger">
                        {number(overview.attention.unavailableWorkspaces)}
                      </AdminBadge>
                    </Link>
                  </li>
                ) : null}
                {overview.attention.abnormalDeployments.map((deployment) => (
                  <li key={deployment.id}>
                    <Link
                      href={adminHref("/admin/logs", {
                        tab: "all",
                        deploymentId: deployment.id,
                        workspaceId: deployment.workspaceId,
                        returnTo: selfHref,
                      })}
                      className="flex min-w-0 items-center justify-between gap-3 py-3 hover:underline"
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-medium">
                          {deployment.name ?? deployment.id}
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {deployment.workspace.name}
                        </span>
                      </span>
                      <AdminBadge tone="danger">
                        {deploymentLabels[deployment.status] ??
                          deployment.status}
                      </AdminBadge>
                    </Link>
                  </li>
                ))}
                {overview.attention.topOpenFeedbacks.map((item) => (
                  <li key={item.id}>
                    <Link
                      href={adminHref(`/admin/feedback/${item.id}`, {
                        returnTo: "/admin/feedback?status=open",
                      })}
                      className="flex min-w-0 items-center justify-between gap-3 py-3 hover:underline"
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-medium">
                          {item.title}
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {fb(`sources.${item.source}`)}
                          {item.workspace ? ` · ${item.workspace.name}` : ""}
                        </span>
                      </span>
                      <AdminBadge
                        tone={item.source === "system" ? "danger" : "warning"}
                      >
                        {t("logsOccurrences", { count: item.occurrences })}
                      </AdminBadge>
                    </Link>
                  </li>
                ))}
              </ul>
              {!overview.attention.abnormalCount &&
              !overview.attention.unavailableWorkspaces &&
              !overview.attention.topOpenFeedbacks.length ? (
                <p className="py-4 text-sm text-muted-foreground">
                  {ops("noPendingWork")}
                </p>
              ) : null}
            </div>
            <div className="min-w-0">
              <h3 className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                {t("logsErrors")}
                <span className="font-normal text-muted-foreground">
                  {t(`logsRange_${overview.window.hours}`)}
                </span>
              </h3>
              {overview.errorGroups.length ? (
                <ul className="mt-2 divide-y divide-border">
                  {overview.errorGroups.map((group) => (
                    <li
                      key={JSON.stringify([
                        group.eventName,
                        group.outcome,
                        group.errorType,
                        group.errorCode,
                      ])}
                    >
                      <Link
                        href={adminHref("/admin/logs", {
                          tab: "all",
                          eventName: group.eventName,
                          outcome: group.outcome,
                          errorType: group.errorType ?? undefined,
                          errorCode: group.errorCode ?? undefined,
                          since: windowSince,
                          until: windowUntil,
                          returnTo: selfHref,
                        })}
                        className="flex min-w-0 flex-wrap items-center gap-3 py-3 hover:text-destructive"
                      >
                        <span className="min-w-0 flex-1 basis-44">
                          <code className="block [overflow-wrap:anywhere] text-xs font-medium">
                            {group.errorType ?? group.eventName}
                            {group.errorCode ? ` / ${group.errorCode}` : ""}
                          </code>
                          <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                            {group.errorType ? (
                              <code className="[overflow-wrap:anywhere]">
                                {group.eventName}
                              </code>
                            ) : null}
                            {group.workspaces > 0 ? (
                              <span>
                                {t("logsAffectedWorkspaces", {
                                  count: group.workspaces,
                                })}
                              </span>
                            ) : null}
                          </span>
                        </span>
                        <span className="flex shrink-0 items-center gap-2">
                          <LogTimestamp date={group.last} compact />
                          <AdminBadge tone="danger">
                            {t("logsOccurrences", { count: group.count })}
                          </AdminBadge>
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="py-4 text-sm text-muted-foreground">
                  {ops("noErrors")}
                </p>
              )}
            </div>
          </div>
        </AdminPanel>
      </div>

      <LogHealth health={health} />

      <div className="grid min-w-0 gap-8 xl:grid-cols-[minmax(0,1.5fr)_minmax(18rem,1fr)]">
        <AdminPanel title={t("logsRecentRequests")} padded={false}>
          {overview.recentRequests.length ? (
            <DashboardTable
              ariaLabel={t("logsRecentRequests")}
              minWidth="40rem"
              selectable={false}
              headers={[
                { label: t("logsTime") },
                { label: t("logsOperation") },
                { label: t("logsUserClient") },
                { label: t("logsResult") },
                { label: t("logsDuration"), align: "right" },
              ]}
              rows={overview.recentRequests.map((event) => ({
                id: event.id,
                cells: [
                  <LogTimestamp key="time" date={event.createdAt} />,
                  <Link
                    key="operation"
                    href={adminHref(`/admin/logs/${event.id}`, {
                      returnTo: selfHref,
                    })}
                    className="block min-w-0 max-w-56 hover:underline"
                  >
                    <span className="block text-xs text-muted-foreground">
                      {event.domain === "a2a" ? "A2A" : "MCP"}
                    </span>
                    <span className="block truncate font-medium">
                      {event.toolName ?? event.rpcMethod ?? event.eventName}
                    </span>
                  </Link>,
                  <span key="caller" className="block max-w-48 truncate">
                    {event.actorName ??
                      event.actorId ??
                      event.clientId ??
                      t("logsUnknownCaller")}
                  </span>,
                  <LogOutcomeBadge key="outcome" outcome={event.outcome} />,
                  <span
                    key="duration"
                    className="whitespace-nowrap tabular-nums"
                  >
                    {event.durationMs === null
                      ? "—"
                      : `${number(event.durationMs)} ms`}
                  </span>,
                ],
              }))}
            />
          ) : (
            <p className="py-6 text-sm text-muted-foreground">
              {t("noRequestData")}
            </p>
          )}
        </AdminPanel>

        <div className="min-w-0 space-y-8">
          <AdminPanel title={t("analyticsPlatformInventory")} padded={false}>
            <dl className="grid grid-cols-2 gap-px border-y border-border bg-border text-sm sm:grid-cols-3">
              {[
                [t("agents"), overview.counts.agents],
                [ops("sandboxes"), overview.counts.sandboxes],
                [t("deployments"), deployTotal],
                [t("analyticsSkills"), overview.counts.installedSkills],
                [t("analyticsProviders"), overview.counts.providers],
                [t("suspended"), overview.counts.suspended],
              ].map(([label, val]) => (
                <div
                  key={String(label)}
                  className="bg-background px-3 py-3 tabular-nums"
                >
                  <dt className="truncate text-xs text-muted-foreground">
                    {label}
                  </dt>
                  <dd className="mt-1 text-base font-semibold text-foreground">
                    {number(Number(val))}
                  </dd>
                </div>
              ))}
            </dl>
          </AdminPanel>

          <AdminPanel
            title={t("recentSignups")}
            actions={
              <ButtonLink href="/admin/users" variant="ghost" size="sm">
                {t("overviewAllUsers")}
                <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </ButtonLink>
            }
            padded={false}
          >
            {overview.recentUsers.length ? (
              <ul className="divide-y divide-border">
                {overview.recentUsers.map((user) => (
                  <li key={user.id}>
                    <Link
                      href={`/admin/users/${user.id}`}
                      className="flex min-h-12 items-center justify-between gap-3 py-3 hover:underline"
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-medium">
                          {user.name ?? user.email}
                        </span>
                        {user.name ? (
                          <span className="block truncate text-xs text-muted-foreground">
                            {user.email}
                          </span>
                        ) : null}
                      </span>
                      <span className="flex shrink-0 items-center gap-2">
                        {user.role === "admin" ? (
                          <AdminBadge tone="info">{t("admin")}</AdminBadge>
                        ) : null}
                        {user.status === "suspended" ? (
                          <AdminBadge tone="warning">
                            {t("suspended")}
                          </AdminBadge>
                        ) : null}
                        <time
                          dateTime={user.createdAt.toISOString()}
                          className="hidden text-xs text-muted-foreground sm:block"
                        >
                          {formatInTimeZone(
                            user.createdAt,
                            timeZone,
                            { month: "short", day: "numeric" },
                            locale,
                          )}
                        </time>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="py-6 text-sm text-muted-foreground">
                {t("noRecentSignups")}
              </p>
            )}
          </AdminPanel>
        </div>
      </div>
    </AdminPage>
  );
}
