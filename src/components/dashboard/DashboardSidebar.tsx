"use client";

import { useEffect, useState, type MouseEvent } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { ChevronRight, Search } from "lucide-react";
import { useAnimatedSidebar } from "@/components/motion/animated-sidebar";
import { WorkspaceSidebar } from "@/components/workspace/workspace-sidebar";
import { usePersistentBoolean } from "@/lib/use-persistent-boolean";
import { cn } from "@/lib/utils";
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
  WORKSPACE_CORE_NAV_ITEMS,
  WORKSPACE_MORE_NAV_ITEMS,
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
  const [morePref, setMorePref] = usePersistentBoolean(
    `toolplane:sidebar-more:${slug}`,
    false,
  );
  const activeInMore = WORKSPACE_MORE_NAV_ITEMS.some(
    (item) => item.segment === activeId,
  );
  const moreOpen = morePref || activeInMore;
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
        activeId={activeId}
        labels={{
          navigation: t("navigation"),
          closeNavigation: t("closeMenu"),
          expandSidebar: t("expandSidebar"),
          collapseSidebar: t("collapseSidebar"),
        }}
        onSelect={(id) => {
          if (id === "search") setPaletteOpen(true);
          if (id === "more-toggle") {
            setMorePref((current) => !current);
            if (isMobile) {
              requestAnimationFrame(() => setOpenMobile(true));
            }
          }
        }}
        groups={[
          {
            id: "workspace",
            title: t("run"),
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
              ...WORKSPACE_CORE_NAV_ITEMS.map(mapNavItem),
            ],
          },
          {
            id: "manage",
            title: t("manage"),
            items: [
              {
                id: "more-toggle",
                label: t("manage"),
                icon: (
                  <ChevronRight
                    className={cn(
                      "transition-transform",
                      moreOpen && "rotate-90",
                    )}
                  />
                ),
                badge: (
                  <span className="text-[10px]">
                    {moreOpen ? t("less") : t("more")}
                  </span>
                ),
              },
              ...(moreOpen ? WORKSPACE_MORE_NAV_ITEMS.map(mapNavItem) : []),
            ],
          },
        ]}
        footer={
          <div className="flex flex-col gap-0.5">
            <FeedbackCaptureTrigger
              slug={slug}
              active={activeId === FEEDBACK_NAV_ITEM.segment}
              compact={compact}
              label={t("feedback")}
              icon={<FeedbackIcon className="size-[18px] shrink-0" />}
              onBeforeCapture={() => {
                if (isMobile) setOpenMobile(false);
              }}
            />
            {isAdmin ? (
              <SystemUpdateButton canInstall compact={compact} />
            ) : null}
            <NotificationBell workspaceSlug={slug} compact={compact} />
            <WorkspaceSwitcher
              slug={slug}
              workspaceName={workspaceName}
              userLabel={userLabel}
              workspaces={workspaces}
              quota={quota}
              compact={compact}
            />
            <AccountMenu
              userLabel={userLabel}
              workspaceSlug={slug}
              returnTo={pathname}
              isAdmin={isAdmin}
              compact={compact}
            />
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
