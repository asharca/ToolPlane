"use client";

import { useTranslations } from "next-intl";
import { DashboardTable } from "@/components/dashboard/DashboardUI";
import { useRuntimeErrorText } from "@/components/dashboard/useRuntimeErrorText";
import type { AgentRunSummary } from "@/lib/observability/views/types";
import {
  Duration,
  EmptyState,
  InspectableCell,
  RelativeTime,
  StatusBadge,
} from "./LogPrimitives";

export function AgentRunTable({
  items,
  detailBase,
  showWorkspace = false,
  returnTo,
  onInspect,
}: {
  items: AgentRunSummary[];
  detailBase: string;
  showWorkspace?: boolean;
  returnTo?: string;
  onInspect?: (id: string) => void;
}) {
  const t = useTranslations("console.observability.viewer");
  const describeRuntimeError = useRuntimeErrorText();
  if (!items.length) return <EmptyState />;
  return (
    <DashboardTable
      minWidth="56rem"
      selectable={false}
      adjustableColumns={false}
      headers={[
        ...(showWorkspace ? [{ label: t("workspace") }] : []),
        { label: t("agent") },
        { label: t("source") },
        { label: t("actor") },
        { label: t("status") },
        {
          label: t("toolCallsAndDelegations"),
          align: "right",
          width: "14rem",
        },
        { label: t("duration"), align: "right" },
        { label: t("time"), align: "right" },
      ]}
      rows={items.map((item) => ({
        id: item.taskId,
        cells: [
          ...(showWorkspace ? [item.workspace?.name ?? "—"] : []),
          <InspectableCell
            key="agent"
            href={`${detailBase}/${encodeURIComponent(item.taskId)}${returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : ""}`}
            onInspect={onInspect ? () => onInspect(item.taskId) : undefined}
          >
            <span>{item.agent?.name ?? t("agent")}</span>
            {item.error && (
              <span
                className="text-xs text-destructive"
                title={describeRuntimeError(item.error)?.text ?? item.error}
              >
                {describeRuntimeError(item.error)?.text ?? item.error}
              </span>
            )}
          </InspectableCell>,
          <span key="source">
            {t(`entryKinds.${item.entryKind}`)}
            {item.source && (
              <span
                className="block max-w-64 truncate text-xs text-muted-foreground"
                title={item.source.title ?? item.source.id}
              >
                {item.source.title ?? item.source.id}
              </span>
            )}
          </span>,
          item.actor.name,
          <StatusBadge key="state" status={item.state} />,
          <span key="counts" className="tabular-nums text-muted-foreground">
            {item.toolCallCount} / {item.delegationCount}
          </span>,
          <Duration key="duration" ms={item.durationMs} />,
          <RelativeTime key="time" value={item.startedAt} />,
        ],
      }))}
    />
  );
}
