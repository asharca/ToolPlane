"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { Tooltip } from "@/components/motion/tooltip";
import { useFeedbackCapture } from "./FeedbackScreenshotCapture";
import { FEEDBACK_NAV_ITEM } from "./workspace-nav";

function inferRouteFeedbackContext(slug: string): {
  workSessionId?: string;
  agentId?: string;
} {
  if (typeof window === "undefined") return {};
  const prefix = `/app/${slug}/`;
  const pathname = window.location.pathname;
  const rest = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : "";
  const segments = rest.split("/").filter(Boolean);

  if (segments[0] === "work") {
    const workSessionId =
      new URLSearchParams(window.location.search).get("w")?.trim() || undefined;
    return { workSessionId };
  }
  if (segments[0] === "agents" && segments[1] && segments[1] !== "new") {
    return { agentId: decodeURIComponent(segments[1]) };
  }
  return {};
}

export function FeedbackCaptureTrigger({
  slug,
  active,
  compact,
  label,
  icon,
  onBeforeCapture,
}: {
  slug: string;
  active: boolean;
  compact: boolean;
  label: string;
  icon: ReactNode;
  onBeforeCapture?: () => void;
}) {
  const { startFeedbackCapture, capturing } = useFeedbackCapture();
  const href = `/app/${slug}/${FEEDBACK_NAV_ITEM.segment}`;
  const itemClassName = `flex h-9 w-full items-center gap-2 overflow-hidden rounded-lg px-2 text-left text-sm text-foreground transition-colors [&_svg]:size-[18px] ${
    active ? "bg-foreground/[0.08] font-medium" : "hover:bg-foreground/5"
  }`;

  return (
    <Tooltip
      content={label}
      open={compact ? undefined : false}
      side="right"
      wrapperClassName="flex w-full"
    >
      {active ? (
        <Link
          href={href}
          aria-current="page"
          aria-label={compact ? label : undefined}
          className={itemClassName}
        >
          <span
            aria-hidden="true"
            className="grid size-5 shrink-0 place-items-center"
          >
            {icon}
          </span>
          <span className="truncate group-data-[state=collapsed]/sidebar:hidden">
            {label}
          </span>
        </Link>
      ) : (
        <button
          type="button"
          disabled={capturing}
          aria-label={compact ? label : undefined}
          onClick={() => {
            onBeforeCapture?.();
            const inferred = inferRouteFeedbackContext(slug);
            void startFeedbackCapture({
              workspaceSlug: slug,
              category: "bug",
              ...inferred,
            });
          }}
          className={itemClassName}
        >
          <span
            aria-hidden="true"
            className="grid size-5 shrink-0 place-items-center"
          >
            {icon}
          </span>
          <span className="truncate group-data-[state=collapsed]/sidebar:hidden">
            {label}
          </span>
        </button>
      )}
    </Tooltip>
  );
}
