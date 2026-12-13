export function formatAdminUsd(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd === 0) return "$0.00";
  if (Math.abs(costUsd) >= 100) return `$${costUsd.toFixed(0)}`;
  if (Math.abs(costUsd) >= 0.01) return `$${costUsd.toFixed(2)}`;
  if (Math.abs(costUsd) >= 0.0001) {
    return `$${costUsd.toFixed(4).replace(/0+$/, "")}`;
  }
  return `$${costUsd.toFixed(6)}`;
}

export function formatCompactNumber(value: number, locale: string): string {
  if (!Number.isFinite(value)) return "0";
  if (Math.abs(value) < 1000) return Math.round(value).toLocaleString(locale);
  return new Intl.NumberFormat(locale, {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(value);
}

export function formatDeltaPercent(
  current: number,
  previous: number,
): { label: string; direction: "up" | "down" | "flat" } | null {
  if (previous <= 0) {
    if (current <= 0) return null;
    return { label: "+100%", direction: "up" };
  }
  const diff = ((current - previous) / previous) * 100;
  if (Math.abs(diff) < 0.5) return { label: "0%", direction: "flat" };
  const rounded = Math.round(diff);
  return {
    label: `${rounded > 0 ? "+" : ""}${rounded}%`,
    direction: rounded > 0 ? "up" : "down",
  };
}
