/* DashboardTable consumes cell arrays as indexed values. */

import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import {
  Activity,
  CircleAlert,
  Clock3,
  Gauge,
  Layers,
  Search,
} from "lucide-react";
import { requireAdmin } from "@/lib/auth/admin";
import { db } from "@/lib/db";
import { adminHref } from "@/lib/admin/navigation";
import {
  getPerformanceBreakdown,
  performanceDimensions,
} from "@/lib/observability/performance";
import {
  AdminEmptyState,
  AdminMetric,
  AdminPage,
  AdminPageHeader,
} from "@/components/admin/AdminUI";
import { LogTimestamp } from "@/components/admin/LogUI";
import { DashboardTable } from "@/components/dashboard/DashboardTable";
import { Button, ButtonLink } from "@/components/motion/button";
import { FormSelect } from "@/components/ui/FormSelect";

export const dynamic = "force-dynamic";

const ranges = [
  { value: "1h", hours: 1 },
  { value: "24h", hours: 24 },
  { value: "7d", hours: 168 },
  { value: "30d", hours: 720 },
] as const;
const sorts = ["p95", "count", "errors"] as const;

export default async function AdminPerformancePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const admin = await requireAdmin();
  const [t, locale, raw] = await Promise.all([
    getTranslations("admin"),
    getLocale(),
    searchParams,
  ]);
  const dimension =
    performanceDimensions.find((value) => value === raw.dimension) ?? "route";
  const range = ranges.find(({ value }) => value === raw.range) ?? ranges[1];
  const sort = sorts.find((value) => value === raw.sort) ?? "p95";
  const errorsOnly = raw.errorsOnly === "1";
  const workspaceId =
    typeof raw.workspaceId === "string"
      ? raw.workspaceId.trim() || undefined
      : undefined;
  if (workspaceId && workspaceId.length > 200) {
    return (
      <AdminPage>
        <AdminPageHeader title={t("adminNavPerformance")} />
        <p role="alert" className="text-sm text-destructive">
          {t("performanceInvalidFilter")}
        </p>
        <ButtonLink href="/admin/performance" variant="secondary">
          {t("logsReset")}
        </ButtonLink>
      </AdminPage>
    );
  }
  const until = new Date();
  const since = new Date(until.getTime() - range.hours * 3_600_000);
  const [workspaces, allRows] = await Promise.all([
    db.workspace.findMany({
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
    getPerformanceBreakdown(
      { adminId: admin.id },
      { dimension, since, until, workspaceId, sort },
    ),
  ]);
  const rows = errorsOnly ? allRows.filter((row) => row.errors > 0) : allRows;
  const query = new URLSearchParams({ dimension, range: range.value, sort });
  if (workspaceId) query.set("workspaceId", workspaceId);
  if (errorsOnly) query.set("errorsOnly", "1");
  const returnTo = `/admin/performance?${query}`;
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  });

  const totalCount = rows.reduce((sum, row) => sum + row.count, 0);
  const totalErrors = rows.reduce((sum, row) => sum + row.errors, 0);
  const maxP95 = rows.reduce(
    (max, row) => (row.p95Ms !== null && row.p95Ms > max ? row.p95Ms : max),
    0,
  );
  const failingGroups = allRows.filter((row) => row.errors > 0).length;

  const buildHref = (overrides: Record<string, string | null>) => {
    const next = new URLSearchParams(query);
    for (const [k, v] of Object.entries(overrides)) {
      if (v === null) next.delete(k);
      else next.set(k, v);
    }
    return `/admin/performance?${next}`;
  };

  return (
    <AdminPage>
      <AdminPageHeader
        title={t("adminNavPerformance")}
        actions={
          <nav
            aria-label={t("logsTimeRange")}
            className="inline-flex items-center gap-1 rounded-lg border border-border p-0.5"
          >
            {ranges.map((item) => (
              <ButtonLink
                key={item.value}
                href={buildHref({ range: item.value })}
                size="sm"
                variant={range.value === item.value ? "primary" : "ghost"}
                aria-current={range.value === item.value ? "page" : undefined}
              >
                {t(`logsRange_${item.hours}`)}
              </ButtonLink>
            ))}
          </nav>
        }
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <nav
          aria-label={t("performanceDimensions")}
          className="flex flex-wrap gap-1"
        >
          {performanceDimensions.map((value) => (
            <ButtonLink
              key={value}
              href={buildHref({ dimension: value })}
              variant={dimension === value ? "primary" : "ghost"}
              aria-current={dimension === value ? "page" : undefined}
            >
              {t(`performanceDimension_${value}`)}
            </ButtonLink>
          ))}
        </nav>
        <div className="flex flex-wrap items-center gap-1">
          {sorts.map((value) => (
            <ButtonLink
              key={value}
              href={buildHref({ sort: value })}
              size="sm"
              variant={sort === value ? "secondary" : "ghost"}
              aria-current={sort === value ? "page" : undefined}
            >
              {t(`performanceSort_${value}`)}
            </ButtonLink>
          ))}
          <ButtonLink
            href={buildHref({ errorsOnly: errorsOnly ? null : "1" })}
            size="sm"
            variant={errorsOnly ? "primary" : "ghost"}
            aria-current={errorsOnly ? "page" : undefined}
          >
            {t("performanceErrorsOnly", { count: failingGroups })}
          </ButtonLink>
        </div>
      </div>

      <form
        action="/admin/performance"
        method="get"
        key={query.toString()}
        className="flex flex-wrap items-end gap-3"
      >
        <input type="hidden" name="dimension" value={dimension} />
        <input type="hidden" name="range" value={range.value} />
        <input type="hidden" name="sort" value={sort} />
        {errorsOnly ? (
          <input type="hidden" name="errorsOnly" value="1" />
        ) : null}
        <div className="grid min-w-0 basis-full gap-1.5 sm:min-w-52 sm:basis-auto">
          <span className="text-xs font-medium">{t("workspaceColumn")}</span>
          <FormSelect
            name="workspaceId"
            label={t("workspaceColumn")}
            defaultValue={workspaceId ?? ""}
            className="sm:max-w-80"
            options={[
              { value: "", label: t("logsAll") },
              ...workspaces.map((workspace) => ({
                value: workspace.id,
                label: workspace.name,
              })),
              ...(workspaceId &&
              !workspaces.some((workspace) => workspace.id === workspaceId)
                ? [{ value: workspaceId, label: workspaceId }]
                : []),
            ]}
          />
        </div>
        <Button type="submit" variant="secondary">
          <Search className="size-4" aria-hidden="true" />
          {t("logsApplyFilters")}
        </Button>
        {workspaceId || errorsOnly ? (
          <ButtonLink
            href={`/admin/performance?dimension=${dimension}&range=${range.value}&sort=${sort}`}
            variant="ghost"
          >
            {t("logsReset")}
          </ButtonLink>
        ) : null}
      </form>

      <section className="grid grid-cols-2 gap-px border-y border-border bg-border xl:grid-cols-4">
        <AdminMetric
          icon={Activity}
          label={t("logsTotal")}
          value={totalCount.toLocaleString(locale)}
          note={t(`logsRange_${range.hours}`)}
        />
        <AdminMetric
          icon={CircleAlert}
          label={t("logsErrorRate")}
          value={totalCount ? percent.format(totalErrors / totalCount) : "—"}
          valueClassName={totalErrors ? "text-destructive" : undefined}
          note={t("analyticsErrorsCount", {
            count: totalErrors.toLocaleString(locale),
          })}
        />
        <AdminMetric
          icon={Clock3}
          label={t("performancePeakP95")}
          value={maxP95 > 0 ? `${number.format(maxP95)} ms` : "—"}
          valueClassName={maxP95 >= 5000 ? "text-destructive" : undefined}
          note={t(`performanceDimension_${dimension}`)}
        />
        <AdminMetric
          icon={Layers}
          label={t("performanceGroups")}
          value={rows.length.toLocaleString(locale)}
          note={t("performanceErrorsOnly", { count: failingGroups })}
        />
      </section>

      {rows.length ? (
        <DashboardTable
          ariaLabel={t("adminNavPerformance")}
          minWidth="66rem"
          selectable={false}
          adjustableColumns={false}
          headers={[
            { label: t(`performanceDimension_${dimension}`), width: "24%" },
            { label: t("performanceCount"), align: "right", width: "5rem" },
            { label: t("logsErrorRate"), align: "right", width: "5.5rem" },
            { label: t("performanceP50"), align: "right", width: "6.25rem" },
            { label: t("performanceP95"), align: "right", width: "8.5rem" },
            { label: t("performanceP99"), align: "right", width: "6.5rem" },
            { label: t("performanceMax"), align: "right", width: "6.5rem" },
            { label: t("performanceLastSeen"), width: "9.5rem" },
          ]}
          rows={rows.map((row) => {
            const p95Pct =
              maxP95 > 0 && row.p95Ms !== null
                ? Math.max(3, Math.round((row.p95Ms / maxP95) * 100))
                : 0;
            const p95Tone =
              row.p95Ms !== null && row.p95Ms >= 5000
                ? "bg-destructive"
                : row.p95Ms !== null && row.p95Ms >= 2000
                  ? "bg-amber-500"
                  : "bg-foreground/45";
            return {
              id: new URLSearchParams(row.logsQuery).toString(),
              cells: [
                <Link
                  key="key"
                  href={adminHref("/admin/logs", {
                    ...row.logsQuery,
                    returnTo,
                  })}
                  className="block min-w-0 max-w-md hover:underline"
                >
                  <code className="block break-all text-xs font-medium">
                    {row.key}
                  </code>
                  {row.secondary ? (
                    <span className="mt-1 block truncate text-xs text-muted-foreground">
                      {row.secondary}
                    </span>
                  ) : null}
                </Link>,
                row.count.toLocaleString(locale),
                <span
                  key="errors"
                  className={`tabular-nums ${row.errors ? "font-medium text-destructive" : ""}`}
                >
                  {row.count ? percent.format(row.errors / row.count) : "—"}
                </span>,
                <span key="p50" className="whitespace-nowrap tabular-nums">
                  {row.p50Ms === null ? "—" : number.format(row.p50Ms)}
                </span>,
                <div key="p95" className="space-y-1 text-right">
                  <span
                    className={`block whitespace-nowrap tabular-nums ${
                      row.p95Ms !== null && row.p95Ms >= 5000
                        ? "font-semibold text-destructive"
                        : "font-medium"
                    }`}
                  >
                    {row.p95Ms === null ? "—" : number.format(row.p95Ms)}
                  </span>
                  {p95Pct > 0 ? (
                    <div className="ml-auto h-1 w-20 overflow-hidden rounded-full bg-muted">
                      <div
                        className={`h-full rounded-full ${p95Tone}`}
                        style={{ width: `${p95Pct}%` }}
                      />
                    </div>
                  ) : null}
                </div>,
                <span key="p99" className="whitespace-nowrap tabular-nums">
                  {row.p99Ms === null ? "—" : number.format(row.p99Ms)}
                </span>,
                <span key="max" className="whitespace-nowrap tabular-nums">
                  {row.maxMs === null ? "—" : number.format(row.maxMs)}
                </span>,
                <LogTimestamp key="last" date={row.lastAt} />,
              ],
            };
          })}
        />
      ) : (
        <AdminEmptyState
          icon={Gauge}
          title={t("performanceEmpty")}
          description={t("performanceEmptyHint")}
        />
      )}
    </AdminPage>
  );
}
