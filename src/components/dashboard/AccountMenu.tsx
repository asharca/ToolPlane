"use client";

import { useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { useTheme } from "next-themes";
import { Languages, LogOut, Moon, Settings, Shield, Sun } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/motion/dropdown-menu";
import { Tooltip } from "@/components/motion/tooltip";
import { workspaceInitials } from "@/lib/workspace/navigation";
import { logoutAction } from "@/lib/auth/actions";
import { setLocale } from "@/lib/i18n/actions";
import type { Locale } from "@/i18n/routing";

const subscribe = () => () => {};

export function AccountMenu({
  userLabel,
  workspaceSlug,
  returnTo,
  compact = false,
  tooltipSide = "right",
  isAdmin = false,
}: {
  userLabel: string;
  workspaceSlug?: string;
  returnTo?: string;
  compact?: boolean;
  tooltipSide?: "top" | "right" | false;
  isAdmin?: boolean;
}) {
  const router = useRouter();
  const { resolvedTheme, setTheme } = useTheme();
  const t = useTranslations("console.workspaces");
  const sidebar = useTranslations("console.sidebar");
  const switcher = useTranslations("console.workspaceSwitcher");
  const common = useTranslations("common");
  const locale = useLocale() as Locale;
  const accountHref = workspaceSlug
    ? `/app/${encodeURIComponent(workspaceSlug)}/settings/account?returnTo=${encodeURIComponent(returnTo ?? `/app/${encodeURIComponent(workspaceSlug)}/chat`)}`
    : "/app?view=account";
  const mounted = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
  const isDark = mounted && resolvedTheme === "dark";

  return (
    <DropdownMenu>
      <Tooltip
        content={`${t("account")}: ${userLabel}`}
        disabled={!compact || !tooltipSide}
        side={tooltipSide || "right"}
        align={tooltipSide === "top" ? "start" : "center"}
        className="max-w-56 truncate"
      >
        {/* DropdownMenuTrigger takes no ref, so the tooltip needs its own element. */}
        <div>
          <DropdownMenuTrigger>
            <button
              type="button"
              aria-label={sidebar("accountMenu")}
              className={`flex h-9 w-full items-center gap-2 overflow-hidden rounded-lg text-left outline-none transition-colors hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring ${compact ? "justify-center" : "px-2"}`}
            >
              <span
                className={`grid shrink-0 place-items-center rounded-full bg-primary/15 font-semibold text-primary ${compact ? "size-7 text-[11px]" : "size-5 text-[10px]"}`}
              >
                {workspaceInitials(userLabel)}
              </span>
              {!compact && (
                <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                  {userLabel}
                </span>
              )}
            </button>
          </DropdownMenuTrigger>
        </div>
      </Tooltip>
      <DropdownMenuContent
        side="top"
        align="start"
        sideOffset={8}
        className="w-60 max-w-[calc(100vw-2rem)]"
      >
        <DropdownMenuLabel className="truncate font-medium text-foreground">
          {userLabel}
        </DropdownMenuLabel>
        <DropdownMenuItem onSelect={() => router.push(accountHref)}>
          <Settings className="size-3.5 text-muted-foreground" />
          {t("account")}
        </DropdownMenuItem>
        {isAdmin ? (
          <DropdownMenuItem onSelect={() => router.push("/admin")}>
            <Shield className="size-3.5 text-muted-foreground" />
            {sidebar("adminConsole")}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          closeOnSelect={false}
          onSelect={() => setTheme(isDark ? "light" : "dark")}
        >
          {isDark ? (
            <Moon className="size-3.5 text-muted-foreground" />
          ) : (
            <Sun className="size-3.5 text-muted-foreground" />
          )}
          <span className="flex-1">{t("appearance")}</span>
          {mounted ? (
            <span className="text-xs text-muted-foreground">
              {isDark ? common("themeDark") : common("themeLight")}
            </span>
          ) : null}
        </DropdownMenuItem>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <Languages className="size-3.5 text-muted-foreground" />
            <span className="flex-1">{common("language")}</span>
            <span className="text-xs text-muted-foreground">
              {common(locale)}
            </span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup
              value={locale}
              onValueChange={(next) => {
                if (next !== locale) void setLocale(next as Locale);
              }}
            >
              {(["en", "zh"] as const).map((nextLocale) => (
                <DropdownMenuRadioItem
                  key={nextLocale}
                  value={nextLocale}
                  closeOnSelect
                >
                  {common(nextLocale)}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onSelect={() => {
            void logoutAction();
          }}
        >
          <LogOut className="size-3.5 text-muted-foreground" />
          {switcher("signOut")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
