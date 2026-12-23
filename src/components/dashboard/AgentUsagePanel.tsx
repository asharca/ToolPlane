"use client";

import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { motion, useReducedMotion } from "motion/react";
import {
  LineChart,
  LineChartLegend,
  LineChartPlot,
  LineChartTooltip,
} from "@/components/charts/line-chart";
import { Sparkline } from "@/components/charts/sparkline";
import { AnimatedNumber } from "@/components/motion/animated-number";
import { Button, ButtonLink } from "@/components/motion/button/base";
import { Input } from "@/components/motion/input";
import { Loader } from "@/components/motion/loader";
import { Tabs, TabsList, TabsTrigger } from "@/components/motion/tabs";
import { EASE_OUT } from "@/lib/ease";
import { cn } from "@/lib/utils";
import { DashboardPanel, DashboardTable } from "./DashboardUI";
import { notify } from "./Toaster";
import { apiRequest } from "@/lib/client/api";

function formatUsdCost(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd === 0) return "$0.00";
  if (Math.abs(costUsd) >= 0.01) return `$${costUsd.toFixed(2)}`;
  if (Math.abs(costUsd) >= 0.0001)
    return `$${costUsd.toFixed(4).replace(/0+$/, "")}`;
  return `$${costUsd.toFixed(6)}`;
}

export type UsageTotals = {
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  turns: number;
  failedTurns: number;
};
export type BudgetDTO = {
  monthlyUsd: number | null;
  spentUsd: number;
  percent: number | null;
  status: "none" | "ok" | "warning" | "exceeded";
};
type AgentUsage = {
  monthToDate: UsageTotals;
  budget: BudgetDTO;
  daily: (UsageTotals & { date: string })[];
};
type WorkspaceUsage = {
  agents: (UsageTotals & {
    agentId: string;
    name: string;
    budget: BudgetDTO;
  })[];
};

function BudgetStatus({ budget }: { budget: BudgetDTO }) {
  const t = useTranslations("console.agentUsage");
  return (
    <span
      className={
        budget.status === "exceeded"
          ? "font-medium text-destructive"
          : budget.status === "warning"
            ? "font-medium text-amber-600 dark:text-amber-400"
            : "text-muted-foreground"
      }
    >
      {t(`status.${budget.status}`)}
      {budget.percent !== null ? ` · ${budget.percent.toFixed(1)}%` : ""}
    </span>
  );
}

const BUDGET_SEGMENTS = Array.from(
  { length: 40 },
  (_, index) => (index + 1) * 2.5,
);

function BudgetMeterBar({ budget }: { budget: BudgetDTO }) {
  const reduce = useReducedMotion();
  if (budget.monthlyUsd === null || budget.percent === null) return null;
  const filledThreshold = Math.round(Math.min(100, budget.percent) / 2.5) * 2.5;
  const barTone =
    budget.status === "exceeded"
      ? "bg-destructive"
      : budget.status === "warning"
        ? "bg-warning"
        : "bg-primary";
  return (
    <div aria-hidden="true" className="flex h-6 gap-1">
      {BUDGET_SEGMENTS.map((threshold) => (
        <motion.span
          key={threshold}
          initial={false}
          animate={{ opacity: threshold <= filledThreshold ? 1 : 0.1 }}
          transition={{ duration: reduce ? 0 : 0.2, ease: EASE_OUT }}
          className={cn("min-w-0 flex-1 rounded-full", barTone)}
        />
      ))}
    </div>
  );
}

export function AgentUsagePanel({
  agentId,
  canManage,
}: {
  agentId: string;
  canManage: boolean;
}) {
  const t = useTranslations("console.agentUsage");
  const common = useTranslations("common");
  const [data, setData] = useState<AgentUsage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [monthlyUsd, setMonthlyUsd] = useState("");
  const [chartMetric, setChartMetric] = useState<"cost" | "tokens">("cost");
  const [busy, setBusy] = useState(false);
  const flight = useRef(false);
  const base = `/api/v1/agents/${encodeURIComponent(agentId)}`;
  const load = useEffectEvent(async (url: string, signal: AbortSignal) => {
    const result = await apiRequest<AgentUsage>(`${url}/usage?days=30`, {
      signal,
      cache: "no-store",
    });
    if (signal.aborted) return;
    if (!result.ok) {
      setError(result.message ?? t("loadFailed"));
      return;
    }
    setData(result.data);
    setMonthlyUsd(result.data.budget.monthlyUsd?.toString() ?? "");
    setError(null);
  });
  useEffect(() => {
    const controller = new AbortController();
    void load(base, controller.signal);
    return () => controller.abort();
  }, [base]);

  const dailyChronological = useMemo(
    () =>
      data ? [...data.daily].sort((a, b) => a.date.localeCompare(b.date)) : [],
    [data],
  );
  const dailyDates = useMemo(
    () => dailyChronological.map((day) => day.date),
    [dailyChronological],
  );
  const costValues = useMemo(
    () => dailyChronological.map((day) => day.costUsd),
    [dailyChronological],
  );
  const turnValues = useMemo(
    () => dailyChronological.map((day) => day.turns),
    [dailyChronological],
  );
  const tokenValues = useMemo(
    () =>
      dailyChronological.map(
        (day) =>
          day.inputTokens +
          day.outputTokens +
          day.cacheReadTokens +
          day.cacheWriteTokens,
      ),
    [dailyChronological],
  );

  return (
    <div className="min-w-0 space-y-6 px-6 py-5">
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : !data ? (
        <div
          role="status"
          className="flex items-center gap-2 text-sm text-muted-foreground"
        >
          <Loader size={18} label={common("loading")} />
          <span>{common("loading")}</span>
        </div>
      ) : null}
      {data ? (
        <>
          <DashboardPanel title={t("monthToDate")}>
            <dl className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div className="space-y-2">
                <dt className="text-xs text-muted-foreground">{t("cost")}</dt>
                <dd
                  className="text-xl font-semibold tabular-nums"
                  title={`$${data.monthToDate.costUsd.toFixed(6)}`}
                >
                  <AnimatedNumber
                    value={data.monthToDate.costUsd}
                    startOnView={false}
                    format={formatUsdCost}
                  />
                </dd>
                {costValues.length > 1 ? (
                  <Sparkline
                    data={costValues}
                    labels={dailyDates}
                    label={t("cost")}
                    variant="area"
                    color="var(--primary)"
                    height={28}
                    interactive
                    formatValue={formatUsdCost}
                  />
                ) : null}
              </div>
              <div className="space-y-2">
                <dt className="text-xs text-muted-foreground">{t("tokens")}</dt>
                <dd className="text-xl font-semibold tabular-nums">
                  <AnimatedNumber
                    value={
                      data.monthToDate.inputTokens +
                      data.monthToDate.outputTokens +
                      data.monthToDate.cacheReadTokens +
                      data.monthToDate.cacheWriteTokens
                    }
                    startOnView={false}
                    format={(value) => Math.round(value).toLocaleString()}
                  />
                </dd>
                {tokenValues.length > 1 ? (
                  <Sparkline
                    data={tokenValues}
                    labels={dailyDates}
                    label={t("tokens")}
                    variant="area"
                    color="var(--violet)"
                    height={28}
                    interactive
                    formatValue={(value) => Math.round(value).toLocaleString()}
                  />
                ) : null}
              </div>
              <div className="space-y-2">
                <dt className="text-xs text-muted-foreground">{t("turns")}</dt>
                <dd className="text-xl font-semibold tabular-nums">
                  <AnimatedNumber
                    value={data.monthToDate.turns}
                    startOnView={false}
                    format={(value) => Math.round(value).toLocaleString()}
                  />
                </dd>
                {turnValues.length > 1 ? (
                  <Sparkline
                    data={turnValues}
                    labels={dailyDates}
                    label={t("turns")}
                    variant="area"
                    color="var(--success)"
                    height={28}
                    interactive
                    formatValue={(value) => Math.round(value).toLocaleString()}
                  />
                ) : null}
              </div>
            </dl>
          </DashboardPanel>
          <form
            className="space-y-3 rounded-xl border border-border p-4"
            onSubmit={async (event) => {
              event.preventDefault();
              if (flight.current) return;
              flight.current = true;
              setBusy(true);
              const result = await apiRequest<{ budget: BudgetDTO }>(
                `${base}/budget`,
                {
                  method: "PUT",
                  json: {
                    monthlyUsd:
                      monthlyUsd.trim() === "" ? null : Number(monthlyUsd),
                  },
                },
              );
              flight.current = false;
              setBusy(false);
              if (!result.ok) {
                notify(result.message ?? t("saveFailed"), {
                  severity: "error",
                });
                return;
              }
              setData({ ...data, budget: result.data.budget });
              setMonthlyUsd(result.data.budget.monthlyUsd?.toString() ?? "");
              notify(t("saved"));
            }}
          >
            <label
              htmlFor="agent-monthly-budget"
              className="block text-sm font-medium"
            >
              {t("monthlyBudget")}
            </label>
            <BudgetMeterBar budget={data.budget} />
            <div className="flex flex-wrap items-center gap-2">
              <Input
                id="agent-monthly-budget"
                type="number"
                min="0"
                step="0.000001"
                placeholder={t("unlimited")}
                value={monthlyUsd}
                disabled={!canManage || busy}
                onChange={setMonthlyUsd}
                className="w-full sm:w-56"
              />
              <Button disabled={!canManage || busy} type="submit">
                {common("save")}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">{t("budgetHint")}</p>
            <p role="status" className="text-sm">
              <BudgetStatus budget={data.budget} />
            </p>
          </form>
          <DashboardPanel title={t("last30Days")} padded={false}>
            {dailyChronological.length > 1 ? (
              <div className="space-y-3 border-b border-border px-5 py-4">
                <div className="flex justify-end">
                  <Tabs
                    value={chartMetric}
                    onValueChange={(next) =>
                      setChartMetric(next as "cost" | "tokens")
                    }
                    variant="segment"
                  >
                    <TabsList aria-label={t("last30Days")}>
                      <TabsTrigger value="cost">{t("cost")}</TabsTrigger>
                      <TabsTrigger value="tokens">{t("tokens")}</TabsTrigger>
                    </TabsList>
                  </Tabs>
                </div>
                <LineChart
                  variant="area"
                  categories={dailyDates}
                  series={
                    chartMetric === "cost"
                      ? [
                          {
                            id: "cost",
                            name: t("cost"),
                            color: "var(--primary)",
                            values: costValues,
                          },
                        ]
                      : [
                          {
                            id: "input",
                            name: t("inputTokens"),
                            color: "var(--primary)",
                            values: dailyChronological.map(
                              (day) => day.inputTokens,
                            ),
                          },
                          {
                            id: "output",
                            name: t("outputTokens"),
                            color: "var(--violet)",
                            values: dailyChronological.map(
                              (day) => day.outputTokens,
                            ),
                          },
                        ]
                  }
                  formatValue={
                    chartMetric === "cost"
                      ? formatUsdCost
                      : (value) => Math.round(value).toLocaleString()
                  }
                  formatTick={
                    chartMetric === "cost"
                      ? formatUsdCost
                      : (value) => Math.round(value).toLocaleString()
                  }
                  label={t("last30Days")}
                >
                  <LineChartPlot height={190} />
                  <LineChartTooltip />
                  {chartMetric === "tokens" ? <LineChartLegend /> : null}
                </LineChart>
              </div>
            ) : null}
            <DashboardTable
              selectable={false}
              adjustableColumns={false}
              minWidth="0"
              className="rounded-t-none [&>div>div]:rounded-none [&>div>div]:rounded-b-xl [&>div>div]:border-0"
              headers={[
                { key: "date", width: "124px" },
                { key: "cost", width: "124px", align: "right" as const },
                { key: "inputTokens", width: "120px", align: "right" as const },
                {
                  key: "outputTokens",
                  width: "120px",
                  align: "right" as const,
                },
                {
                  key: "cacheReadTokens",
                  width: "140px",
                  align: "right" as const,
                },
                {
                  key: "cacheWriteTokens",
                  width: "140px",
                  align: "right" as const,
                },
                { key: "turns", width: "80px", align: "right" as const },
                { key: "failedTurns", width: "96px", align: "right" as const },
              ].map(({ key, width, align }) => ({
                label: t(key),
                width,
                align,
              }))}
              rows={data.daily.map((day) => ({
                id: day.date,
                cells: [
                  day.date,
                  <span
                    key="cost"
                    className="tabular-nums"
                    title={`$${day.costUsd.toFixed(6)}`}
                  >
                    {formatUsdCost(day.costUsd)}
                  </span>,
                  day.inputTokens.toLocaleString(),
                  day.outputTokens.toLocaleString(),
                  day.cacheReadTokens.toLocaleString(),
                  day.cacheWriteTokens.toLocaleString(),
                  day.turns,
                  day.failedTurns,
                ],
              }))}
            />
          </DashboardPanel>
        </>
      ) : null}
    </div>
  );
}

export function WorkspaceAgentUsage({ slug }: { slug: string }) {
  const t = useTranslations("console.agentUsage");
  const common = useTranslations("common");
  const [data, setData] = useState<WorkspaceUsage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const url = `/api/v1/workspaces/${encodeURIComponent(slug)}/agent-usage?days=30`;
  const load = useEffectEvent(
    async (requestUrl: string, signal: AbortSignal) => {
      const result = await apiRequest<WorkspaceUsage>(requestUrl, {
        signal,
        cache: "no-store",
      });
      if (signal.aborted) return;
      if (!result.ok) {
        setError(result.message ?? t("loadFailed"));
        return;
      }
      setData(result.data);
      setError(null);
    },
  );
  useEffect(() => {
    const controller = new AbortController();
    void load(url, controller.signal);
    return () => controller.abort();
  }, [url]);
  if (error)
    return (
      <p role="alert" className="text-sm text-destructive">
        {error}
      </p>
    );
  if (!data)
    return (
      <div
        role="status"
        className="flex items-center gap-2 text-sm text-muted-foreground"
      >
        <Loader size={18} label={common("loading")} />
        <span>{common("loading")}</span>
      </div>
    );
  return (
    <DashboardPanel title={t("workspaceTitle")} padded={false}>
      <DashboardTable
        selectable={false}
        adjustableColumns={false}
        minWidth="0"
        headers={[
          { key: "agent", width: "180px" },
          { key: "cost", width: "124px", align: "right" as const },
          { key: "inputTokens", width: "120px", align: "right" as const },
          { key: "outputTokens", width: "120px", align: "right" as const },
          { key: "cacheReadTokens", width: "140px", align: "right" as const },
          { key: "cacheWriteTokens", width: "140px", align: "right" as const },
          { key: "turns", width: "80px", align: "right" as const },
          { key: "monthlyBudget", width: "120px", align: "right" as const },
          { key: "budgetStatus", width: "132px" },
        ].map(({ key, width, align }) => ({ label: t(key), width, align }))}
        rows={data.agents.map((agent) => ({
          id: agent.agentId,
          cells: [
            <ButtonLink
              key="agent"
              variant="ghost"
              size="sm"
              href={`/app/${encodeURIComponent(slug)}/agents/${encodeURIComponent(agent.agentId)}?settings=usage`}
            >
              {agent.name}
            </ButtonLink>,
            <span
              key="cost"
              className="tabular-nums"
              title={`$${agent.costUsd.toFixed(6)}`}
            >
              {formatUsdCost(agent.costUsd)}
            </span>,
            agent.inputTokens.toLocaleString(),
            agent.outputTokens.toLocaleString(),
            agent.cacheReadTokens.toLocaleString(),
            agent.cacheWriteTokens.toLocaleString(),
            agent.turns,
            agent.budget.monthlyUsd === null
              ? t("unlimited")
              : `$${agent.budget.monthlyUsd}`,
            <BudgetStatus key="budget" budget={agent.budget} />,
          ],
        }))}
      />
      {data.agents.length === 0 ? (
        <p className="p-5 text-sm text-muted-foreground">{t("noAgents")}</p>
      ) : null}
    </DashboardPanel>
  );
}
