"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { Search, SlidersHorizontal, X } from "lucide-react";
import { AnimatedBadge } from "@/components/motion/animated-badge";
import { Button, ButtonLink } from "@/components/motion/button";
import {
  Collapsible,
  CollapsibleContent,
} from "@/components/motion/collapsible";
import { DateTimePicker } from "@/components/motion/date-time-picker";
import { Input } from "@/components/motion/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/motion/tabs";
import { FormSelect } from "@/components/ui/FormSelect";
import type { LogFilters as Filters } from "@/lib/observability/queries";

const RANGE_HOURS = [1, 24, 168, 720] as const;

export function LogFilters({
  tab,
  raw,
  filters,
  observedAt,
}: {
  tab: "all" | "audit";
  raw: Record<string, string | undefined>;
  filters: Filters;
  observedAt: number;
}) {
  const t = useTranslations("admin");
  const ops = useTranslations("adminOps");
  const router = useRouter();
  const [searchValue, setSearchValue] = useState(raw.q ?? "");
  const [advancedOpen, setAdvancedOpen] = useState(false);

  useEffect(() => {
    setSearchValue(raw.q ?? "");
  }, [raw.q]);

  const fields =
    tab === "audit"
      ? ([
          "workspaceId",
          "actorId",
          "requestId",
          "traceId",
          "targetType",
          "targetId",
        ] as const)
      : ([
          "workspaceId",
          "actorId",
          "deploymentId",
          "agentId",
          "providerId",
          "model",
          "path",
          "method",
          "toolName",
          "rpcMethod",
          "requestId",
          "traceId",
          "runId",
          "channelId",
          "eventName",
          "errorType",
          "errorCode",
        ] as const);

  const activeCount =
    fields.filter((key) => raw[key]).length +
    (tab === "all" && raw.level ? 1 : 0) +
    (tab === "all" && raw.eventNames ? 1 : 0) +
    (tab === "all" && raw.missing ? 1 : 0);

  const currentHours = RANGE_HOURS.find(
    (hours) =>
      Math.abs(
        filters.until.getTime() - filters.since.getTime() - hours * 3_600_000,
      ) < 1000 && Math.abs(filters.until.getTime() - observedAt) < 60_000,
  );

  const hasAnyFilter = Boolean(
    raw.q ||
      (tab === "all" && raw.domain && raw.domain !== "all") ||
      (tab === "all" && raw.outcome) ||
      activeCount > 0 ||
      currentHours !== 24,
  );

  function navigateWithUpdates(updates: Record<string, string | undefined>) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(raw)) {
      if (value) query.set(key, value);
    }
    query.set("tab", tab);
    query.delete("cursor");
    for (const [key, value] of Object.entries(updates)) {
      const trimmed = value?.trim() ?? "";
      if (trimmed) query.set(key, trimmed);
      else query.delete(key);
    }
    router.push(`/admin/logs?${query.toString()}`, { scroll: false });
  }

  function handleRangeChange(value: string) {
    const hours = Number(value);
    if (!Number.isFinite(hours)) return;
    navigateWithUpdates({
      since: new Date(observedAt - hours * 3_600_000).toISOString(),
      until: new Date(observedAt).toISOString(),
    });
  }

  return (
    <form
      action="/admin/logs"
      method="get"
      className="space-y-2.5"
      key={JSON.stringify(raw)}
    >
      <input type="hidden" name="tab" value={tab} />
      {raw.returnTo ? (
        <input type="hidden" name="returnTo" value={raw.returnTo} />
      ) : null}
      {tab === "all"
        ? ["eventNames", "missing"].map((key) =>
            raw[key] ? (
              <input key={key} type="hidden" name={key} value={raw[key]} />
            ) : null,
          )
        : null}

      <div className="flex flex-wrap items-center gap-2">
        <Input
          name="q"
          type="search"
          value={searchValue}
          onChange={setSearchValue}
          maxLength={200}
          aria-label={t("logsSearch")}
          placeholder={t(
            tab === "audit"
              ? "logsAuditSearchPlaceholder"
              : "logsSearchPlaceholder",
          )}
          leftIcon={<Search aria-hidden="true" />}
          className="min-w-0 flex-1 basis-56 sm:max-w-sm"
        />

        {tab === "all" ? (
          <>
            <FormSelect
              name="domain"
              label={t("logFields.domain")}
              value={filters.domain ?? "all"}
              onValueChange={(value) =>
                navigateWithUpdates({
                  domain: value === "all" ? undefined : value,
                })
              }
              className="w-40"
              options={[
                {
                  value: "all",
                  label: `${t("logFields.domain")}: ${t("logsAll")}`,
                },
                ...[
                  "http",
                  "mcp",
                  "a2a",
                  "agent",
                  "runtime",
                  "channel",
                  "system",
                ].map((value) => ({
                  value,
                  label: t(`logDomains.${value}`),
                })),
              ]}
            />
            <FormSelect
              name="outcome"
              label={t("logsResult")}
              value={raw.outcome ?? ""}
              onValueChange={(value) =>
                navigateWithUpdates({
                  outcome: value || undefined,
                  level: undefined,
                })
              }
              className="w-32"
              options={[
                { value: "", label: `${t("logsResult")}: ${t("logsAll")}` },
                ...["success", "error", "timeout", "cancelled", "denied"].map(
                  (value) => ({
                    value,
                    label: t(`logOutcomes.${value}`),
                  }),
                ),
              ]}
            />
          </>
        ) : null}

        <Tabs
          value={currentHours ? String(currentHours) : ""}
          variant="segment"
          onValueChange={handleRangeChange}
        >
          <TabsList
            aria-label={t("logsTimeRange")}
            className="border border-border"
          >
            {RANGE_HOURS.map((hours) => (
              <TabsTrigger
                key={hours}
                value={String(hours)}
                className="px-2.5 py-1 text-xs"
              >
                {t(`logsRange_${hours}`)}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>

        <Button
          type="button"
          variant={advancedOpen || activeCount > 0 ? "secondary" : "ghost"}
          size="sm"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((open) => !open)}
          className="gap-1.5"
        >
          <SlidersHorizontal className="size-3.5" aria-hidden="true" />
          {t("logsAdvancedFilters")}
          {activeCount > 0 ? (
            <AnimatedBadge status="info" size="sm">
              {activeCount}
            </AnimatedBadge>
          ) : null}
        </Button>

        {hasAnyFilter ? (
          <ButtonLink
            variant="ghost"
            size="sm"
            href={`/admin/logs?tab=${tab}`}
            className="text-muted-foreground"
          >
            <X className="size-3.5" aria-hidden="true" />
            {t("logsReset")}
          </ButtonLink>
        ) : null}
      </div>

      {activeCount > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {fields
            .filter((key) => raw[key])
            .map((key) => {
              const fieldLabel =
                key === "targetType" || key === "targetId"
                  ? ops(key)
                  : t(`logFields.${key}`);
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => navigateWithUpdates({ [key]: undefined })}
                  className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs transition-colors hover:bg-muted"
                >
                  <span className="text-muted-foreground">{fieldLabel}:</span>
                  <span className="max-w-40 truncate font-mono text-foreground">
                    {raw[key]}
                  </span>
                  <X
                    className="size-3 shrink-0 text-muted-foreground"
                    aria-hidden="true"
                  />
                </button>
              );
            })}
          {tab === "all" && raw.level ? (
            <button
              type="button"
              onClick={() => navigateWithUpdates({ level: undefined })}
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/50 px-2 py-0.5 text-xs transition-colors hover:bg-muted"
            >
              <span className="text-muted-foreground">
                {t("logFields.level")}:
              </span>
              <span className="font-mono text-foreground">{raw.level}</span>
              <X
                className="size-3 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
            </button>
          ) : null}
        </div>
      ) : null}

      <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
        <CollapsibleContent>
          <div className="rounded-xl border border-border bg-card/50 p-3.5">
            <div className="grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-4">
              {(["since", "until"] as const).map((key) => {
                const label = `${t(key === "since" ? "logsSince" : "logsUntil")} (UTC)`;
                return (
                  <div key={key} className="grid min-w-0 gap-1.5 sm:col-span-2">
                    <span className="text-xs font-medium">{label}</span>
                    <DateTimePicker
                      name={key}
                      label={label}
                      timeZone="utc"
                      defaultValue={filters[key].toISOString().slice(0, 16)}
                      className="w-full"
                      classNames={{ trigger: "w-full justify-between" }}
                    />
                  </div>
                );
              })}
              {fields.map((key) => (
                <Input
                  key={key}
                  label={
                    key === "targetType" || key === "targetId"
                      ? ops(key)
                      : t(`logFields.${key}`)
                  }
                  name={key}
                  defaultValue={raw[key]}
                  maxLength={key === "path" || key === "toolName" ? 500 : 200}
                  className="min-w-0"
                />
              ))}
              {tab === "all" ? (
                <div className="grid min-w-0 gap-1.5">
                  <span className="text-xs font-medium">
                    {t("logFields.level")}
                  </span>
                  <FormSelect
                    name="level"
                    label={t("logFields.level")}
                    defaultValue={raw.level ?? ""}
                    options={[
                      { value: "", label: t("logsAll") },
                      ...["debug", "info", "warn", "error"].map((value) => ({
                        value,
                        label: t(`logLevels.${value}`),
                      })),
                    ]}
                  />
                </div>
              ) : null}
            </div>
            <div className="mt-3 flex items-center justify-between gap-2 border-t border-border/60 pt-3">
              <span className="text-xs text-muted-foreground">
                {t("logsTimeZone")}
              </span>
              <div className="flex items-center gap-2">
                <ButtonLink
                  href={`/admin/logs?tab=${tab}`}
                  variant="ghost"
                  size="sm"
                >
                  {t("logsReset")}
                </ButtonLink>
                <Button type="submit" variant="primary" size="sm">
                  <Search className="size-3.5" aria-hidden="true" />
                  {t("logsApplyFilters")}
                </Button>
              </div>
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </form>
  );
}
