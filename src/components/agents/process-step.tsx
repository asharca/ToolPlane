"use client";

import { ChevronRight } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { AgentDisclosure } from "@/components/agents/agent-disclosure";
import { cn } from "@/lib/utils";

/**
 * Open state that follows `defaultOpen` (e.g. a status) until the reader
 * toggles it; from then on only the reader's choice counts.
 */
export function useStepOpen(defaultOpen: boolean): [boolean, () => void] {
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = chosen ?? defaultOpen;
  return [open, () => setChosen(!open)];
}

export interface ProcessStepProps {
  /** Without a label the details stand alone and stay shown. */
  label?: ReactNode;
  /** Present only when there is something to reveal; mounted on first open. */
  details?: () => ReactNode;
  open?: boolean;
  onToggle?: () => void;
  tone?: "muted" | "failed";
  size?: "header" | "row";
  className?: string;
  detailsClassName?: string;
}

/**
 * One plain-text process line; expandable lines end in a turning chevron.
 * The element tree stays the same whether or not a label or details exist, so
 * nested steps keep their state when a line gains a heading or a payload.
 */
export function ProcessStep({
  label,
  details,
  open = false,
  onToggle,
  tone = "muted",
  size = "row",
  className,
  detailsClassName,
}: ProcessStepProps) {
  const id = useId();
  const headless = label === undefined;
  const shown = headless || open;
  const [visited, setVisited] = useState(shown);
  if (shown && !visited) setVisited(true);
  const line = cn(
    "flex min-w-0 max-w-full items-center gap-1.5 text-left",
    size === "header" ? "min-h-7 text-sm font-medium" : "min-h-6 text-[13px]",
    tone === "failed" ? "text-destructive/90" : "text-muted-foreground",
  );
  return (
    <div className={cn("min-w-0", className)}>
      {headless ? null : details ? (
        <button
          id={`${id}-trigger`}
          type="button"
          aria-expanded={open}
          aria-controls={`${id}-content`}
          onClick={onToggle}
          className={cn(
            line,
            "group rounded-md outline-none transition-colors focus-visible:ring-1 focus-visible:ring-border",
            tone === "failed"
              ? "hover:text-destructive"
              : "hover:text-foreground",
          )}
        >
          {label}
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "size-3.5 shrink-0 opacity-60 transition-transform group-hover:opacity-100 motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
        </button>
      ) : (
        <div className={line}>{label}</div>
      )}
      {details ? (
        <AgentDisclosure
          id={`${id}-content`}
          {...(headless
            ? {}
            : { role: "region", "aria-labelledby": `${id}-trigger` })}
          open={shown}
        >
          {visited ? <div className={detailsClassName}>{details()}</div> : null}
        </AgentDisclosure>
      ) : null}
    </div>
  );
}
