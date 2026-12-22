import { redirect } from "next/navigation";
import { DashboardPage } from "@/components/dashboard/DashboardUI";
import { ExternalAppsNoAccess } from "@/components/dashboard/external-apps/ExternalAppsNoAccess";
import { ExternalAppsList } from "@/components/dashboard/external-apps/ExternalAppsList";
import { getCurrentUser } from "@/lib/auth/current-user";
import {
  listExternalApps,
  listExternalAppTargets,
} from "@/lib/external-apps/service";
import { resolveWorkspaceScope } from "@/lib/workspace/scope";

export const dynamic = "force-dynamic";

export default async function ExternalAppsPage({
  params,
}: {
  params: Promise<{ workspace: string }>;
}) {
  const { workspace: slug } = await params;
  const user = await getCurrentUser();
  if (!user) redirect("/app/login");
  const scope = await resolveWorkspaceScope({ slug }, user.id, "agents");
  if (!scope) return <ExternalAppsNoAccess />;
  const [apps, targets] = await Promise.all([
    listExternalApps(scope),
    listExternalAppTargets(scope),
  ]);
  return (
    <DashboardPage>
      <ExternalAppsList slug={slug} apps={apps} targets={targets} />
    </DashboardPage>
  );
}
