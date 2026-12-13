import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { requireAdmin } from "@/lib/auth/admin";
import { AdminChrome } from "@/components/admin/AdminChrome";
import { getAdminNavBadges } from "@/lib/admin/overview";
import { UserTimeZoneProvider } from "@/components/timezone/UserTimeZoneProvider";
import { NextIntlClientProvider } from "next-intl";
import { getMessages } from "next-intl/server";
export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("admin");
  return {
    title: `${t("adminConsoleTitle")} | ToolPlane`,
    robots: { index: false, follow: false },
  };
}

export default async function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const admin = await requireAdmin();
  const [messages, badges] = await Promise.all([
    getMessages(),
    getAdminNavBadges(admin.id),
  ]);
  return (
    <NextIntlClientProvider
      messages={{
        common: messages.common,
        filePreview: messages.filePreview,
        admin: messages.admin,
        adminOps: messages.adminOps,
        adminFeedback: messages.adminFeedback,
        adminWorkspaceAccess: messages.adminWorkspaceAccess,
        console: messages.console,
      }}
    >
      <UserTimeZoneProvider
        detectedTimeZone={admin.detectedTimeZone}
        timeZoneOverride={admin.timeZoneOverride}
      >
        <AdminChrome userLabel={admin.name ?? admin.email} badges={badges}>
          {children}
        </AdminChrome>
      </UserTimeZoneProvider>
    </NextIntlClientProvider>
  );
}
