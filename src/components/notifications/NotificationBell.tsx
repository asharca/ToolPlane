"use client";

import { useEffect, useId, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { NotificationBell as MotionNotificationBell } from "@/components/motion/notification-bell";
import { Tooltip } from "@/components/motion/tooltip";
import { getUnreadNotificationCountAction } from "@/lib/notifications/actions";
import { cn } from "@/lib/utils";

export function NotificationBell({
  compact = false,
  tooltipSide = "right",
  workspaceSlug,
}: {
  compact?: boolean;
  tooltipSide?: "top" | "right" | false;
  workspaceSlug?: string;
}) {
  const t = useTranslations("console.notifications");
  const pathname = usePathname() ?? "";
  const router = useRouter();
  const [count, setCount] = useState<number | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const statusId = useId();
  const request = useRef<Promise<{ count: number } | { error: string }> | null>(
    null,
  );
  const href = workspaceSlug
    ? `/app/${encodeURIComponent(workspaceSlug)}/notifications`
    : "/app?view=notifications";
  const isActive = workspaceSlug
    ? pathname === href || pathname.startsWith(`${href}/`)
    : false;

  useEffect(() => {
    let active = true;
    let refreshing = false;
    async function refresh() {
      if (refreshing || document.visibilityState === "hidden") return;
      refreshing = true;
      try {
        const pending = request.current ?? getUnreadNotificationCountAction();
        request.current = pending;
        const result = await pending;
        if (!active) return;
        if ("count" in result) {
          setCount(result.count);
          setUnavailable(false);
        } else {
          setUnavailable(true);
        }
      } catch {
        if (active) setUnavailable(true);
      } finally {
        refreshing = false;
        request.current = null;
      }
    }
    void refresh();
    const interval = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("toolplane:notifications-changed", refresh);
    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("toolplane:notifications-changed", refresh);
    };
  }, []);

  const label = count === null ? t("title") : t("bellUnread", { count });
  const tooltipLabel = unavailable
    ? `${label} — ${t("countUnavailable")}`
    : label;

  const trigger = (
    <MotionNotificationBell
      count={count ?? 0}
      max={99}
      labels={{
        notifications: t("title"),
        unread: t.raw("bellUnread") as string,
      }}
      aria-label={label}
      aria-current={isActive ? "page" : undefined}
      aria-describedby={unavailable ? statusId : undefined}
      title={compact ? undefined : tooltipLabel}
      onClick={(event) => {
        event.preventDefault();
        router.push(href);
      }}
      className={cn(
        "h-9 shrink-0 rounded-lg border-transparent text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-[18px] [&_svg]:shrink-0",
        isActive
          ? "bg-foreground/[0.08] font-medium hover:bg-foreground/[0.08]"
          : "font-normal hover:bg-foreground/5",
        compact ? "w-9 justify-center px-0" : "w-full justify-start gap-2 px-2",
      )}
    >
      {!compact ? (
        <span className="min-w-0 flex-1 truncate text-left">{t("title")}</span>
      ) : null}
    </MotionNotificationBell>
  );

  return (
    <>
      <Tooltip
        content={tooltipLabel}
        disabled={!compact || !tooltipSide}
        side={tooltipSide || "right"}
      >
        {trigger}
      </Tooltip>
      <span id={statusId} role="status" className="sr-only">
        {unavailable ? t("countUnavailable") : ""}
      </span>
    </>
  );
}
