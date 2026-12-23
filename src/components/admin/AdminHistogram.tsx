"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { ArrowUpRight } from "lucide-react";
import {
  BarChart,
  BarChartLegend,
  BarChartPlot,
  BarChartTooltip,
  type BarChartSeries,
} from "@/components/charts/bar-chart";
import { useUserTimeZone } from "@/components/timezone/UserTimeZoneContext";
import { formatAdminUsd } from "@/lib/admin/format";
import { formatInTimeZone } from "@/lib/timezone";

export type HistogramBucketItem = {
  start: string;
  end: string;
  /** Primary bar height value (e.g. total events or USD cost). */
  value: number;
  /** Error/alert portion displayed in destructive color (0..value for stacked events). */
  errorValue?: number;
  /** Optional count metadata shown alongside value in cost mode. */
  turns?: number;
  failedTurns?: number;
  /** Optional drill-down URL when clicking this time bucket. */
  href?: string;
};

function formatAxisLabel(
  iso: string,
  spanHours: number,
  timeZone: string,
  locale: string,
): string {
  if (spanHours <= 24) {
    return formatInTimeZone(
      iso,
      timeZone,
      { hour: "2-digit", minute: "2-digit", hourCycle: "h23" },
      locale,
    );
  }
  return formatInTimeZone(
    iso,
    timeZone,
    { month: "short", day: "numeric" },
    locale,
  );
}

function formatRangeLabel(
  startIso: string,
  endIso: string,
  spanHours: number,
  timeZone: string,
  locale: string,
): string {
  const opts: Intl.DateTimeFormatOptions = {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  };
  const endOpts: Intl.DateTimeFormatOptions =
    spanHours <= 24
      ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
      : opts;
  return `${formatInTimeZone(startIso, timeZone, opts, locale)} – ${formatInTimeZone(endIso, timeZone, endOpts, locale)}`;
}

export function AdminHistogram({
  buckets,
  mode = "events",
  heightClass = "h-28",
  ariaLabel,
}: {
  buckets: HistogramBucketItem[];
  mode?: "events" | "cost";
  heightClass?: string;
  ariaLabel: string;
}) {
  const t = useTranslations("admin");
  const locale = useLocale();
  const { timeZone } = useUserTimeZone();
  const [activeId, setActiveId] = useState<string | null>(null);

  const first = buckets[0];
  const last = buckets[buckets.length - 1];
  const spanHours =
    first && last
      ? Math.max(
          1,
          (Date.parse(last.end) - Date.parse(first.start)) / 3_600_000,
        )
      : 1;

  const { categories, byCategory, series, maxValue } = useMemo(() => {
    const seen = new Map<string, number>();
    const cats: string[] = [];
    const lookup = new Map<string, HistogramBucketItem>();
    for (const bucket of buckets) {
      const base = formatAxisLabel(bucket.start, spanHours, timeZone, locale);
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      const key = count === 0 ? base : `${base} (${count + 1})`;
      cats.push(key);
      lookup.set(key, bucket);
    }

    const peak = buckets.reduce(
      (max, item) => (item.value > max ? item.value : max),
      0,
    );

    const chartSeries: BarChartSeries[] =
      mode === "events"
        ? [
            {
              id: "normal",
              name: t("analyticsLegendNormal"),
              color: "var(--primary)",
              values: buckets.map((bucket) =>
                Math.max(0, bucket.value - (bucket.errorValue ?? 0)),
              ),
            },
            {
              id: "errors",
              name: t("analyticsLegendErrors"),
              color: "var(--destructive)",
              values: buckets.map((bucket) =>
                Math.min(bucket.value, bucket.errorValue ?? 0),
              ),
            },
          ]
        : [
            {
              id: "cost",
              name: t("analyticsLegendCost"),
              color: "var(--primary)",
              values: buckets.map((bucket) => bucket.value),
            },
          ];

    return {
      categories: cats,
      byCategory: lookup,
      series: chartSeries,
      maxValue: peak,
    };
  }, [buckets, locale, mode, spanHours, t, timeZone]);

  if (buckets.length === 0) return null;

  const hasData = maxValue > 0;
  const active = activeId ? (byCategory.get(activeId) ?? null) : null;
  const chartHeight = heightClass.includes("36")
    ? 176
    : heightClass.includes("32")
      ? 160
      : 148;

  return (
    <section className="min-w-0 space-y-2" aria-label={ariaLabel}>
      <div className="flex min-h-5 flex-wrap items-center justify-between gap-2 text-xs">
        {active ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
            <span className="font-mono text-muted-foreground">
              {formatRangeLabel(
                active.start,
                active.end,
                spanHours,
                timeZone,
                locale,
              )}
            </span>
            {mode === "cost" ? (
              <>
                <span className="font-medium text-foreground">
                  {formatAdminUsd(active.value)}
                </span>
                <span className="text-muted-foreground">
                  {t("analyticsTurnsCount", {
                    count: (active.turns ?? 0).toLocaleString(locale),
                  })}
                </span>
                {active.failedTurns ? (
                  <span className="font-medium text-destructive">
                    {t("analyticsFailedCount", {
                      count: active.failedTurns.toLocaleString(locale),
                    })}
                  </span>
                ) : null}
              </>
            ) : (
              <>
                <span className="font-medium text-foreground">
                  {t("analyticsEventsCount", {
                    count: active.value.toLocaleString(locale),
                  })}
                </span>
                {active.errorValue ? (
                  <span className="font-medium text-destructive">
                    {t("analyticsErrorsCount", {
                      count: active.errorValue.toLocaleString(locale),
                    })}
                  </span>
                ) : null}
              </>
            )}
            {active.href ? (
              <Link
                href={active.href}
                className="inline-flex items-center gap-0.5 text-primary hover:underline"
              >
                <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </Link>
            ) : null}
          </div>
        ) : (
          <span className="text-muted-foreground">
            {hasData ? "" : t("analyticsNoData")}
          </span>
        )}
        <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
          {hasData
            ? mode === "cost"
              ? t("analyticsPeakValue", { value: formatAdminUsd(maxValue) })
              : t("analyticsPeakValue", {
                  value: maxValue.toLocaleString(locale),
                })
            : t("analyticsNoData")}
        </span>
      </div>

      <BarChart
        series={series}
        categories={categories}
        layout={mode === "events" ? "stacked" : "grouped"}
        activeId={activeId}
        onActiveChange={setActiveId}
        formatValue={(val) =>
          mode === "cost" ? formatAdminUsd(val) : val.toLocaleString(locale)
        }
        formatTick={(val) =>
          mode === "cost" ? formatAdminUsd(val) : val.toLocaleString(locale)
        }
        label={ariaLabel}
        className="space-y-2"
      >
        <BarChartPlot height={chartHeight} />
        <BarChartTooltip />
        {series.length > 1 ? <BarChartLegend /> : null}
      </BarChart>
    </section>
  );
}
