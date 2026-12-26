import { useTranslations } from "next-intl";
import type { PluginCompatibility } from "@/lib/plugins/compatibility";

export function PluginCompatibilityStatus({
  value,
}: {
  value: PluginCompatibility;
}) {
  const t = useTranslations("console.plugins.compatibility");
  return (
    <div className="space-y-1 break-words text-xs leading-5 text-muted-foreground">
      <span
        className={
          value.status === "unsupported" ? "text-destructive" : "font-medium"
        }
      >
        {value.engine ? t(value.engine) : t("title")} · {t(value.status)}
      </span>
      {value.missing.length ? (
        <p className="break-all">
          {value.missing
            .map(({ kind, detail }) => t(`missing.${kind}`, { detail }))
            .join(" · ")}
        </p>
      ) : null}
    </div>
  );
}
