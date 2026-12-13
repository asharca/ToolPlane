import { useTranslations } from "next-intl";
import { AdminBadge, type AdminBadgeTone } from "./AdminUI";

const outcomeTones: Record<string, AdminBadgeTone> = {
  success: "success",
  error: "danger",
  timeout: "warning",
  denied: "warning",
  cancelled: "neutral",
};

export function LogOutcomeBadge({ outcome }: { outcome: string }) {
  const t = useTranslations("admin");
  return (
    <AdminBadge tone={outcomeTones[outcome] ?? "neutral"} dot>
      {t.has(`logOutcomes.${outcome}`) ? t(`logOutcomes.${outcome}`) : outcome}
    </AdminBadge>
  );
}

export function LogTimestamp({
  date,
  compact = false,
}: {
  date: Date;
  compact?: boolean;
}) {
  const iso = date.toISOString();
  return (
    <time
      dateTime={iso}
      title={iso}
      className="inline-block whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground"
    >
      {compact ? (
        <span className="text-foreground">{`${iso.slice(11, 19)} UTC`}</span>
      ) : (
        <>
          <span className="text-muted-foreground">{iso.slice(5, 10)} </span>
          <span className="text-foreground">{iso.slice(11, 19)}</span>
        </>
      )}
    </time>
  );
}
