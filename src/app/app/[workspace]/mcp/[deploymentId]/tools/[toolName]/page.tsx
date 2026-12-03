import { resolveWorkspaceScope } from "@/lib/workspace/scope";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { AlertTriangle, ChevronRight, Wrench } from "lucide-react";
import { getCurrentUser } from "@/lib/auth/current-user";
import { db } from "@/lib/db";
import { listMcpTools } from "@/lib/process/mcp-client";
import {
  hasMcpToolCatalog,
  readMcpToolCatalog,
} from "@/lib/process/mcp-tool-catalog";
import { effectiveStatus } from "@/lib/process/supervisor";
import { deploymentLabel } from "@/lib/workspace/deployment-label";
import { deploymentStatusLabelKey } from "@/lib/workspace/deployment-status";
import { cn } from "@/lib/utils";
import { AnimatedBadge } from "@/components/motion/animated-badge";
import { ButtonLink } from "@/components/motion/button";
import { CopyButton } from "@/components/dashboard/CopyButton";
import {
  DashboardEmptyState,
  DashboardPage,
} from "@/components/dashboard/DashboardUI";
import { McpToolCatalog } from "@/components/dashboard/McpToolCatalog";
import { ToolPlayground } from "@/components/dashboard/ToolPlayground";

export const dynamic = "force-dynamic";

export default async function DeploymentToolPage({
  params,
}: {
  params: Promise<{
    workspace: string;
    deploymentId: string;
    toolName: string;
  }>;
}) {
  const [{ workspace: slug, deploymentId, toolName }, t, sandboxTranslations] =
    await Promise.all([
      params,
      getTranslations("console.mcp"),
      getTranslations("console.sandboxes"),
    ]);
  const user = await getCurrentUser();
  const requestedPath = `/app/${slug}/mcp/${deploymentId}/tools/${toolName}`;
  if (!user) redirect(`/app/login?next=${encodeURIComponent(requestedPath)}`);
  const workspace = await resolveWorkspaceScope({ slug }, user.id);
  if (!workspace) redirect("/app");

  const deployment = await db.deployment.findFirst({
    where: {
      id: deploymentId,
      workspaceId: workspace.id,
      OR: [{ source: null }, { source: { not: "sandbox" } }],
    },
    select: {
      id: true,
      name: true,
      source: true,
      sourceRef: true,
      installCfg: true,
      status: true,
      serverId: true,
      server: { select: { name: true, slug: true, installCfg: true } },
    },
  });
  if (!deployment) notFound();

  const listHref = `/app/${encodeURIComponent(slug)}/mcp`;
  const base = `${listHref}/${encodeURIComponent(deployment.id)}`;
  const depLabel = deploymentLabel(deployment);

  const status = effectiveStatus(deployment.id, deployment.status);
  const running = status === "running";
  const savedTools = hasMcpToolCatalog(deployment.installCfg)
    ? readMcpToolCatalog(deployment.installCfg)
    : readMcpToolCatalog(deployment.server?.installCfg);
  let discoveryFailed = false;
  const liveTools = running
    ? await listMcpTools(deployment.id).catch(() => {
        discoveryFailed = true;
        return [];
      })
    : [];
  const refreshedConfig =
    running && liveTools.length === 0
      ? await db.deployment.findFirst({
          where: { id: deployment.id, workspaceId: workspace.id },
          select: { installCfg: true },
        })
      : null;
  const tools = running
    ? liveTools.length
      ? liveTools
      : hasMcpToolCatalog(refreshedConfig?.installCfg)
        ? readMcpToolCatalog(refreshedConfig?.installCfg)
        : savedTools
    : savedTools;
  const tool = tools.find((candidate) => candidate.name === toolName);
  if (!tool && discoveryFailed) {
    return (
      <DashboardPage className="max-w-6xl space-y-4">
        <Link
          href={`${base}?tab=tools`}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          {t("tools")}
        </Link>
        <p role="alert" className="text-sm text-destructive">
          {t("toolDiscoveryFailed")}
        </p>
      </DashboardPage>
    );
  }
  if (!tool) notFound();

  const labels = {
    title: t("toolCatalog"),
    description: t("toolCatalogDescription"),
    count: t("toolsCount", { count: 1 }),
    instructions: t("instructions"),
    inputSchema: t("inputSchema"),
    outputSchema: t("outputSchema"),
    schemaJson: t("schemaJson"),
    parameter: t("parameter"),
    type: t("type"),
    descriptionColumn: t("descriptionColumn"),
    required: t("required"),
    defaultValue: t("defaultValue"),
    noDescription: t("noDescription"),
    noArguments: t("noArguments"),
  };

  const mainContent = (
    <div className="min-w-0 space-y-5">
      <header className="flex min-w-0 items-start gap-3.5">
        <span className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl border border-border bg-card text-muted-foreground">
          <Wrench className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h1 className="break-all text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
              {tool.title ?? tool.annotations?.title ?? tool.name}
            </h1>
            {tool.annotations?.readOnlyHint ? (
              <AnimatedBadge status="neutral" size="sm" showIcon={false}>
                {t("readOnlyTool")}
              </AnimatedBadge>
            ) : null}
            {tool.annotations?.destructiveHint ? (
              <AnimatedBadge status="danger" size="sm" showIcon={false}>
                <AlertTriangle className="size-3" />
                {t("destructiveTool")}
              </AnimatedBadge>
            ) : null}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <code className="break-all font-mono text-xs text-muted-foreground">
              {tool.name}
            </code>
            <CopyButton text={tool.name} />
          </div>
          {tool.description ? (
            <p className="mt-2.5 max-w-3xl whitespace-pre-wrap [overflow-wrap:anywhere] text-sm leading-6 text-muted-foreground">
              {tool.description}
            </p>
          ) : null}
        </div>
      </header>

      <McpToolCatalog tools={[tool]} labels={labels} standalone />

      {discoveryFailed ? (
        <p role="alert" className="text-sm text-destructive">
          {t("toolDiscoveryFailed")}
        </p>
      ) : null}

      {running ? (
        <section className="rounded-xl border border-border bg-card p-4 sm:p-5">
          <h2 className="mb-4 text-sm font-semibold text-foreground">
            {t("manualToolTesting")}
          </h2>
          <ToolPlayground
            key={tool.name}
            workspace={slug}
            deploymentId={deployment.id}
            tools={[tool]}
            selectedToolName={tool.name}
            defaultRuntime
            hideToolList
            hideHeader
            hideSchemas
          />
        </section>
      ) : (
        <DashboardEmptyState
          icon={Wrench}
          title={t("toolTestingUnavailable")}
          description={t("deploymentNotRunningTesting", {
            status: sandboxTranslations(deploymentStatusLabelKey(status)),
          })}
          actions={
            <ButtonLink
              href={`${base}?tab=runtime`}
              variant="secondary"
              size="sm"
            >
              {t("viewRuntimeLogs")}
            </ButtonLink>
          }
          className="min-h-40 rounded-xl border border-dashed border-border"
        />
      )}
    </div>
  );

  return (
    <DashboardPage className="max-w-6xl space-y-5">
      <nav
        aria-label={t("tools")}
        className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs font-medium text-muted-foreground"
      >
        <Link
          href={listHref}
          className="transition-colors hover:text-foreground"
        >
          {t("title")}
        </Link>
        <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />
        <Link
          href={base}
          className="max-w-48 truncate transition-colors hover:text-foreground"
        >
          {depLabel.name}
        </Link>
        <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />
        <Link
          href={`${base}?tab=tools`}
          className="transition-colors hover:text-foreground"
        >
          {t("tools")}
        </Link>
      </nav>

      {tools.length > 1 ? (
        <div className="grid min-w-0 items-start gap-5 lg:grid-cols-[16rem_minmax(0,1fr)]">
          <aside className="rounded-xl border border-border bg-card p-2.5 lg:sticky lg:top-6">
            <p className="px-2 pb-2 text-xs font-semibold text-muted-foreground">
              {t("tools")} ({tools.length})
            </p>
            <nav
              aria-label={t("tools")}
              className="max-h-[min(32rem,calc(100dvh-14rem))] space-y-0.5 overflow-y-auto overscroll-contain scrollbar-hide"
            >
              {tools.map((candidate) => {
                const active = candidate.name === tool.name;
                return (
                  <Link
                    key={candidate.name}
                    href={`${base}/tools/${encodeURIComponent(candidate.name)}`}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "flex min-w-0 items-center gap-2 rounded-lg px-2.5 py-2 text-xs transition-colors",
                      active
                        ? "bg-muted font-medium text-foreground"
                        : "text-muted-foreground hover:bg-muted/45 hover:text-foreground",
                    )}
                  >
                    <code className="min-w-0 flex-1 truncate font-mono">
                      {candidate.name}
                    </code>
                  </Link>
                );
              })}
            </nav>
          </aside>
          {mainContent}
        </div>
      ) : (
        mainContent
      )}
    </DashboardPage>
  );
}
