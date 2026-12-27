"use client";

import { useEffect, useState, type MouseEvent } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Search } from "lucide-react";
import { ToolPlaneMark } from "@/components/layout/Logo";
import { useAnimatedSidebar } from "@/components/motion/animated-sidebar";
import { WorkspaceSidebar } from "@/components/workspace/workspace-sidebar";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";
import type { QuotaView } from "@/lib/workspace/quota-contract";
import { AccountMenu } from "./AccountMenu";
import { NotificationBell } from "@/components/notifications/NotificationBell";
import { DashboardCommandPalette } from "./DashboardCommandPalette";
import { SystemUpdateButton } from "./SystemUpdateButton";
import { FeedbackCaptureTrigger } from "./FeedbackCaptureTrigger";
import { pluginUpdateCountAction } from "@/lib/plugins/actions";
import {
  FEEDBACK_NAV_ITEM,
  WORKSPACE_NAV_GROUPS,
  type WorkspaceNavItem,
} from "./workspace-nav";

type Workspace = { id: string; slug: string; name: string };

export function DashboardSidebar({
  slug,
  workspaceName,
  userLabel,
  workspaces,
  quota,
  isAdmin = false,
}: {
  slug: string;
  workspaceName: string;
  userLabel: string;
  workspaces: Workspace[];
  quota: QuotaView;
  isAdmin?: boolean;
}) {
  const pathname = usePathname() ?? "";
  const base = `/app/${slug}`;
  const t = useTranslations("console.sidebar");
  const pluginsT = useTranslations("console.plugins");
  const router = useRouter();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const { open, isMobile, setOpenMobile, toggleSidebar } = useAnimatedSidebar();
  const activePath = pathname.startsWith(`${base}/`)
    ? pathname.slice(`${base}/`.length)
    : "";
  const activeSegment = activePath.split("/")[0];
  const activeId = activePath.startsWith("settings/account")
    ? ""
    : activePath.startsWith("settings/tokens")
      ? "settings/tokens"
      : activeSegment === "agents"
        ? "work"
        : activeSegment;
  const compact = !open && !isMobile;
  const footerIcons = {
    compact: true,
    tooltipSide: isMobile ? false : compact ? "right" : "top",
  } as const;
  const [updateCount, setUpdateCount] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: navigation refreshes the update count.
  useEffect(() => {
    let active = true;
    const refresh = () => {
      void pluginUpdateCountAction(slug)
        .then((count) => {
          if (active) setUpdateCount(count);
        })
        .catch(() => {
          if (active) setUpdateCount(0);
        });
    };
    refresh();
    window.addEventListener("plugins-changed", refresh);
    return () => {
      active = false;
      window.removeEventListener("plugins-changed", refresh);
    };
  }, [slug, pathname]);
  // Sidebar items are plain anchors; keep workspace navigation client-side.
  function navigate(event: MouseEvent<HTMLDivElement>) {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    const link =
      event.target instanceof Element ? event.target.closest("a") : null;
    if (!link || link.target === "_blank") return;
    const target = new URL(link.href, window.location.href);
    if (
      target.origin !== window.location.origin ||
      !target.pathname.startsWith(`${base}/`)
    )
      return;
    event.preventDefault();
    if (isMobile) setOpenMobile(false);
    router.push(`${target.pathname}${target.search}`);
  }
  const mapNavItem = ({
    segment,
    labelKey,
    icon: Icon,
    badgeKey,
  }: WorkspaceNavItem) => ({
    id: segment,
    label: t(labelKey),
    icon: <Icon />,
    href: `${base}/${segment}`,
    badge: badgeKey ? (
      <span className="text-[10px]">{t(badgeKey)}</span>
    ) : segment === "plugins" && updateCount > 0 ? (
      <span
        title={pluginsT("updatesBadge", { count: updateCount })}
        className="inline-flex rounded-full bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary tabular-nums"
      >
        {updateCount}
      </span>
    ) : undefined,
  });
  const FeedbackIcon = FEEDBACK_NAV_ITEM.icon;
  return (
    <div className="contents" onClickCapture={navigate}>
      <WorkspaceSidebar
        title="ToolPlane"
        logo={<ToolPlaneMark size={32} />}
        className="[&_[data-slot=sidebar-header]>div]:max-h-12 [&_[data-slot=sidebar-header]_.font-semibold]:text-base [&_[data-slot=sidebar-header]_.font-semibold]:tracking-tight [&_[data-slot=sidebar-header]_button]:text-muted-foreground [&_[data-slot=sidebar-content]]:py-1.5 [&_[data-slot=sidebar-footer]]:py-2"
        activeId={activeId}
        labels={{
          navigation: t("navigation"),
          closeNavigation: t("closeMenu"),
          expandSidebar: t("expandSidebar"),
          collapseSidebar: t("collapseSidebar"),
        }}
        onSelect={(id) => {
          if (id === "search") setPaletteOpen(true);
        }}
        groups={[
          {
            id: WORKSPACE_NAV_GROUPS[0].id,
            title: t(WORKSPACE_NAV_GROUPS[0].labelKey),
            items: [
              {
                id: "search",
                label: t("search"),
                icon: <Search />,
                badge: (
                  <kbd className="rounded border border-border bg-background/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                    ⌘K
                  </kbd>
                ),
              },
              ...WORKSPACE_NAV_GROUPS[0].items.map(mapNavItem),
            ],
          },
          ...WORKSPACE_NAV_GROUPS.slice(1).map((group) => ({
            id: group.id,
            title: t(group.labelKey),
            items: group.items.map(mapNavItem),
          })),
        ]}
        footer={
          <div className="flex flex-col gap-1.5">
            <WorkspaceSwitcher
              slug={slug}
              workspaceName={workspaceName}
              userLabel={userLabel}
              workspaces={workspaces}
              quota={quota}
              compact={compact}
            />
            <div
              className={
                compact
                  ? "flex flex-col items-center gap-1"
                  : "flex items-center justify-between"
              }
            >
              <div className="w-9">
                <AccountMenu
                  userLabel={userLabel}
                  workspaceSlug={slug}
                  returnTo={pathname}
                  isAdmin={isAdmin}
                  {...footerIcons}
                />
              </div>
              <div
                className={`flex items-center gap-1 [&_svg]:text-muted-foreground [&_:is(a,button):hover_svg]:text-foreground ${compact ? "flex-col" : ""}`}
              >
                <div className="w-9">
                  <FeedbackCaptureTrigger
                    slug={slug}
                    active={activeId === FEEDBACK_NAV_ITEM.segment}
                    {...footerIcons}
                    label={t("feedback")}
                    icon={<FeedbackIcon className="size-[18px] shrink-0" />}
                    onBeforeCapture={() => {
                      if (isMobile) setOpenMobile(false);
                    }}
                  />
                </div>
                {isAdmin && (
                  <div className="w-9">
                    <SystemUpdateButton canInstall {...footerIcons} />
                  </div>
                )}
                <NotificationBell workspaceSlug={slug} {...footerIcons} />
              </div>
            </div>
          </div>
        }
      />
      <DashboardCommandPalette
        open={paletteOpen}
        pluginUpdateCount={updateCount}
        workspaces={workspaces}
        currentSlug={slug}
        onToggleSidebar={toggleSidebar}
        onOpenChange={setPaletteOpen}
      />
    </div>
  );
}
