import { getLocale } from "next-intl/server";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { DashboardPage } from "@/components/dashboard/DashboardUI";
import { ExternalAppDetailView } from "@/components/dashboard/external-apps/ExternalAppDetail";
import { ExternalAppsNoAccess } from "@/components/dashboard/external-apps/ExternalAppsNoAccess";
import { getCurrentUser } from "@/lib/auth/current-user";
import { EXTERNAL_API_PATH } from "@/lib/external-apps/protocol";
import { getExternalApp } from "@/lib/external-apps/service";
import { originFromHeaders } from "@/lib/http/origin";
import { formatInTimeZone, resolveUserTimeZone } from "@/lib/timezone";
import { resolveWorkspaceScope } from "@/lib/workspace/scope";

export const dynamic = "force-dynamic";

export default async function ExternalAppPage({
  params,
}: {
  params: Promise<{ workspace: string; appId: string }>;
}) {
  const { workspace: slug, appId } = await params;
  const user = await getCurrentUser();
  if (!user) redirect("/app/login");
  const scope = await resolveWorkspaceScope({ slug }, user.id, "agents");
  if (!scope) return <ExternalAppsNoAccess />;
  const app = await getExternalApp(scope, appId);
  if (!app) notFound();
  const [locale, requestHeaders] = await Promise.all([getLocale(), headers()]);
  const timeZone = resolveUserTimeZone(user);
  const appOrigin = originFromHeaders(requestHeaders);
  return (
    <DashboardPage>
      <ExternalAppDetailView
        slug={slug}
        endpoint={`${appOrigin}${EXTERNAL_API_PATH}`}
        appOrigin={appOrigin}
        app={{
          ...app,
          keys: app.keys.map(
            ({ createdAt: _createdAt, lastUsedAt, ...key }) => ({
              ...key,
              lastUsed: lastUsedAt
                ? formatInTimeZone(
                    lastUsedAt,
                    timeZone,
                    { month: "short", day: "numeric", year: "numeric" },
                    locale,
                  )
                : null,
            }),
          ),
        }}
      />
    </DashboardPage>
  );
}
