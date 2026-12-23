"use client";

import { motion, useReducedMotion } from "motion/react";
import type { ReactNode } from "react";
import { EASE_OUT, SPRING_SWAP } from "@/lib/ease";
import { cn } from "@/lib/utils";

export function AnimatedEmptyStateFrame({
  icon,
  title,
  description,
  children,
  actions,
  className,
}: {
  icon?: ReactNode;
  title?: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  const reduce = useReducedMotion() ?? false;

  return (
    <motion.div
      initial={reduce ? false : { opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={reduce ? { duration: 0 } : { duration: 0.24, ease: EASE_OUT }}
      className={cn(
        "flex min-h-48 flex-col items-center justify-center gap-3 p-6 text-center",
        className,
      )}
    >
      {icon ? (
        <motion.span
          aria-hidden="true"
          whileHover={reduce ? undefined : { y: -2, scale: 1.04 }}
          transition={SPRING_SWAP}
          className="inline-flex size-11 items-center justify-center rounded-2xl border border-border/70 bg-muted/40 text-muted-foreground"
        >
          {icon}
        </motion.span>
      ) : null}
      {title ? <h2 className="text-sm font-medium">{title}</h2> : null}
      {description ? (
        <p className="max-w-md text-sm text-muted-foreground">{description}</p>
      ) : null}
      {children}
      {actions}
    </motion.div>
  );
}
