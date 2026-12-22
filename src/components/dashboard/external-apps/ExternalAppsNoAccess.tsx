import { useTranslations } from "next-intl";
import { Blocks } from "lucide-react";
import {
  DashboardEmptyState,
  DashboardPage,
} from "@/components/dashboard/DashboardUI";

export function ExternalAppsNoAccess() {
  const t = useTranslations("console.externalApps");
  return (
    <DashboardPage>
      <DashboardEmptyState icon={Blocks} title={t("noAccess")} />
    </DashboardPage>
  );
}
