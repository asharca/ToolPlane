"use client";

import type { ReactNode } from "react";
import { AlertCircle } from "lucide-react";
import { cn } from "@/lib/utils";

export const conversationErrorActionClassName =
  "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-border/80 bg-background/90 px-2.5 text-xs font-medium text-foreground shadow-2xs transition-colors hover:bg-background disabled:pointer-events-none disabled:opacity-50";

export const conversationErrorSubtleActionClassName =
  "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground disabled:pointer-events-none disabled:opacity-50";

export function ConversationErrorCard({
  children,
  actions,
  className,
}: {
  children: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div
      role="alert"
      data-ui="conversation-error-card"
      className={cn(
        "flex w-full min-w-0 flex-col gap-2.5 rounded-xl border border-destructive/20 bg-destructive/[0.045] px-3.5 py-2.5 text-sm sm:flex-row sm:items-center sm:justify-between sm:gap-3 dark:border-destructive/25 dark:bg-destructive/[0.07]",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5 sm:items-center">
        <span
          aria-hidden="true"
          className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-lg bg-destructive/12 text-destructive sm:mt-0"
        >
          <AlertCircle className="size-3.5" />
        </span>
        <div className="min-w-0 flex-1 break-words text-[13px] leading-5 text-foreground/90">
          {children}
        </div>
      </div>
      {actions ? (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 pl-8 sm:pl-0">
          {actions}
        </div>
      ) : null}
    </div>
  );
}
