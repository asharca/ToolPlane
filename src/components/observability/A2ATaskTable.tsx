"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { useRuntimeErrorText } from "@/components/dashboard/useRuntimeErrorText";
import { DashboardTable } from "@/components/dashboard/DashboardUI";
import type { A2ATaskSummary } from "@/lib/observability/views/types";
import {
  Duration,
  EmptyState,
  InspectableCell,
  RelativeTime,
  StatusBadge,
} from "./LogPrimitives";

export function A2ATaskTable({
  items,
  detailBase,
  runDetailBase,
  showWorkspace = false,
  returnTo,
  onInspect,
}: {
  items: A2ATaskSummary[];
  detailBase: string;
  runDetailBase: string;
  showWorkspace?: boolean;
  returnTo?: string;
  onInspect?: (id: string) => void;
}) {
  const t = useTranslations("console.observability.viewer");
  const describeRuntimeError = useRuntimeErrorText();
  if (!items.length) return <EmptyState />;
  return (
    <DashboardTable
      minWidth="48rem"
      selectable={false}
      adjustableColumns={false}
      headers={[
        ...(showWorkspace ? [{ label: t("workspace") }] : []),
        { label: t("task") },
        { label: t("from") },
        { label: t("to") },
        { label: t("originRun") },
        { label: t("status") },
        { label: t("duration"), align: "right" },
        { label: t("time"), align: "right" },
      ]}
      rows={items.map((item) => ({
        id: item.taskId,
        cells: [
          ...(showWorkspace ? [item.workspace?.name ?? "—"] : []),
          <InspectableCell
            key="task"
            href={`${detailBase}/${encodeURIComponent(item.taskId)}${returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : ""}`}
            onInspect={onInspect ? () => onInspect(item.taskId) : undefined}
          >
            <span className="font-mono text-xs">
              {item.taskId.slice(0, 16)}
            </span>
            {item.childCount > 0 && (
              <span className="text-xs text-muted-foreground">
                {t("childCount", { count: item.childCount })}
              </span>
            )}
            {item.error && (
              <span
                className="text-xs text-destructive"
                title={describeRuntimeError(item.error)?.text ?? item.error}
              >
                {describeRuntimeError(item.error)?.text ?? item.error}
              </span>
            )}
          </InspectableCell>,
          <span key="from" title={item.from.id ?? undefined}>
            {item.from.name}
            <span className="block text-xs text-muted-foreground">
              {t(`directions.${item.direction}`)}
            </span>
          </span>,
          <span key="to" title={item.to.id ?? undefined}>
            {item.to.name}
          </span>,
          item.origin ? (
            <Link
              key="origin"
              href={`${runDetailBase}/${encodeURIComponent(item.origin.runTaskId)}${returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : ""}`}
              className="text-xs text-primary hover:underline"
            >
              {item.origin.agent?.name ?? t("agent")} ·{" "}
              {t(`entryKinds.${item.origin.entryKind}`)}
            </Link>
          ) : (
            "—"
          ),
          <StatusBadge key="state" status={item.state} />,
          <Duration key="duration" ms={item.durationMs} />,
          <RelativeTime key="time" value={item.startedAt} />,
        ],
      }))}
    />
  );
}
