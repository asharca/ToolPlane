"use client";

import type { ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useTranslations } from "next-intl";
import { Button, type ButtonProps } from "@/components/motion/button/base";
import { CenterMorphModalClose } from "@/components/motion/center-morph-modal";
import { useSidebarScroll } from "@/components/dashboard/useSidebarScroll";
import { FormSelect } from "@/components/ui/FormSelect";
import { cn } from "@/lib/utils";

export function DialogHeader({
  title,
  description,
  icon,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <header className={cn("shrink-0 px-6 pt-5 pb-4 pr-12", className)}>
      <h2 className="flex items-center gap-2 text-base font-semibold">
        {icon}
        {title}
      </h2>
      {description ? (
        <div className="mt-2 text-sm text-muted-foreground">{description}</div>
      ) : null}
    </header>
  );
}

export function DialogBody({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-6 py-5",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function DialogFooter({
  start,
  cancel,
  children,
  className,
}: {
  start?: ReactNode;
  cancel?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <footer
      className={cn(
        "sticky bottom-0 z-10 flex shrink-0 flex-wrap items-center gap-3 border-t border-border bg-background px-6 py-4 [&_button]:h-10 [&_button]:text-sm",
        className,
      )}
    >
      {start ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">{start}</div>
      ) : null}
      <div className="ml-auto flex shrink-0 flex-wrap items-center gap-2">
        {cancel}
        {children}
      </div>
    </footer>
  );
}

export function DialogCancel({ children, onClick, ...props }: ButtonProps) {
  const t = useTranslations("common");
  return (
    <CenterMorphModalClose>
      <Button
        {...props}
        type="button"
        variant="ghost"
        size="md"
        onClick={onClick}
      >
        {children ?? t("cancel")}
      </Button>
    </CenterMorphModalClose>
  );
}

export type DialogNavItem = {
  id: string;
  label: string;
  icon?: ReactNode;
  dirty?: boolean;
  disabled?: boolean;
  /** Starts a new group, set apart by whitespace only. */
  separated?: boolean;
  /** Optional collapsible group identifier. */
  group?: string;
};

export function DialogNav({
  items,
  active,
  onSelect,
  label,
  footer,
  collapsibleGroup,
  className,
}: {
  items: DialogNavItem[];
  active: string;
  onSelect: (id: string) => void;
  label?: string;
  /** Quiet status shown under the navigation, e.g. the published version. */
  footer?: ReactNode;
  collapsibleGroup?: {
    id: string;
    label: string;
    open: boolean;
    onToggle: () => void;
    dirty?: boolean;
  };
  className?: string;
}) {
  const t = useTranslations("common");
  const navLabel = label ?? t("edit");
  const onSidebarScroll = useSidebarScroll();
  const primaryItems = collapsibleGroup
    ? items.filter((item) => item.group !== collapsibleGroup.id)
    : items;
  const groupedItems = collapsibleGroup
    ? items.filter((item) => item.group === collapsibleGroup.id)
    : [];

  const renderNavButton = (item: DialogNavItem) => (
    <div key={item.id}>
      <Button
        disabled={item.disabled}
        type="button"
        size="md"
        variant="ghost"
        aria-current={active === item.id ? "page" : undefined}
        onClick={() => onSelect(item.id)}
        className={cn(
          "h-9 w-full justify-start rounded-lg px-3 text-sm [&_svg]:size-4",
          active === item.id && "bg-muted font-medium text-foreground",
        )}
      >
        {item.icon}
        <span className="min-w-0 truncate">{item.label}</span>
        {item.dirty ? (
          <span
            className="ml-auto size-1.5 shrink-0 rounded-full bg-primary"
            role="img"
            aria-label={t("modified")}
          />
        ) : null}
      </Button>
    </div>
  );

  return (
    <aside
      onScroll={onSidebarScroll}
      className={cn(
        "sidebar-scroll shrink-0 border-b border-border p-3 md:flex md:w-56 md:flex-col md:overflow-y-auto md:overscroll-contain md:border-r md:border-b-0",
        className,
      )}
    >
      <FormSelect
        label={navLabel}
        value={active}
        onValueChange={onSelect}
        className="md:hidden"
        options={items.map((item) => ({
          value: item.id,
          label: item.dirty ? `${item.label} · ${t("modified")}` : item.label,
          disabled: item.disabled,
        }))}
      />
      <nav aria-label={navLabel} className="hidden flex-1 space-y-0.5 md:block">
        {primaryItems.map(renderNavButton)}
        {collapsibleGroup && groupedItems.length > 0 ? (
          <div className="pt-2">
            <Button
              type="button"
              size="md"
              variant="ghost"
              aria-expanded={collapsibleGroup.open}
              onClick={collapsibleGroup.onToggle}
              className="h-9 w-full justify-between rounded-lg px-3 text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              <span className="min-w-0 truncate">{collapsibleGroup.label}</span>
              <span className="flex shrink-0 items-center gap-1.5">
                {!collapsibleGroup.open && collapsibleGroup.dirty ? (
                  <span
                    className="size-1.5 shrink-0 rounded-full bg-primary"
                    role="img"
                    aria-label={t("modified")}
                  />
                ) : null}
                {collapsibleGroup.open ? (
                  <ChevronDown className="size-3.5" aria-hidden="true" />
                ) : (
                  <ChevronRight className="size-3.5" aria-hidden="true" />
                )}
              </span>
            </Button>
            {collapsibleGroup.open ? (
              <div className="mt-0.5 space-y-0.5">
                {groupedItems.map(renderNavButton)}
              </div>
            ) : null}
          </div>
        ) : null}
      </nav>
      {footer ? (
        <p className="mt-2 px-1 text-xs text-muted-foreground md:px-3">
          {footer}
        </p>
      ) : null}
    </aside>
  );
}

export function DialogField({
  label,
  htmlFor,
  description,
  dirty,
  layout = "stack",
  fill = false,
  children,
  className,
}: {
  label: ReactNode;
  htmlFor?: string;
  description?: ReactNode;
  dirty?: boolean;
  /** `row` puts a content-width control beside its label. */
  layout?: "stack" | "row";
  /** Stretches a stacked field and its control to the remaining height of a flex column. */
  fill?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const t = useTranslations("common");
  const row = layout === "row";
  const heading = (
    <label
      htmlFor={htmlFor}
      className="flex flex-wrap items-center gap-2 text-sm font-medium"
    >
      {label}
      <span className="hidden rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary group-data-[dirty=true]/dialog-field:inline-block">
        {t("modified")}
      </span>
    </label>
  );
  const hint = description ? (
    <div className="text-xs text-muted-foreground">{description}</div>
  ) : null;
  return (
    <div
      data-dialog-field=""
      data-dirty={dirty ? "true" : undefined}
      data-dialog-field-controlled={dirty !== undefined ? "" : undefined}
      className={cn(
        "group/dialog-field relative",
        row
          ? "flex min-h-9 flex-wrap items-center justify-between gap-x-6 gap-y-2"
          : fill
            ? "flex min-h-0 flex-1 flex-col gap-2"
            : "space-y-2",
        className,
      )}
    >
      {row ? (
        <div className="min-w-0 flex-1 space-y-0.5">
          {heading}
          {hint}
        </div>
      ) : (
        heading
      )}
      <div
        className={cn(
          "rounded-lg [[data-dirty=true]_&]:ring-1 [[data-dirty=true]_&]:ring-primary/50",
          row && "min-w-0 max-w-full shrink-0",
          fill && !row && "flex min-h-0 flex-1 flex-col",
        )}
      >
        {children}
      </div>
      {row ? null : hint}
    </div>
  );
}
