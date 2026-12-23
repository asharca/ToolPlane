"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Tabs, TabsList, TabsTrigger } from "@/components/motion/tabs";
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
        <Tabs
          value={view}
          onValueChange={(next) => setView(next as "events" | "cost")}
          variant="segment"
        >
          <TabsList aria-label={t("analyticsTrendTitle")}>
            <TabsTrigger value="events">
              {t("analyticsTrendEvents")}
            </TabsTrigger>
            <TabsTrigger value="cost">
              {t("analyticsTrendAgentSpend")}
            </TabsTrigger>
          </TabsList>
        </Tabs>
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
