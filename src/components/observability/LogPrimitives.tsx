"use client";

import { useEffect, useState, type ReactNode } from "react";
import type { AgentTraceSpan } from "@/components/agents/agent-traces";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { PanelRightOpen, ScrollText } from "lucide-react";
import {
  AnimatedBadge,
  type AnimatedBadgeStatus,
} from "@/components/motion/animated-badge";
import { Button } from "@/components/motion/button";
import { DashboardEmptyState } from "@/components/dashboard/DashboardUI";

/** Primary log cell: truncating detail link plus an optional side-panel preview that never overlaps it. */
export function InspectableCell({
  href,
  onInspect,
  children,
}: {
  href: string;
  onInspect?: () => void;
  children: ReactNode;
}) {
  const common = useTranslations("common");
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Link
        href={href}
        className="min-w-0 flex-1 font-medium text-primary hover:underline [&>span]:block [&>span]:truncate"
      >
        {children}
      </Link>
      {onInspect ? (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
          title={common("preview")}
          aria-label={common("preview")}
          onClick={onInspect}
        >
          <PanelRightOpen className="size-3.5" />
        </Button>
      ) : null}
    </div>
  );
}

export function RelativeTime({ value }: { value: string }) {
  const locale = useLocale();
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const date = new Date(value);
  const seconds = now === null ? 0 : Math.round((date.getTime() - now) / 1000);
  const absSeconds = Math.abs(seconds);
  const unit =
    absSeconds < 60
      ? "second"
      : absSeconds < 3600
        ? "minute"
        : absSeconds < 86400
          ? "hour"
          : "day";
  const divisor =
    unit === "second"
      ? 1
      : unit === "minute"
        ? 60
        : unit === "hour"
          ? 3600
          : 86400;
  const fullLabel =
    now === null ? date.toISOString() : date.toLocaleString(locale);
  const display =
    now === null
      ? value.slice(5, 16).replace("T", " ")
      : absSeconds < 86400
        ? new Intl.RelativeTimeFormat(locale, {
            numeric: "auto",
            style: "narrow",
          }).format(Math.round(seconds / divisor), unit)
        : date.toLocaleString(locale, {
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            hourCycle: "h23",
          });
  return (
    <time
      dateTime={value}
      title={`${fullLabel} (${date.toISOString()})`}
      className="whitespace-nowrap text-xs tabular-nums text-muted-foreground"
    >
      {display}
    </time>
  );
}

export function Duration({ ms }: { ms: number | null }) {
  return (
    <span className="whitespace-nowrap tabular-nums">
      {ms === null
        ? "—"
        : ms < 1000
          ? `${Math.round(ms)} ms`
          : `${(ms / 1000).toFixed(2)} s`}
    </span>
  );
}

/** Task, run and call states arrive as `TASK_STATE_COMPLETED`, `completed` or `success`. */
function normalizeRunState(status: string): string {
  return status
    .replace(/^TASK_STATE_/, "")
    .toLowerCase()
    .replace(/_/g, "-");
}

export function traceStatus(status: string): AgentTraceSpan["status"] {
  const normalized = normalizeRunState(status);
  if (normalized === "completed" || normalized === "success")
    return "completed";
  if (
    normalized === "failed" ||
    normalized === "rejected" ||
    normalized === "error"
  )
    return "failed";
  if (normalized === "canceled" || normalized === "cancelled")
    return "cancelled";
  return "running";
}

export function StatusBadge({ status }: { status: string }) {
  const t = useTranslations("console.observability.viewer");
  const normalized = normalizeRunState(status);
  const tone: AnimatedBadgeStatus = ["success", "completed"].includes(
    normalized,
  )
    ? "success"
    : ["error", "failed", "rejected"].includes(normalized)
      ? "danger"
      : ["working", "submitted"].includes(normalized)
        ? "info"
        : ["input-required", "auth-required"].includes(normalized)
          ? "warning"
          : "neutral";
  const label = t.has(`states.${normalized}`)
    ? t(`states.${normalized}`)
    : status;
  return (
    <AnimatedBadge
      status={tone}
      size="sm"
      showIcon
      pulse={normalized === "working"}
    >
      {label}
    </AnimatedBadge>
  );
}

export function EmptyState({ message }: { message?: string }) {
  const t = useTranslations("console.observability.viewer");
  return (
    <DashboardEmptyState icon={ScrollText} title={message ?? t("empty")} />
  );
}
