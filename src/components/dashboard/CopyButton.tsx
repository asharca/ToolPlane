"use client";

import { useTranslations } from "next-intl";
import type {
  ButtonSize,
  ButtonVariant,
} from "@/components/motion/button/base";
import { CopyButton as MotionCopyButton } from "@/components/motion/copy-button";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/utils";

export { copyText };

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    "border-transparent bg-primary text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground",
  secondary:
    "border-border bg-card text-foreground hover:bg-muted/60 hover:text-foreground",
  outline:
    "border-border bg-transparent text-foreground hover:bg-muted/60 hover:text-foreground",
  ghost:
    "border-transparent bg-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
  destructive:
    "border-transparent bg-destructive text-destructive-foreground hover:bg-destructive/90 hover:text-destructive-foreground",
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  sm: "h-8 px-2.5 text-xs",
  md: "h-9 px-3 text-sm",
  lg: "h-10 px-4 text-sm",
  icon: "size-8 justify-center px-0",
};

export function CopyButton({
  text,
  label,
  className,
  iconOnly = false,
  variant = "secondary",
  size,
}: {
  text: string;
  label?: string;
  className?: string;
  iconOnly?: boolean;
  variant?: ButtonVariant;
  size?: ButtonSize;
}) {
  const t = useTranslations("console.common");
  const resolvedLabel = label ?? t("copy");
  const resolvedSize = size ?? (iconOnly ? "icon" : "sm");

  return (
    <MotionCopyButton
      value={text}
      showLabel={!iconOnly}
      labels={{ copy: resolvedLabel, copied: t("copied") }}
      title={iconOnly ? resolvedLabel : undefined}
      className={cn(
        "rounded-lg",
        VARIANT_CLASSES[variant],
        SIZE_CLASSES[resolvedSize],
        className,
      )}
    />
  );
}
