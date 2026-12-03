import { useTranslations } from "next-intl";

export default function RootLoading() {
  const t = useTranslations("common");
  return (
    <div className="flex min-h-dvh items-center justify-center bg-background p-6 text-muted-foreground">
      <span
        role="status"
        aria-label={t("loading")}
        className="size-6 animate-spin rounded-full border-2 border-current border-t-transparent"
      />
    </div>
  );
}
