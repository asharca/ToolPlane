"use client";

import { RotateCcw } from "lucide-react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/motion/button";
import {
  ModelPicker,
  ModelPickerTrigger,
  type ModelProviderOption,
  type ModelSelection,
  type ModelVariantMenu,
} from "@/components/dashboard/models/ModelPicker";
import {
  DEFAULT_REASONING_LEVEL,
  REASONING_EFFORT_LABELS,
  REASONING_LEVELS,
  selectionSupportsReasoning,
  type ReasoningEffort,
  type ReasoningLevel,
} from "@/lib/agents/constants";

export type { ModelSelection, ModelProviderOption };

export type ComposerReasoning = {
  value: ReasoningEffort;
  /** The Agent/Assistant level that "default" resolves to. */
  inherited: ReasoningLevel | null;
  disabled?: boolean;
  onChange: (value: ReasoningEffort) => void;
};

/** Composer-local choice only: never writes an Agent or Assistant configuration. */
export function ComposerModelSelect({
  providers,
  defaultSelection,
  value,
  onChange,
  reasoning,
}: {
  providers: ModelProviderOption[];
  defaultSelection: ModelSelection | null;
  value: ModelSelection | null;
  onChange: (value: ModelSelection | null) => void;
  reasoning?: ComposerReasoning;
}) {
  const t = useTranslations("console.composerModel");
  const agentsT = useTranslations("console.agents");
  const selection = value ?? defaultSelection;
  const overridden = Boolean(
    value &&
      (value.providerId !== defaultSelection?.providerId ||
        value.model !== defaultSelection?.model),
  );
  const provider = providers.find((item) => item.id === selection?.providerId);
  const label = selection
    ? `${provider?.name ?? ""}${provider ? " · " : ""}${selection.model}`
    : t("choose");
  // Following the default resolves to a concrete level; there is no abstract "default".
  const fallback = reasoning?.inherited ?? DEFAULT_REASONING_LEVEL;
  const level =
    reasoning && reasoning.value !== "default" ? reasoning.value : fallback;
  const levelLabel = agentsT(REASONING_EFFORT_LABELS[level]);
  const showsLevel = Boolean(
    reasoning && selectionSupportsReasoning(providers, selection),
  );
  const variants: ModelVariantMenu | undefined = reasoning
    ? {
        label: agentsT("reasoningEffort"),
        value: level,
        options: REASONING_LEVELS.map((option) => ({
          value: option,
          label: agentsT(REASONING_EFFORT_LABELS[option]),
          note:
            option === fallback
              ? agentsT(REASONING_EFFORT_LABELS.default)
              : undefined,
        })),
        supports: (option) => selectionSupportsReasoning(providers, option),
        disabled: reasoning.disabled,
        onSelect: (next, option) => {
          if (
            next.providerId !== selection?.providerId ||
            next.model !== selection?.model
          )
            onChange(next);
          reasoning.onChange(
            option === fallback ? "default" : (option as ReasoningLevel),
          );
        },
      }
    : undefined;
  const accessibleLabel = selection
    ? `${t("choose")}: ${label}${showsLevel ? `, ${agentsT("reasoningEffort")}: ${levelLabel}` : ""}`
    : t("choose");
  return (
    <div className="flex min-w-0 shrink items-center gap-1">
      <ModelPicker
        providers={providers}
        value={selection}
        onSelect={onChange}
        variants={variants}
        size="sm"
        trigger={
          <ModelPickerTrigger
            layout="compact"
            label={label}
            aria-label={accessibleLabel}
            title={accessibleLabel}
            className="max-w-[min(18rem,48vw)] bg-transparent px-2.5 text-[13px] text-foreground/85 hover:bg-muted/60 aria-expanded:bg-muted/60"
            icon={
              overridden ? (
                <span className="size-1.5 rounded-full bg-primary" />
              ) : undefined
            }
            note={
              showsLevel
                ? levelLabel
                : !overridden && defaultSelection
                  ? t("default")
                  : undefined
            }
          />
        }
      />
      {overridden && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-8 shrink-0 rounded-full"
          title={t("reset")}
          aria-label={t("reset")}
          onClick={() => onChange(null)}
        >
          <RotateCcw className="size-3.5" />
        </Button>
      )}
    </div>
  );
}
