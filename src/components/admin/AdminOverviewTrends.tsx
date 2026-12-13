"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/motion/button";
import { AdminHistogram, type HistogramBucketItem } from "./AdminHistogram";

export function AdminOverviewTrends({
  activityBuckets,
  costBuckets,
}: {
  activityBuckets: HistogramBucketItem[];
  costBuckets: HistogramBucketItem[];
}) {
  const t = useTranslations("admin");
  const [view, setView] = useState<"events" | "cost">("events");

  return (
    <section className="min-w-0 space-y-4 border-t border-border pt-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-sm font-semibold">{t("analyticsTrendTitle")}</h2>
          <span className="text-xs text-muted-foreground">
            {t("analyticsClickBarHint")}
          </span>
        </div>
        <div
          role="tablist"
          aria-label={t("analyticsTrendTitle")}
          className="inline-flex items-center gap-1"
        >
          <Button
            type="button"
            role="tab"
            aria-selected={view === "events"}
            size="sm"
            variant={view === "events" ? "primary" : "ghost"}
            onClick={() => setView("events")}
          >
            {t("analyticsTrendEvents")}
          </Button>
          <Button
            type="button"
            role="tab"
            aria-selected={view === "cost"}
            size="sm"
            variant={view === "cost" ? "primary" : "ghost"}
            onClick={() => setView("cost")}
          >
            {t("analyticsTrendAgentSpend")}
          </Button>
        </div>
      </div>

      {view === "events" ? (
        <AdminHistogram
          buckets={activityBuckets}
          mode="events"
          heightClass="h-28"
          ariaLabel={t("analyticsTrendEvents")}
        />
      ) : (
        <AdminHistogram
          buckets={costBuckets}
          mode="cost"
          heightClass="h-28"
          ariaLabel={t("analyticsTrendAgentSpend")}
        />
      )}
    </section>
  );
}
