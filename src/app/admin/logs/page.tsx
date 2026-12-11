/* DashboardTable consumes cell arrays as indexed values. */

import { Button, ButtonLink } from "@/components/motion/button";
import {
  CenterMorphModal,
  CenterMorphModalContent,
  CenterMorphModalTrigger,
} from "@/components/motion/center-morph-modal";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getLocale, getTranslations } from "next-intl/server";
import {
  ArrowDown,
  ChevronRight,
  CircleAlert,
  Clock3,
  Download,
  Gauge,
  RefreshCw,
  ScrollText,
} from "lucide-react";
import { DashboardTable } from "@/components/dashboard/DashboardUI";
import { TabBar } from "@/components/dashboard/TabBar";
import { CopyButton } from "@/components/dashboard/CopyButton";
import { DialogBody, DialogHeader } from "@/components/dashboard/dialog";
import type { Prisma } from "@prisma/client";
import { resolveUserTimeZone } from "@/lib/timezone";
import { requireAdmin } from "@/lib/auth/admin";
import { db } from "@/lib/db";
import {
  AdminBadge,
  AdminEmptyState,
  AdminPage,
  AdminPageHeader,
} from "@/components/admin/AdminUI";
import { AdminErrorGroups } from "@/components/admin/AdminErrorGroups";
import { AdminHistogram } from "@/components/admin/AdminHistogram";
import { LogFilters } from "@/components/admin/LogFilters";
import { LogOutcomeBadge, LogTimestamp } from "@/components/admin/LogUI";
import {
  aggregateLogs,
  auditWhere,
  authorizeLogs,
  cursorWhere,
  getA2aMetadata,
  getErrorGroups,
  getLogHistogram,
  listLogEvents,
  logCursor,
  resolveLogFilters,
} from "@/lib/observability/queries";
import type { LogFilters as LogFilterValues } from "@/lib/observability/queries";
import { z } from "zod";
import { adminHref, adminReturnHref } from "@/lib/admin/navigation";
import { LogExplorer } from "@/components/observability/LogExplorer";

export const dynamic = "force-dynamic";

const tabs = [
  { value: "all" },
  { value: "runs" },
  { value: "mcp" },
  { value: "tools" },
  { value: "internal" },
  { value: "a2a" },
  { value: "audit" },
] as const;
export default async function AdminLogsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const admin = await requireAdmin();
  const [t, common, locale] = await Promise.all([
    getTranslations("admin"),
    getTranslations("common"),
    getLocale(),
  ]);
  const raw = Object.fromEntries(
    Object.entries(await searchParams).filter(([, value]) => Boolean(value)),
  );
  if (["http", "agent", "runtime"].includes(raw.tab ?? "")) {
    const legacyQuery = new URLSearchParams(
      Object.entries(raw) as Array<[string, string]>,
    );
    legacyQuery.set("domain", raw.tab ?? "");
    legacyQuery.set("tab", "all");
    redirect(`/admin/logs?${legacyQuery}`);
  }
  const tab = tabs.find(({ value }) => value === raw.tab)?.value ?? "all";
  const protocol =
    tab === "runs" ||
    tab === "mcp" ||
    tab === "a2a" ||
    tab === "internal" ||
    tab === "tools";
  const protocolDomain =
    tab === "a2a" ? "a2a" : tab === "tools" || tab === "runs" ? "agent" : "mcp";
  let filters: LogFilterValues;
  try {
    const durations: Record<string, number> = {
      "1h": 3600_000,
      "24h": 86400_000,
      "7d": 7 * 86400_000,
      "30d": 30 * 86400_000,
    };
    const until = raw.until ?? new Date().toISOString();
    if (protocol && !Number.isFinite(Date.parse(until)))
      throw new z.ZodError([]);
    filters = resolveLogFilters({
      ...raw,
      tab: protocol ? undefined : tab,
      ...(protocol
        ? {
            domain: protocolDomain,
            cursor: undefined,
            rpcMethod: raw.method,
            since:
              raw.since ??
              new Date(
                Date.parse(until) -
                  (durations[raw.range ?? "24h"] ?? 86400_000),
              ).toISOString(),
            until,
          }
        : {}),
    });
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    return (
      <AdminPage>
        <AdminPageHeader title={t("logsTitle")} />
        <p role="alert" className="text-sm text-destructive">
          {t("logsInvalidFilter")}
        </p>
        <ButtonLink href="/admin/logs" variant="secondary" size="md">
          {t("logsReset")}
        </ButtonLink>
      </AdminPage>
    );
  }
  const observedAt = Date.now();
  const scope = { adminId: admin.id };
  await authorizeLogs(scope);
  const auditFilter = auditWhere(filters);
  const [events, audits, groups, stats, histogram, auditCount] =
    await Promise.all([
      tab !== "audit" && !protocol ? listLogEvents(scope, filters) : null,
      tab === "audit"
        ? db.auditEvent.findMany({
            where: {
              AND: [
                auditFilter,
                cursorWhere(filters.cursor) as Prisma.AuditEventWhereInput,
              ],
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: 51,
          })
        : null,
      tab === "all" ? getErrorGroups(scope, filters) : [],
      tab === "all" ? aggregateLogs(filters) : null,
      tab === "all" ? getLogHistogram(scope, filters, 32) : [],
      tab === "audit" ? db.auditEvent.count({ where: auditFilter }) : 0,
    ]);
  const [workspaceOptions, deployments, agents] = protocol
    ? await Promise.all([
        db.workspace.findMany({
          select: { id: true, name: true },
          orderBy: { name: "asc" },
        }),
        db.deployment.findMany({
          where: raw.workspaceId ? { workspaceId: raw.workspaceId } : {},
          select: { id: true, name: true },
          orderBy: { name: "asc" },
        }),
        db.agent.findMany({
          where: raw.workspaceId ? { workspaceId: raw.workspaceId } : {},
          select: { id: true, name: true },
          orderBy: { name: "asc" },
        }),
      ])
    : [[], [], []];
  const visibleAudits = audits?.slice(0, 50);
  const workspaceIds = [
    ...new Set([
      ...(events?.rows ?? visibleAudits ?? []).flatMap((row) =>
        row.workspaceId ? [row.workspaceId] : [],
      ),
      ...(visibleAudits ?? [])
        .filter((row) => row.targetType === "workspace")
        .map((row) => row.targetId),
    ]),
  ];
  const workspaces = new Map(
    (workspaceIds.length
      ? await db.workspace.findMany({
          where: { id: { in: workspaceIds } },
          select: { id: true, name: true },
        })
      : []
    ).map((workspace) => [workspace.id, workspace.name]),
  );
  const userIds = [
    ...new Set([
      ...(events?.rows ?? []).flatMap((row) =>
        row.actorId ? [row.actorId] : [],
      ),
      ...(visibleAudits ?? []).flatMap((row) => [
        row.actorId,
        ...(row.targetType === "user" ? [row.targetId] : []),
      ]),
    ]),
  ];
  const users = new Map(
    (userIds.length
      ? await db.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true, email: true },
        })
      : []
    ).map((user) => [user.id, user.name ?? user.email]),
  );
  const query = new URLSearchParams(
    Object.entries(raw) as Array<[string, string]>,
  );
  const exportQuery = new URLSearchParams(query);
  if (protocol) {
    query.set("domain", protocolDomain);
    query.delete("cursor");
    if (raw.method) query.set("rpcMethod", raw.method);
    exportQuery.set("domain", protocolDomain);
    exportQuery.delete("cursor");
    if (raw.method) exportQuery.set("rpcMethod", raw.method);
    if (raw.tool) exportQuery.set("toolName", raw.tool);
    if (tab === "tools") exportQuery.set("eventName", "sandbox.tool");
    else if (tab === "internal") exportQuery.set("eventName", "mcp.internal");
    else if (tab === "mcp")
      exportQuery.set("eventNames", "gateway.request,mcp.rpc");
  }
  exportQuery.set("since", filters.since.toISOString());
  exportQuery.set("until", filters.until.toISOString());
  query.set("since", filters.since.toISOString());
  query.set("until", filters.until.toISOString());
  const listHref = `/admin/logs?${query}`;
  const detailHref = (id: string) =>
    adminHref(`/admin/logs/${id}`, { returnTo: listHref });
  const next =
    events?.nextCursor ??
    (audits && audits.length > 50 ? logCursor(audits[49]) : null);
  const nextQuery = new URLSearchParams(query);
  if (next) nextQuery.set("cursor", next);
  const refreshQuery = new URLSearchParams(
    Object.entries(raw).filter(
      ([key]) => !["cursor", "until"].includes(key),
    ) as Array<[string, string]>,
  );
  const number = (value: number) => value.toLocaleString(locale);
  const rowCount = events?.rows.length ?? visibleAudits?.length ?? 0;
  const timeZone = resolveUserTimeZone(admin);
  const windowFormat = new Intl.DateTimeFormat(locale, {
    timeZone,
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

  const tabQuery: Record<string, string | undefined> = {};
  for (const key of [
    "q",
    "workspaceId",
    "actorId",
    "requestId",
    "traceId",
    "since",
    "until",
  ]) {
    if (raw[key]) tabQuery[key] = raw[key];
  }

  const errorGroupItems = groups.map((group) => {
    const groupQuery = new URLSearchParams(query);
    groupQuery.set("tab", "all");
    for (const key of ["cursor", "errorType", "errorCode"])
      groupQuery.delete(key);
    groupQuery.set("eventName", group.eventName);
    groupQuery.set("outcome", group.outcome);
    if (group.errorType) groupQuery.set("errorType", group.errorType);
    if (group.errorCode) groupQuery.set("errorCode", group.errorCode);
    return {
      key: JSON.stringify([
        group.eventName,
        group.outcome,
        group.errorType,
        group.errorCode,
      ]),
      title: `${group.errorType ?? group.eventName}${group.errorCode ? ` / ${group.errorCode}` : ""}`,
      eventName: group.eventName,
      lastIso: group.last.toISOString(),
      firstIso: group.first.toISOString(),
      workspaces: group.workspaces,
      count: group.count,
      href: `/admin/logs?${groupQuery}`,
    };
  });

  return (
    <AdminPage className="space-y-4">
      <AdminPageHeader
        title={t("logsTitle")}
        backHref={
          raw.returnTo ? adminReturnHref(raw.returnTo, "/admin") : undefined
        }
        backLabel={common("back")}
        actions={
          <>
            <ButtonLink
              href={`/api/v1/admin/logs/export?${exportQuery}`}
              title={t("logsExport")}
              variant="secondary"
              size="sm"
            >
              <Download className="size-3.5" aria-hidden="true" />
              {t("logsExportShort")}
            </ButtonLink>
            <ButtonLink
              href={`/admin/logs?${refreshQuery}`}
              aria-label={t("logsRefresh")}
              title={t("logsRefresh")}
              variant="secondary"
              size="icon"
              className="size-8"
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
            </ButtonLink>
          </>
        }
      />

      <TabBar
        ariaLabel={t("logsViews")}
        basePath="/admin/logs"
        current={tab}
        query={tabQuery}
        tabs={tabs.map(({ value }) => ({
          key: value,
          label: t(`logsTab_${value}`),
        }))}
      />

      {!protocol && (
        <LogFilters
          tab={tab === "audit" ? "audit" : "all"}
          raw={raw}
          filters={filters}
          observedAt={observedAt}
        />
      )}

      {tab === "all" && stats ? (
        <section
          aria-label={t("logsSummary")}
          className="rounded-xl border border-border bg-card/30"
        >
          <div className="grid grid-cols-2 divide-x divide-y divide-border sm:grid-cols-4 sm:divide-y-0">
            <div className="flex items-center justify-between gap-2 px-4 py-2.5">
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <ScrollText className="size-3.5 shrink-0" aria-hidden="true" />
                {t("logsTotal")}
              </span>
              <strong className="text-sm font-semibold tabular-nums">
                {number(stats.total)}
              </strong>
            </div>
            <div className="flex items-center justify-between gap-2 px-4 py-2.5">
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />
                {t("logsFailures")}
              </span>
              <strong
                className={`text-sm font-semibold tabular-nums ${stats.errors ? "text-destructive" : ""}`}
              >
                {number(stats.errors)}
              </strong>
            </div>
            <div className="flex items-center justify-between gap-2 px-4 py-2.5">
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Gauge className="size-3.5 shrink-0" aria-hidden="true" />
                {t("logsErrorRate")}
              </span>
              <strong className="text-sm font-semibold tabular-nums">
                {stats.total
                  ? `${((stats.errors / stats.total) * 100).toFixed(1)}%`
                  : "—"}
              </strong>
            </div>
            <div className="flex items-center justify-between gap-2 px-4 py-2.5">
              <span
                className="flex items-center gap-1.5 text-xs text-muted-foreground"
                title={t("logsAverage", { value: number(stats.avgMs) })}
              >
                <Clock3 className="size-3.5 shrink-0" aria-hidden="true" />
                {t("p95Latency")}
              </span>
              <strong className="text-sm font-semibold tabular-nums">
                {stats.total ? `${number(stats.p95Ms)} ms` : "—"}
              </strong>
            </div>
          </div>
          {histogram.length > 0 ? (
            <div className="border-t border-border px-4 py-3">
              <AdminHistogram
                ariaLabel={t("analyticsLogHistogram")}
                heightClass="h-16"
                buckets={histogram.map((bucket) => {
                  const bucketQuery = new URLSearchParams(query);
                  bucketQuery.delete("cursor");
                  bucketQuery.set("since", bucket.start);
                  bucketQuery.set("until", bucket.end);
                  return {
                    start: bucket.start,
                    end: bucket.end,
                    value: bucket.total,
                    errorValue: bucket.errors,
                    href: `/admin/logs?${bucketQuery}`,
                  };
                })}
              />
            </div>
          ) : null}
        </section>
      ) : null}

      {tab === "all" && errorGroupItems.length > 0 ? (
        <AdminErrorGroups groups={errorGroupItems} />
      ) : null}
      {protocol ? (
        <LogExplorer
          key={`${raw.workspaceId ?? "all"}:${tab}`}
          kind={tab === "a2a" || tab === "runs" ? tab : "mcp"}
          source={tab === "internal" || tab === "tools" ? tab : undefined}
          admin
          params={raw}
          workspaces={workspaceOptions}
          deployments={deployments.map((item) => ({
            ...item,
            name: item.name ?? item.id.slice(0, 12),
          }))}
          agents={agents}
        />
      ) : (
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-sm font-semibold">
              {t(tab === "audit" ? "logsTab_audit" : "logsEvents")}
              <AdminBadge>{number(stats?.total ?? auditCount)}</AdminBadge>
            </h2>
            <span className="text-xs text-muted-foreground">
              {windowFormat.format(filters.since)} -{" "}
              {windowFormat.format(filters.until)}
            </span>
          </div>
          {rowCount ? (
            <DashboardTable
              ariaLabel={t("logsEvents")}
              minWidth="52rem"
              className="rounded-xl"
              selectable={false}
              adjustableColumns={false}
              headers={[
                { label: t("logsTime"), width: "9rem" },
                { label: t(tab === "audit" ? "logsResult" : "logsOperation") },
                {
                  label: t(tab === "audit" ? "logsEvent" : "logsCallerTarget"),
                  width: "15rem",
                },
                {
                  label: t(tab === "audit" ? "logsResource" : "logsResult"),
                  width: "8rem",
                },
                {
                  label:
                    tab === "audit"
                      ? t("logFields.actorId")
                      : t("logsDuration"),
                  align: "right",
                },
                { label: <span className="sr-only">{t("logsDetails")}</span> },
              ]}
              rows={[
                ...(events?.rows.map((row) => {
                  const a2a = getA2aMetadata(row.attributes);
                  const caller = row.actorId
                    ? (users.get(row.actorId) ?? row.actorId)
                    : a2a?.clientId
                      ? `${t("logsServiceClient")}: ${a2a.clientId}`
                      : "—";
                  const target =
                    row.agentId ??
                    a2a?.endpointId ??
                    a2a?.remoteAgentId ??
                    row.deploymentId;
                  return {
                    id: row.id,
                    cells: [
                      <LogTimestamp key="time" date={row.createdAt} />,
                      <div key="operation" className="min-w-0 max-w-sm">
                        <Link
                          href={detailHref(row.id)}
                          className="block truncate font-medium text-foreground hover:text-primary hover:underline"
                        >
                          {row.rpcMethod ??
                            row.toolName ??
                            (row.eventName === "http.request" && row.path
                              ? `${row.method ?? ""} ${row.path}`.trim()
                              : row.eventName)}
                        </Link>
                        <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                          <span>
                            {t.has(`logDomains.${row.domain}`)
                              ? t(`logDomains.${row.domain}`)
                              : row.domain}
                            {a2a
                              ? ` · ${t(`logsDirections.${a2a.direction}`)}`
                              : ""}
                          </span>
                          {row.requestId ? (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono">
                                {row.requestId.slice(0, 8)}
                              </span>
                              <CopyButton
                                text={row.requestId}
                                label={t("logFields.requestId")}
                                iconOnly
                              />
                            </>
                          ) : null}
                        </div>
                      </div>,
                      <div
                        key="caller-target"
                        className="min-w-0 max-w-60 text-xs"
                      >
                        <span className="block truncate text-foreground">
                          {caller}
                        </span>
                        <span className="mt-0.5 flex items-center gap-1.5 truncate text-muted-foreground">
                          {row.workspaceId ? (
                            <Link
                              href={adminHref(
                                `/admin/workspaces/${row.workspaceId}`,
                                { returnTo: listHref },
                              )}
                              className="truncate hover:text-foreground hover:underline"
                            >
                              {workspaces.get(row.workspaceId) ??
                                row.workspaceId}
                            </Link>
                          ) : null}
                          {row.workspaceId && target ? (
                            <span aria-hidden="true">·</span>
                          ) : null}
                          {target ? (
                            <span className="truncate font-mono">{target}</span>
                          ) : null}
                        </span>
                      </div>,
                      <div
                        key="outcome"
                        className="flex flex-wrap items-center gap-1.5"
                      >
                        <LogOutcomeBadge outcome={row.outcome} />
                        {row.httpStatus !== null &&
                        row.httpStatus !== undefined ? (
                          <span className="font-mono text-xs tabular-nums text-muted-foreground">
                            {row.httpStatus}
                          </span>
                        ) : null}
                      </div>,
                      <span key="duration" className="tabular-nums">
                        {row.durationMs == null
                          ? "—"
                          : `${number(row.durationMs)} ms`}
                      </span>,
                      <div
                        key="detail"
                        className="flex items-center justify-end gap-1.5"
                      >
                        {row.detailState !== "unavailable" && (
                          <AdminBadge>
                            {t(`logsDetailStates.${row.detailState}`)}
                          </AdminBadge>
                        )}
                        <ButtonLink
                          href={detailHref(row.id)}
                          aria-label={t("logsDetails")}
                          variant="ghost"
                          size="icon"
                          className="size-7"
                        >
                          <ChevronRight className="size-4" aria-hidden="true" />
                        </ButtonLink>
                      </div>,
                    ],
                  };
                }) ?? []),
                ...(visibleAudits?.map((row) => ({
                  id: row.id,
                  cells: [
                    <>
                      {" "}
                      <LogTimestamp date={row.createdAt} />{" "}
                    </>,
                    <>
                      {" "}
                      <LogOutcomeBadge outcome={row.outcome} />{" "}
                    </>,
                    <div key="action" className="min-w-0 max-w-sm">
                      <CenterMorphModal>
                        <CenterMorphModalTrigger>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="max-w-full"
                          >
                            <span className="truncate">{row.action}</span>
                          </Button>
                        </CenterMorphModalTrigger>
                        <CenterMorphModalContent
                          ariaLabel={row.action}
                          closeButtonLabel={t("cancel")}
                          className="max-w-2xl"
                        >
                          <DialogHeader title={row.action} />
                          <DialogBody className="pt-0">
                            <pre
                              // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users must be able to scroll long audit changes.
                              tabIndex={0}
                              className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-all font-mono text-xs leading-6"
                            >
                              {JSON.stringify(
                                {
                                  actorId: row.actorId,
                                  requestId: row.requestId,
                                  traceId: row.traceId,
                                  changes: row.changes,
                                },
                                null,
                                2,
                              )}
                            </pre>
                          </DialogBody>
                        </CenterMorphModalContent>
                      </CenterMorphModal>
                    </div>,
                    <div key="target" className="min-w-0 max-w-48">
                      {" "}
                      <span className="block text-xs font-medium">
                        {row.targetType}
                      </span>
                      {row.targetType === "user" && users.has(row.targetId) ? (
                        <Link
                          href={adminHref(`/admin/users/${row.targetId}`, {
                            returnTo: listHref,
                          })}
                          className="mt-1 block truncate text-xs hover:underline"
                        >
                          {users.get(row.targetId)}
                        </Link>
                      ) : row.targetType === "workspace" &&
                        workspaces.has(row.targetId) ? (
                        <Link
                          href={adminHref(`/admin/workspaces/${row.targetId}`, {
                            returnTo: listHref,
                          })}
                          className="mt-1 block truncate text-xs hover:underline"
                        >
                          {workspaces.get(row.targetId)}
                        </Link>
                      ) : (
                        <span
                          className="mt-1 block truncate font-mono text-xs text-muted-foreground"
                          title={row.targetId}
                        >
                          {row.targetId}
                        </span>
                      )}{" "}
                    </div>,
                    <div key="actor" className="min-w-0 max-w-40">
                      {users.has(row.actorId) ? (
                        <Link
                          href={adminHref(`/admin/users/${row.actorId}`, {
                            returnTo: listHref,
                          })}
                          className="hover:underline"
                        >
                          {users.get(row.actorId)}
                        </Link>
                      ) : (
                        row.actorId
                      )}
                    </div>,
                    null,
                  ],
                })) ?? []),
              ]}
            />
          ) : (
            <AdminEmptyState
              icon={ScrollText}
              title={t("logsEmpty")}
              description={t("logsEmptyHint")}
              actions={
                <ButtonLink
                  href={`/admin/logs?tab=${tab}`}
                  variant="secondary"
                  size="md"
                >
                  {t("logsReset")}
                </ButtonLink>
              }
            />
          )}
          <nav
            aria-label={t("page")}
            className="flex flex-wrap items-center justify-between gap-3"
          >
            <span className="text-xs text-muted-foreground">
              {t("logsPageCount", { count: rowCount })}
            </span>
            {next ? (
              <ButtonLink
                href={`/admin/logs?${nextQuery}`}
                variant="secondary"
                size="md"
              >
                {t("logsNext")}
                <ArrowDown className="size-4" aria-hidden="true" />
              </ButtonLink>
            ) : null}
          </nav>
        </section>
      )}
    </AdminPage>
  );
}
