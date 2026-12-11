"use client";

import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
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
  const opts: Intl.DateTimeFormatOptions =
    spanHours <= 24
      ? {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        }
      : {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        };
  const endOpts: Intl.DateTimeFormatOptions =
    spanHours <= 24
      ? { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
      : {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        };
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
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  if (buckets.length === 0) return null;

  const first = buckets[0];
  const last = buckets[buckets.length - 1];
  const spanHours = Math.max(
    1,
    (Date.parse(last.end) - Date.parse(first.start)) / 3_600_000,
  );
  const maxValue = buckets.reduce(
    (max, item) => (item.value > max ? item.value : max),
    0,
  );
  const hasData = maxValue > 0;
  const active = activeIndex !== null ? buckets[activeIndex] : null;
  const midIndex = Math.floor(buckets.length / 2);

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
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
            {mode === "events" ? (
              <>
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className="size-2 rounded-xs bg-foreground/30"
                    aria-hidden="true"
                  />
                  {t("analyticsLegendNormal")}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className="size-2 rounded-xs bg-destructive"
                    aria-hidden="true"
                  />
                  {t("analyticsLegendErrors")}
                </span>
              </>
            ) : (
              <span className="inline-flex items-center gap-1.5">
                <span
                  className="size-2 rounded-xs bg-foreground/65"
                  aria-hidden="true"
                />
                {t("analyticsLegendCost")}
              </span>
            )}
          </div>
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

      <div
        className={`relative flex ${heightClass} items-end gap-[2px] border-b border-border pt-2`}
      >
        {buckets.map((bucket, idx) => {
          const totalPct =
            maxValue > 0 ? Math.max(0, (bucket.value / maxValue) * 100) : 0;
          const errorVal = Math.min(bucket.value, bucket.errorValue ?? 0);
          const errorPct =
            bucket.value > 0 ? (errorVal / bucket.value) * 100 : 0;
          const isSelected = activeIndex === idx;
          const barTitle = `${formatRangeLabel(
            bucket.start,
            bucket.end,
            spanHours,
            timeZone,
            locale,
          )}: ${mode === "cost" ? formatAdminUsd(bucket.value) : bucket.value.toLocaleString(locale)}`;

          const barInner = (
            <div className="relative flex h-full w-full items-end">
              {bucket.value > 0 ? (
                <div
                  className={`flex w-full flex-col justify-end overflow-hidden rounded-t-[2px] transition-opacity ${
                    isSelected ? "opacity-100" : "opacity-85 hover:opacity-100"
                  }`}
                  style={{
                    height: `${Math.max(4, totalPct)}%`,
                  }}
                >
                  {mode === "events" ? (
                    <>
                      <div
                        className="w-full bg-foreground/25 dark:bg-foreground/30"
                        style={{ height: `${Math.max(0, 100 - errorPct)}%` }}
                      />
                      {errorVal > 0 ? (
                        <div
                          className="w-full bg-destructive"
                          style={{
                            height: `${Math.max(errorPct, 14)}%`,
                            minHeight: "3px",
                          }}
                        />
                      ) : null}
                    </>
                  ) : (
                    <div
                      className={`h-full w-full ${
                        bucket.failedTurns && bucket.failedTurns > 0
                          ? "bg-amber-500/80 dark:bg-amber-400/75"
                          : "bg-foreground/60 dark:bg-foreground/70"
                      }`}
                    />
                  )}
                </div>
              ) : (
                <div className="h-px w-full bg-border/60" />
              )}
            </div>
          );

          if (bucket.href) {
            return (
              <Link
                key={bucket.start}
                href={bucket.href}
                title={barTitle}
                aria-label={barTitle}
                onMouseEnter={() => setActiveIndex(idx)}
                onMouseLeave={() =>
                  setActiveIndex((cur) => (cur === idx ? null : cur))
                }
                onFocus={() => setActiveIndex(idx)}
                onBlur={() => setActiveIndex(null)}
                className={`group flex h-full min-w-0 flex-1 items-end rounded-t-xs transition-colors focus-visible:outline-2 focus-visible:outline-ring ${
                  isSelected ? "bg-muted/60" : "hover:bg-muted/40"
                }`}
              >
                {barInner}
              </Link>
            );
          }

          return (
            <button
              key={bucket.start}
              type="button"
              title={barTitle}
              aria-label={barTitle}
              onMouseEnter={() => setActiveIndex(idx)}
              onMouseLeave={() =>
                setActiveIndex((cur) => (cur === idx ? null : cur))
              }
              onFocus={() => setActiveIndex(idx)}
              onBlur={() => setActiveIndex(null)}
              className={`group flex h-full min-w-0 flex-1 items-end rounded-t-xs transition-colors focus-visible:outline-2 focus-visible:outline-ring ${
                isSelected ? "bg-muted/60" : "hover:bg-muted/40"
              }`}
            >
              {barInner}
            </button>
          );
        })}
      </div>

      <div className="flex items-center justify-between text-[11px] font-mono text-muted-foreground tabular-nums">
        <span>{formatAxisLabel(first.start, spanHours, timeZone, locale)}</span>
        {buckets[midIndex] ? (
          <span className="hidden sm:inline">
            {formatAxisLabel(
              buckets[midIndex].start,
              spanHours,
              timeZone,
              locale,
            )}
          </span>
        ) : null}
        <span>{formatAxisLabel(last.end, spanHours, timeZone, locale)}</span>
      </div>
    </section>
  );
}
