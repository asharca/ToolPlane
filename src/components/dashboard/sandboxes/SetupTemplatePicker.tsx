"use client";

import { useTranslations } from "next-intl";
import { Checkbox } from "@/components/motion/checkbox";
import {
  SETUP_TEMPLATE_IDS,
  type SetupTemplateId,
} from "@/lib/sandboxes/vm/computer-contract";

/** Built-in setup scripts to seed on a new computer, kept in catalog order. */
export function SetupTemplatePicker({
  value,
  onChange,
  disabled,
}: {
  value: SetupTemplateId[];
  onChange: (next: SetupTemplateId[]) => void;
  disabled?: boolean;
}) {
  const t = useTranslations("console.sandboxes");
  return (
    <fieldset disabled={disabled} className="space-y-2">
      <legend className="text-xs font-medium text-muted-foreground">
        {t("setupTemplatesLegend")}
      </legend>
      <div className="flex flex-wrap gap-x-5 gap-y-2">
        {SETUP_TEMPLATE_IDS.map((id) => (
          <Checkbox
            key={id}
            checked={value.includes(id)}
            disabled={disabled}
            label={t(`setupTemplate.${id}`)}
            onCheckedChange={(checked) =>
              onChange(
                SETUP_TEMPLATE_IDS.filter((item) =>
                  item === id ? checked : value.includes(item),
                ),
              )
            }
          />
        ))}
      </div>
    </fieldset>
  );
}
