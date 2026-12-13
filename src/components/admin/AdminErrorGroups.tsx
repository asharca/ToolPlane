"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { ArrowUpRight, ChevronDown, CircleAlert } from "lucide-react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/motion/collapsible";
import { AdminBadge } from "./AdminUI";
import { LogTimestamp } from "./LogUI";

export type AdminErrorGroupItem = {
  key: string;
  title: string;
  eventName: string;
  lastIso: string;
  firstIso: string;
  workspaces: number;
  count: number;
  href: string;
};

/** Collapsed-by-default error summary bar that expands smoothly on demand. */
export function AdminErrorGroups({
  groups,
}: {
  groups: AdminErrorGroupItem[];
}) {
  const t = useTranslations("admin");
  if (!groups.length) return null;
  const top = groups[0];

  return (
    <Collapsible
      defaultOpen={false}
      className="rounded-xl border border-destructive/30 bg-destructive/5"
    >
      <CollapsibleTrigger className="group min-h-10 rounded-xl px-3.5 py-2 hover:bg-destructive/10">
        <CircleAlert
          className="size-4 shrink-0 text-destructive"
          aria-hidden="true"
        />
        <span className="text-xs font-medium text-foreground">
          {t("logsErrors")}
        </span>
        <AdminBadge tone="danger">{groups.length}</AdminBadge>
        <span className="hidden min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground sm:block">
          {top.title} · {t("logsOccurrences", { count: top.count })}
        </span>
        <ChevronDown
          className="ml-auto size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
          aria-hidden="true"
        />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="divide-y divide-border/70 border-t border-destructive/20 px-3.5 pb-1">
          {groups.map((group) => (
            <Link
              key={group.key}
              href={group.href}
              className="flex flex-wrap items-center gap-3 py-2.5 text-xs transition-colors hover:text-destructive"
            >
              <span className="min-w-0 flex-1 basis-48">
                <span className="block truncate font-mono font-medium">
                  {group.title}
                </span>
                <span className="block truncate text-muted-foreground">
                  {group.eventName}
                </span>
              </span>
              <span className="text-muted-foreground">
                {t("logsHealthLast")}{" "}
                <LogTimestamp date={new Date(group.lastIso)} compact />
              </span>
              <span
                className="text-muted-foreground"
                title={`${group.firstIso} / ${group.lastIso}`}
              >
                {t("logsAffectedWorkspaces", { count: group.workspaces })}
              </span>
              <AdminBadge tone="danger">
                {t("logsOccurrences", { count: group.count })}
              </AdminBadge>
              <ArrowUpRight className="size-3.5 shrink-0" aria-hidden="true" />
            </Link>
          ))}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
