"use client";

import { useEffect, useId, useState } from "react";
import { useTranslations } from "next-intl";
import type { TimeFilter } from "@/lib/observability/views/types";
import { DateTimePicker } from "@/components/motion/date-time-picker";
import { FormSelect } from "@/components/ui/FormSelect";

function localDateTimeValue(value?: string) {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16);
}

export function TimeRangePicker({
  filter,
  onRangeChange,
  compact = false,
}: {
  filter: TimeFilter;
  onRangeChange?: (range: NonNullable<TimeFilter["range"]>) => void;
  compact?: boolean;
}) {
  const t = useTranslations("console.observability.viewer");
  const fieldId = useId();
  const [range, setRange] = useState(filter.range ?? "24h");
  const [since, setSince] = useState("");
  const [until, setUntil] = useState("");
  useEffect(() => {
    setRange(filter.range ?? "24h");
  }, [filter.range]);
  useEffect(() => {
    setSince(localDateTimeValue(filter.since));
    setUntil(localDateTimeValue(filter.until));
  }, [filter.since, filter.until]);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div
        className={
          compact ? "min-w-0" : "grid gap-1 text-xs text-muted-foreground"
        }
      >
        {!compact && <label htmlFor={fieldId}>{t("timeRange")}</label>}
        <FormSelect
          id={fieldId}
          name="range"
          label={t("timeRange")}
          value={range}
          onValueChange={(value) => {
            const next = value as NonNullable<TimeFilter["range"]>;
            setRange(next);
            onRangeChange?.(next);
          }}
          className="w-32"
          options={["1h", "24h", "7d", "30d", "custom"].map((value) => ({
            value,
            label: t(`ranges.${value}`),
          }))}
        />
      </div>
      {range === "custom" && (
        <>
          <div
            className={
              compact ? "min-w-0" : "grid gap-1 text-xs text-muted-foreground"
            }
          >
            {!compact && <span>{t("since")}</span>}
            <DateTimePicker
              label={t("since")}
              value={since}
              onValueChange={(next) => {
                setSince(next);
                if (until && next > until) setUntil(next);
              }}
            />
          </div>
          <div
            className={
              compact ? "min-w-0" : "grid gap-1 text-xs text-muted-foreground"
            }
          >
            {!compact && <span>{t("until")}</span>}
            <DateTimePicker
              label={t("until")}
              value={until}
              onValueChange={(next) => {
                setUntil(next);
                if (since && next < since) setSince(next);
              }}
            />
          </div>
          <input
            type="hidden"
            name="since"
            value={since ? new Date(since).toISOString() : ""}
          />
          <input
            type="hidden"
            name="until"
            value={until ? new Date(until).toISOString() : ""}
          />
        </>
      )}
    </div>
  );
}
