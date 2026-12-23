"use client";

// Domain adapter for https://asharca.github.io/ui/components/blocks/model-selector.
import {
  Check,
  ChevronDown,
  ChevronRight,
  Layers,
  Loader2,
  Search,
  Settings2,
  X,
} from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useTranslations } from "next-intl";
import { Button } from "@/components/motion/button";
import {
  MorphPopover,
  MorphPopoverContent,
  MorphPopoverTrigger,
} from "@/components/motion/popover-morph";
import { useRowCursor } from "@/lib/hooks/use-row-cursor";
import { useOnOpen } from "@/lib/hooks/use-on-open";
import { SPRING_LAYOUT } from "@/lib/ease";
import { cn } from "@/lib/utils";
import {
  MODEL_PRIMARY_TYPES,
  inferModelPrimaryType,
  type ModelPrimaryType,
} from "@/lib/agents/model-catalog";

export type ModelRecordOption = {
  modelId: string;
  primaryType: string;
  capabilities?: string[];
  inputModalities?: string[];
  cost?: unknown;
};

export type ModelProviderOption = {
  id: string;
  name: string;
  models: string[];
  modelRecords?: ModelRecordOption[];
  /** Server-computed via `reasoningModelIds`; drives reasoning controls. */
  reasoningModels?: string[];
};

export type ModelSelection = { providerId: string; model: string };

/** A per-model choice (e.g. thinking effort) offered in a submenu beside each supporting row. */
export type ModelVariantMenu = {
  label: string;
  value: string;
  options: { value: string; label: string; note?: string }[];
  supports: (selection: ModelSelection) => boolean;
  disabled?: boolean;
  onSelect: (selection: ModelSelection, value: string) => void;
};

export function resolveModelPrimaryType(
  provider: Pick<ModelProviderOption, "models" | "modelRecords">,
  modelId: string,
): ModelPrimaryType {
  const record = provider.modelRecords?.find(
    (item) => item.modelId === modelId,
  );
  if (
    record &&
    MODEL_PRIMARY_TYPES.includes(record.primaryType as ModelPrimaryType)
  ) {
    return record.primaryType as ModelPrimaryType;
  }
  return inferModelPrimaryType(modelId);
}

type ModelRow = ModelSelection & {
  id: string;
  provider: string;
  primaryType: ModelPrimaryType;
  tags: string[];
  description: string;
  inputPrice: string | null;
  outputPrice: string | null;
};

const SIZE_CLASS = {
  sm: {
    panel:
      "h-[min(360px,calc(100dvh-24px))] w-[min(320px,calc(100vw-24px))] text-xs",
    row: "h-7 gap-1.5 px-2 text-xs",
    icon: "size-5",
    search: "h-9 px-2.5",
    detail: "w-[min(280px,calc(100vw-24px))] p-3 text-xs",
  },
  md: {
    panel:
      "h-[min(440px,calc(100dvh-24px))] w-[min(400px,calc(100vw-24px))] text-xs",
    row: "h-8 gap-2 px-2 text-xs",
    icon: "size-6",
    search: "h-10 px-3",
    detail: "w-[min(336px,calc(100vw-24px))] p-3 text-xs",
  },
  lg: {
    panel:
      "h-[min(520px,calc(100dvh-24px))] w-[min(480px,calc(100vw-24px))] text-sm",
    row: "h-10 gap-2.5 px-3 text-sm",
    icon: "size-7",
    search: "h-12 px-4",
    detail: "w-[min(384px,calc(100vw-24px))] p-4 text-sm",
  },
};
const SCROLLBAR_CLASS =
  "[scrollbar-width:thin] [scrollbar-gutter:stable] [scrollbar-color:color-mix(in_oklab,var(--foreground)_18%,transparent)_transparent] hover:[scrollbar-color:color-mix(in_oklab,var(--foreground)_30%,transparent)_transparent] [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-lg [&::-webkit-scrollbar-thumb]:bg-foreground/20 [&::-webkit-scrollbar-thumb:hover]:bg-foreground/30";
const selectionId = (selection: ModelSelection) =>
  JSON.stringify([selection.providerId, selection.model]);

export type ModelPickerTriggerProps = Omit<
  ComponentProps<"button">,
  "children"
> & {
  /** `field` fills form rows at select height; `compact` is the composer pill. */
  layout?: "field" | "compact";
  /** Visible text: the chosen model, or a localized prompt when empty. */
  label: string;
  /** Renders `label` as an unselected prompt. */
  placeholder?: boolean;
  /** Provider display name; the field layout shows its initial when no `icon`. */
  provider?: string;
  icon?: ReactNode;
  /** Secondary text before the arrow (provider name, default marker). */
  note?: ReactNode;
  pending?: boolean;
};

/**
 * Trigger for {@link ModelPicker}. The picker's popover injects id, ref,
 * onClick and aria-expanded through the spread props; aria-expanded drives the
 * open-state arrow.
 */
export function ModelPickerTrigger({
  layout = "field",
  label,
  placeholder = false,
  provider,
  icon,
  note,
  pending = false,
  className,
  type = "button",
  ...props
}: ModelPickerTriggerProps) {
  const field = layout === "field";
  const leading =
    icon ??
    (field ? (
      <span className="flex size-6 items-center justify-center rounded-full bg-muted text-[10px] font-semibold text-muted-foreground">
        {provider?.charAt(0).toUpperCase() || "M"}
      </span>
    ) : null);
  return (
    <button
      type={type}
      aria-busy={pending || undefined}
      {...props}
      className={cn(
        "group flex min-w-0 items-center text-left font-normal outline-none transition-colors focus-visible:ring-2 focus-visible:ring-foreground/20 disabled:cursor-not-allowed disabled:opacity-50",
        field
          ? "h-10 w-full gap-3 rounded-xl border border-border bg-background px-3 text-sm text-foreground hover:border-(--color-border-strong) aria-expanded:border-(--color-border-strong)"
          : "h-8 max-w-[min(16rem,45vw)] gap-1.5 rounded-full bg-muted/50 px-3 text-xs text-muted-foreground hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground",
        className,
      )}
    >
      {leading ? (
        <span
          aria-hidden
          className={cn(
            "flex shrink-0 items-center justify-center text-muted-foreground",
            field ? "size-6" : "size-1.5",
          )}
        >
          {leading}
        </span>
      ) : null}
      <span
        className={cn(
          "min-w-0 flex-1 truncate",
          placeholder && "text-muted-foreground",
        )}
      >
        {label}
      </span>
      {note ? (
        <span
          className={cn(
            "shrink-0 truncate text-muted-foreground",
            field ? "hidden max-w-[35%] text-xs sm:block" : "text-xs",
          )}
        >
          {note}
        </span>
      ) : null}
      <span
        aria-hidden
        className={cn(
          "flex shrink-0 items-center justify-center text-muted-foreground",
          field ? "size-4" : "size-3.5",
        )}
      >
        {pending ? (
          <Loader2 className="size-full animate-spin motion-reduce:animate-none" />
        ) : (
          <ChevronDown className="size-full transition-transform duration-150 group-aria-expanded:rotate-180 motion-reduce:transition-none" />
        )}
      </span>
    </button>
  );
}

export function ModelPicker({
  providers,
  value,
  onSelect,
  trigger,
  open: controlledOpen,
  onOpenChange,
  pending = false,
  pendingValue = null,
  error,
  closeOnSelect = true,
  onConfigure,
  allowedTypes,
  emptyMessage,
  size = "md",
  variants,
  className,
}: {
  providers: ModelProviderOption[];
  value: ModelSelection | null;
  onSelect: (selection: ModelSelection) => void;
  trigger: ReactElement;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  pending?: boolean;
  pendingValue?: ModelSelection | null;
  error?: string | null;
  closeOnSelect?: boolean;
  onConfigure?: () => void;
  allowedTypes?: readonly ModelPrimaryType[];
  emptyMessage?: string;
  size?: "sm" | "md" | "lg";
  variants?: ModelVariantMenu;
  /** Outer layout only, e.g. `flex w-full` so a field trigger fills its row. */
  className?: string;
}) {
  const t = useTranslations("console.agents");
  const uid = useId();
  const reduce = useReducedMotion() ?? false;
  const sizes = SIZE_CLASS[size];
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const [query, setQuery] = useState("");
  const [providerFilter, setProviderFilter] = useState<string>("all");
  const showProviderRail = providers.length > 1;
  const rootRef = useRef<HTMLFieldSetElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const detailAnchor = useRef<HTMLElement | null>(null);
  const detailTimer = useRef<number | undefined>(undefined);
  const focusVariant = useRef(false);
  const touchPress = useRef(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [detailPosition, setDetailPosition] = useState({ top: 12, left: 12 });
  const [placement, setPlacement] = useState<{
    side: "top" | "bottom";
    align: "start" | "end";
  }>({ side: "bottom", align: "start" });
  const selected = pending && pendingValue ? pendingValue : value;
  const selectedId = selected ? selectionId(selected) : "";
  const groups = useMemo(() => {
    const typeLabels: Record<ModelPrimaryType, string> = {
      text: t("modelTypeText"),
      image: t("modelTypeImage"),
      embedding: t("modelTypeEmbedding"),
      rerank: t("modelTypeRerank"),
    };
    const search = query.trim().toLocaleLowerCase();
    const scopedProviders =
      !search && providerFilter !== "all"
        ? providers.filter((provider) => provider.id === providerFilter)
        : providers;
    return scopedProviders.flatMap((provider) => {
      const records = new Map(
        provider.modelRecords?.map((record) => [record.modelId, record]),
      );
      const models = [...new Set(provider.models.filter(Boolean))];
      if (
        value?.providerId === provider.id &&
        value.model &&
        !models.includes(value.model)
      )
        models.unshift(value.model);
      const items = models
        .map((model): ModelRow => {
          const record = records.get(model);
          const primaryType = resolveModelPrimaryType(provider, model);
          const tags = [
            typeLabels[primaryType],
            ...(record?.capabilities?.includes("reasoning")
              ? [t("capabilityReasoning")]
              : []),
            ...(record?.capabilities?.includes("function_calling")
              ? [t("capabilityTools")]
              : []),
            ...(record?.inputModalities?.includes("image")
              ? [t("modalityVision")]
              : []),
            ...(record?.inputModalities?.includes("audio")
              ? [t("modalityAudio")]
              : []),
            ...(record?.inputModalities?.includes("video")
              ? [t("modalityVideo")]
              : []),
          ];
          const price = (field: "input" | "output") => {
            const rate =
              record?.cost && typeof record.cost === "object"
                ? (record.cost as Record<string, unknown>)[field]
                : null;
            return typeof rate === "number" &&
              Number.isFinite(rate) &&
              rate >= 0
              ? String(rate)
              : null;
          };
          const inputPrice = price("input");
          const outputPrice = price("output");
          return {
            id: selectionId({ providerId: provider.id, model }),
            providerId: provider.id,
            model,
            provider: provider.name,
            primaryType,
            tags,
            inputPrice,
            outputPrice,
            description: `${tags.join(", ")}${inputPrice !== null ? `; ${t("catalogInputPrice")} ${inputPrice} $/M` : ""}${outputPrice !== null ? `; ${t("catalogOutputPrice")} ${outputPrice} $/M` : ""}`,
          };
        })
        .filter(
          (model) =>
            !allowedTypes?.length ||
            allowedTypes.includes(model.primaryType) ||
            (value?.providerId === provider.id && value.model === model.model),
        )
        .filter((model) =>
          [model.model, provider.name, provider.id, ...model.tags]
            .join(" ")
            .toLocaleLowerCase()
            .includes(search),
        );
      return items.length
        ? [{ id: provider.id, label: provider.name, items }]
        : [];
    });
  }, [providers, providerFilter, value, query, allowedTypes, t]);
  const rows = useMemo(() => groups.flatMap((group) => group.items), [groups]);
  const { activeIndex, moveTo, moveActive } = useRowCursor(rows, query);
  const active = rows[activeIndex];
  const detail = open ? rows.find((row) => row.id === detailId) : undefined;
  const variantRow = detail && variants?.supports(detail) ? detail : undefined;
  const variantLabel = variants?.options.find(
    (option) => option.value === variants.value,
  )?.label;

  const clearDetailTimer = () => {
    window.clearTimeout(detailTimer.current);
    detailTimer.current = undefined;
  };
  const hideDetail = () => {
    clearDetailTimer();
    setDetailId(null);
  };
  const scheduleDetailClose = () => {
    clearDetailTimer();
    detailTimer.current = window.setTimeout(() => setDetailId(null), 100);
  };
  const showDetail = (model: ModelRow, anchor: HTMLElement) => {
    clearDetailTimer();
    if (detailId === model.id) return;
    setDetailId(null);
    detailTimer.current = window.setTimeout(
      () => {
        detailAnchor.current = anchor;
        setDetailId(model.id);
      },
      variants?.supports(model) ? 80 : 350,
    );
  };
  const openVariants = (model: ModelRow, anchor: HTMLElement | null) => {
    clearDetailTimer();
    detailAnchor.current = anchor;
    setDetailId(model.id);
  };
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = rootRef.current?.getBoundingClientRect();
      if (!rect) return;
      setPlacement({
        side: window.innerHeight - rect.bottom >= rect.top ? "bottom" : "top",
        align:
          rect.left + rect.width / 2 <= window.innerWidth / 2 ? "start" : "end",
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);
  useLayoutEffect(() => {
    if (!detail) return;
    const place = () => {
      const rect = detailAnchor.current?.getBoundingClientRect();
      const card = detailRef.current;
      if (!rect || !card) return;
      const rightSpace = window.innerWidth - rect.right - 20;
      const leftSpace = rect.left - 20;
      const left =
        rightSpace >= card.offsetWidth || rightSpace >= leftSpace
          ? rect.right + 8
          : rect.left - card.offsetWidth - 8;
      const next = {
        left: Math.max(
          12,
          Math.min(left, window.innerWidth - card.offsetWidth - 12),
        ),
        top: Math.max(
          12,
          Math.min(rect.top, window.innerHeight - card.offsetHeight - 12),
        ),
      };
      setDetailPosition((current) =>
        current.left === next.left && current.top === next.top ? current : next,
      );
    };
    place();
    const observer = new ResizeObserver(place);
    if (detailRef.current) observer.observe(detailRef.current);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [detail]);
  useEffect(() => () => window.clearTimeout(detailTimer.current), []);
  useEffect(() => {
    if (!variantRow || !focusVariant.current) return;
    focusVariant.current = false;
    const items = detailRef.current?.querySelectorAll<HTMLElement>(
      '[role="menuitemradio"]',
    );
    (
      detailRef.current?.querySelector<HTMLElement>(
        '[role="menuitemradio"][aria-checked="true"]',
      ) ?? items?.[0]
    )?.focus();
  }, [variantRow]);
  useOnOpen(open, () => {
    setQuery("");
    setProviderFilter("all");
    setDetailId(null);
    moveTo(selectedId || null);
  });
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      listRef.current
        ?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)
        ?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [open, activeIndex]);
  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const changeOpen = (next: boolean) => {
    if (controlledOpen === undefined) setInternalOpen(next);
    if (!next) {
      hideDetail();
      setQuery("");
    }
    onOpenChange?.(next);
  };
  const close = () => {
    changeOpen(false);
    rootRef.current
      ?.querySelector<HTMLElement>('[aria-haspopup="dialog"]')
      ?.focus();
  };
  const select = (model: ModelRow) => {
    if (pending) return;
    onSelect({ providerId: model.providerId, model: model.model });
    if (closeOnSelect) close();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!open || event.nativeEvent.isComposing) return;
    if (
      event.key !== "Escape" &&
      event.target !== inputRef.current &&
      !(
        event.target instanceof HTMLElement &&
        event.target.getAttribute("role") === "option"
      )
    )
      return;
    if (
      event.key === "ArrowRight" &&
      active &&
      variants?.supports(active) &&
      event.target === inputRef.current &&
      inputRef.current.selectionStart === query.length
    ) {
      event.preventDefault();
      focusVariant.current = true;
      openVariants(
        active,
        listRef.current?.querySelector<HTMLElement>(
          `[data-index="${activeIndex}"]`,
        ) ?? null,
      );
      return;
    }
    if (event.key !== "Tab") hideDetail();
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      moveActive(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "PageDown" || event.key === "PageUp") {
      event.preventDefault();
      for (let step = 0; step < 12; step++)
        moveActive(event.key === "PageDown" ? 1 : -1);
    } else if (event.key === "Enter" && active) {
      event.preventDefault();
      select(active);
    }
  };

  return (
    <fieldset
      ref={rootRef}
      aria-label={t("model")}
      onKeyDown={onKeyDown}
      className={cn(
        "m-0 inline-flex max-w-full min-w-0 border-0 p-0",
        className,
      )}
    >
      <MorphPopover
        open={open}
        onOpenChange={changeOpen}
        className="max-w-full min-w-0 grow"
      >
        <MorphPopoverTrigger>{trigger}</MorphPopoverTrigger>
        <MorphPopoverContent
          side={placement.side}
          align={placement.align}
          sideOffset={4}
          radius={12}
          className={cn(
            "flex flex-col bg-card/95 backdrop-blur-xl",
            sizes.panel,
            showProviderRail && "w-[min(452px,calc(100vw-24px))]",
          )}
        >
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div
              className={cn(
                "flex shrink-0 items-center gap-2 border-b border-border",
                sizes.search,
              )}
            >
              <Search aria-hidden className="size-3.5 text-muted-foreground" />
              <input
                ref={inputRef}
                value={query}
                onChange={(event) => {
                  hideDetail();
                  setQuery(event.target.value);
                }}
                role="combobox"
                aria-label={t("searchModels")}
                aria-expanded="true"
                aria-controls={`${uid}-models`}
                aria-activedescendant={
                  rows.length ? `${uid}-${activeIndex}` : undefined
                }
                placeholder={t("searchModels")}
                spellCheck={false}
                className="h-7 min-w-0 flex-1 bg-transparent text-[inherit] leading-7 outline-none placeholder:text-muted-foreground"
              />
              {query ? (
                <button
                  type="button"
                  aria-label={t("clearModelSearch")}
                  onClick={() => {
                    hideDetail();
                    setQuery("");
                    inputRef.current?.focus();
                  }}
                  className="rounded-lg p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <X aria-hidden className="size-4" />
                </button>
              ) : null}
              <kbd className="rounded-lg border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground">
                ESC
              </kbd>
            </div>
            <div className="flex min-h-0 flex-1">
              {showProviderRail ? (
                <nav
                  aria-label={t("filterByProvider")}
                  className={cn(
                    "flex w-12 shrink-0 flex-col items-center gap-1 overflow-y-auto border-r border-border/70 bg-muted/20 px-1.5 py-2",
                    SCROLLBAR_CLASS,
                  )}
                >
                  <button
                    type="button"
                    title={t("allProviders")}
                    aria-label={t("allProviders")}
                    aria-pressed={providerFilter === "all" && !query.trim()}
                    onClick={() => {
                      hideDetail();
                      setQuery("");
                      setProviderFilter("all");
                      inputRef.current?.focus();
                    }}
                    className={cn(
                      "relative grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                      providerFilter === "all" &&
                        !query.trim() &&
                        "text-foreground",
                    )}
                  >
                    {providerFilter === "all" && !query.trim() ? (
                      <motion.span
                        layoutId={`${uid}-provider-rail`}
                        transition={reduce ? { duration: 0 } : SPRING_LAYOUT}
                        aria-hidden="true"
                        className="absolute inset-0 rounded-lg bg-foreground/[0.09]"
                      />
                    ) : null}
                    <Layers
                      aria-hidden="true"
                      className="relative z-10 size-3.5"
                    />
                  </button>
                  {providers.map((provider) => {
                    const isActive =
                      providerFilter === provider.id && !query.trim();
                    const monogram = provider.name
                      .trim()
                      .slice(0, 2)
                      .toUpperCase();
                    return (
                      <button
                        key={provider.id}
                        type="button"
                        title={provider.name}
                        aria-label={provider.name}
                        aria-pressed={isActive}
                        onClick={() => {
                          hideDetail();
                          setQuery("");
                          setProviderFilter(provider.id);
                          inputRef.current?.focus();
                        }}
                        className={cn(
                          "relative grid size-8 shrink-0 place-items-center rounded-lg text-[11px] font-semibold text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                          isActive && "text-foreground",
                        )}
                      >
                        {isActive ? (
                          <motion.span
                            layoutId={`${uid}-provider-rail`}
                            transition={
                              reduce ? { duration: 0 } : SPRING_LAYOUT
                            }
                            aria-hidden="true"
                            className="absolute inset-0 rounded-lg bg-foreground/[0.09]"
                          />
                        ) : null}
                        <span aria-hidden="true" className="relative z-10">
                          {monogram || "P"}
                        </span>
                      </button>
                    );
                  })}
                </nav>
              ) : null}
              <div
                ref={listRef}
                id={`${uid}-models`}
                role="listbox"
                aria-label={t("selectModel")}
                aria-busy={pending}
                onScroll={hideDetail}
                className={cn(
                  "min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-2",
                  SCROLLBAR_CLASS,
                )}
              >
                {rows.length ? (
                  groups.map((group) => (
                    <fieldset
                      key={group.id}
                      aria-label={group.label}
                      className="mb-1 min-w-0 border-0 p-0 last:mb-0"
                    >
                      <div className="flex h-8 items-center px-2 text-xs text-muted-foreground">
                        {group.label}
                      </div>
                      {group.items.map((model) => {
                        const index = rows.indexOf(model);
                        const isSelected = model.id === selectedId;
                        const hasVariants = Boolean(variants?.supports(model));
                        return (
                          <button
                            key={model.id}
                            id={`${uid}-${index}`}
                            type="button"
                            role="option"
                            aria-label={model.model}
                            aria-selected={isSelected}
                            data-index={index}
                            disabled={pending}
                            tabIndex={-1}
                            aria-describedby={`${uid}-${index}-description`}
                            onPointerDown={(event) => {
                              touchPress.current =
                                event.pointerType === "touch";
                            }}
                            onPointerEnter={(event) => {
                              if (event.pointerType === "touch") return;
                              moveTo(model.id);
                              showDetail(model, event.currentTarget);
                            }}
                            onPointerLeave={scheduleDetailClose}
                            onFocus={(event) => {
                              moveTo(model.id);
                              showDetail(model, event.currentTarget);
                            }}
                            onBlur={
                              hasVariants ? undefined : scheduleDetailClose
                            }
                            onClick={(event) => {
                              if (hasVariants && touchPress.current) {
                                moveTo(model.id);
                                openVariants(model, event.currentTarget);
                              } else select(model);
                            }}
                            className={cn(
                              "relative my-0.5 flex w-full items-center rounded-[10px] text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                              sizes.row,
                              index === activeIndex && "bg-muted/60",
                              isSelected && "bg-muted/70 text-foreground",
                            )}
                          >
                            {isSelected ? (
                              <span
                                aria-hidden
                                className="absolute inset-y-[20%] left-0 w-0.5 rounded-lg bg-primary"
                              />
                            ) : null}
                            <span
                              aria-hidden
                              className={cn(
                                "flex shrink-0 items-center justify-center rounded-lg border border-border bg-background text-muted-foreground",
                                sizes.icon,
                              )}
                            >
                              <span className="text-xs font-semibold">
                                {model.model.slice(0, 1)}
                              </span>
                            </span>
                            <span className="min-w-0 flex-1 truncate">
                              {model.model}
                              {hasVariants && variantLabel ? (
                                <span className="ml-1.5 text-muted-foreground">
                                  {variantLabel}
                                </span>
                              ) : null}
                            </span>
                            <span
                              id={`${uid}-${index}-description`}
                              className="sr-only"
                            >
                              {model.description}
                            </span>
                            {model.inputPrice !== null ||
                            model.outputPrice !== null ? (
                              <span
                                aria-hidden
                                className="shrink-0 whitespace-nowrap text-[10px] text-muted-foreground tabular-nums"
                              >
                                {model.inputPrice !== null
                                  ? `${model.inputPrice}$↓`
                                  : null}
                                {model.inputPrice !== null &&
                                model.outputPrice !== null
                                  ? "/"
                                  : null}
                                {model.outputPrice !== null
                                  ? `${model.outputPrice}$↑`
                                  : null}
                              </span>
                            ) : null}
                            {pending &&
                            pendingValue &&
                            model.id === selectionId(pendingValue) ? (
                              <Loader2
                                aria-hidden
                                className="size-3.5 shrink-0 animate-spin text-muted-foreground"
                              />
                            ) : isSelected ? (
                              <Check
                                aria-hidden
                                className="size-4 text-primary"
                              />
                            ) : null}
                            {hasVariants ? (
                              <ChevronRight
                                aria-hidden
                                className="size-3.5 shrink-0 text-muted-foreground"
                              />
                            ) : null}
                          </button>
                        );
                      })}
                    </fieldset>
                  ))
                ) : (
                  <p className="px-3 py-10 text-center text-sm text-muted-foreground">
                    {!providers.length
                      ? t("noConfiguredModelProviders")
                      : !query.trim() && emptyMessage
                        ? emptyMessage
                        : t("noMatchingModels")}
                  </p>
                )}
              </div>
            </div>
          </div>
          {error ? (
            <p
              role="alert"
              className="shrink-0 px-4 py-2 text-sm text-destructive"
            >
              {error}
            </p>
          ) : null}
          {onConfigure ? (
            <footer className="shrink-0 border-t border-border/60 p-1.5">
              <Button
                type="button"
                variant={providers.length ? "ghost" : "primary"}
                size="sm"
                onClick={() => {
                  close();
                  onConfigure();
                }}
                className={cn(
                  "h-8 w-full gap-1.5 rounded-lg px-2 text-xs",
                  providers.length &&
                    "justify-start text-left text-muted-foreground",
                )}
              >
                <Settings2 className="size-3.5 shrink-0" />
                <span className="min-w-0 truncate">
                  {t("configureModelProviders")}
                </span>
              </Button>
            </footer>
          ) : null}
        </MorphPopoverContent>
        {variantRow && variants
          ? createPortal(
              <div
                ref={detailRef}
                role="menu"
                aria-label={variants.label}
                onPointerEnter={clearDetailTimer}
                onPointerLeave={scheduleDetailClose}
                onPointerDown={(event) => event.stopPropagation()}
                onFocus={clearDetailTimer}
                onBlur={(event) => {
                  if (
                    !event.currentTarget.contains(
                      event.relatedTarget as Node | null,
                    )
                  )
                    scheduleDetailClose();
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape" || event.key === "ArrowLeft") {
                    event.preventDefault();
                    event.stopPropagation();
                    hideDetail();
                    inputRef.current?.focus();
                    return;
                  }
                  if (event.key !== "ArrowDown" && event.key !== "ArrowUp")
                    return;
                  event.preventDefault();
                  event.stopPropagation();
                  const items = Array.from(
                    event.currentTarget.querySelectorAll<HTMLElement>(
                      '[role="menuitemradio"]:not(:disabled)',
                    ),
                  );
                  const index = items.indexOf(
                    document.activeElement as HTMLElement,
                  );
                  const step = event.key === "ArrowDown" ? 1 : -1;
                  items[(index + step + items.length) % items.length]?.focus();
                }}
                className="fixed z-[10000] w-48 rounded-xl border border-border bg-popover p-1.5 shadow-xl"
                style={detailPosition}
              >
                <p className="px-2.5 pb-1 pt-1.5 text-xs text-muted-foreground">
                  {variants.label}
                </p>
                {variants.options.map((option) => {
                  const checked = option.value === variants.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={checked}
                      tabIndex={-1}
                      disabled={variants.disabled || pending}
                      onClick={() => {
                        variants.onSelect(
                          {
                            providerId: variantRow.providerId,
                            model: variantRow.model,
                          },
                          option.value,
                        );
                        close();
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm outline-none transition-colors hover:bg-muted focus-visible:bg-muted disabled:pointer-events-none disabled:opacity-50"
                    >
                      <span className="min-w-0 flex-1 truncate">
                        {option.label}
                      </span>
                      {option.note ? (
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {option.note}
                        </span>
                      ) : null}
                      <Check
                        aria-hidden
                        className={cn(
                          "size-3.5 shrink-0",
                          !checked && "invisible",
                        )}
                      />
                    </button>
                  );
                })}
              </div>,
              document.body,
            )
          : detail
            ? createPortal(
                <aside
                  ref={detailRef}
                  id={`${uid}-details`}
                  aria-label={detail.model}
                  onPointerEnter={clearDetailTimer}
                  onPointerLeave={scheduleDetailClose}
                  onPointerDown={(event) => event.stopPropagation()}
                  className={cn(
                    "fixed z-[10000] max-h-[min(420px,70dvh)] overflow-y-auto overscroll-contain rounded-xl border border-border bg-popover shadow-xl",
                    sizes.detail,
                    SCROLLBAR_CLASS,
                  )}
                  style={detailPosition}
                >
                  <p className="break-words text-sm font-medium">
                    {detail.model}
                  </p>
                  <dl className="mt-3 space-y-1.5 border-t border-border pt-3 leading-5">
                    <div className="grid grid-cols-[6.75rem_minmax(0,1fr)] gap-3">
                      <dt className="text-muted-foreground">{t("provider")}</dt>
                      <dd className="break-words">{detail.provider}</dd>
                    </div>
                    <div className="grid grid-cols-[6.75rem_minmax(0,1fr)] gap-3">
                      <dt className="text-muted-foreground">{t("model")}</dt>
                      <dd className="break-words font-mono">{detail.model}</dd>
                    </div>
                    {detail.inputPrice !== null ? (
                      <div className="grid grid-cols-[6.75rem_minmax(0,1fr)] gap-3">
                        <dt className="text-muted-foreground">
                          {t("catalogInputPrice")}
                        </dt>
                        <dd>{detail.inputPrice} $/M</dd>
                      </div>
                    ) : null}
                    {detail.outputPrice !== null ? (
                      <div className="grid grid-cols-[6.75rem_minmax(0,1fr)] gap-3">
                        <dt className="text-muted-foreground">
                          {t("catalogOutputPrice")}
                        </dt>
                        <dd>{detail.outputPrice} $/M</dd>
                      </div>
                    ) : null}
                  </dl>
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {detail.tags.map((tag) => (
                      <span
                        key={tag}
                        className="rounded-lg border border-border bg-muted/40 px-1.5 py-0.5 text-[10px] text-muted-foreground"
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                </aside>,
                document.body,
              )
            : null}
      </MorphPopover>
    </fieldset>
  );
}
