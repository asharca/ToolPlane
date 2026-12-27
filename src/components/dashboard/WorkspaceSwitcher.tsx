"use client";

import { useTranslations } from "next-intl";
import { usePathname, useRouter } from "next/navigation";
import { useState } from "react";
import { ChevronDown, Plus } from "lucide-react";
import {
  CenterMorphModal,
  CenterMorphModalContent,
} from "@/components/motion/center-morph-modal";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/motion/dropdown-menu";
import { Tooltip } from "@/components/motion/tooltip";
import { DialogBody, DialogHeader } from "./dialog";
import { CreateWorkspaceForm } from "./WorkspaceForms";
import type { QuotaView } from "@/lib/workspace/quota-contract";
import {
  workspaceInitials,
  workspaceSwitchHref,
  type WorkspaceSummary,
} from "@/lib/workspace/navigation";

export function WorkspaceSwitcher({
  slug,
  workspaceName,
  workspaces,
  quota,
  compact = false,
}: {
  slug: string;
  workspaceName: string;
  userLabel: string;
  workspaces: WorkspaceSummary[];
  quota: QuotaView;
  isAdmin?: boolean;
  compact?: boolean;
}) {
  const t = useTranslations("console.workspaceSwitcher");
  const managementT = useTranslations("console.workspaces");
  const common = useTranslations("common");
  const pathname = usePathname() ?? "";
  const router = useRouter();
  const [creating, setCreating] = useState(false);
  const limit = quota.limit;
  const atLimit = limit !== null && quota.used >= limit;

  return (
    <>
      <DropdownMenu>
        <Tooltip
          content={`${t("workspaces")}: ${workspaceName}`}
          open={compact ? undefined : false}
          side="right"
        >
          {/* DropdownMenuTrigger takes no ref, so the tooltip needs its own element. */}
          <div>
            <DropdownMenuTrigger>
              <button
                type="button"
                aria-label={t("switchWorkspace")}
                className={`group flex h-9 w-full min-w-0 items-center gap-2 overflow-hidden rounded-lg text-left text-[13px] font-medium text-foreground outline-none transition-colors hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring ${compact ? "justify-center" : "bg-foreground/[0.035] px-1.5 ring-1 ring-inset ring-border/70"}`}
              >
                <span className="grid size-6 shrink-0 place-items-center rounded-md bg-background text-[10px] font-semibold text-foreground ring-1 ring-inset ring-border/60">
                  {workspaceInitials(workspaceName)}
                </span>
                {!compact && (
                  <>
                    <span className="min-w-0 flex-1 truncate">
                      {workspaceName}
                    </span>
                    <ChevronDown
                      aria-hidden="true"
                      className="size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-aria-expanded:rotate-180 motion-reduce:transition-none"
                    />
                  </>
                )}
              </button>
            </DropdownMenuTrigger>
          </div>
        </Tooltip>
        <DropdownMenuContent
          side="top"
          align="start"
          sideOffset={8}
          className="w-64 max-w-[calc(100vw-2rem)]"
        >
          <DropdownMenuLabel>{t("workspaces")}</DropdownMenuLabel>
          <div className="scrollbar-hide max-h-64 overflow-y-auto">
            <DropdownMenuRadioGroup
              value={slug}
              onValueChange={(nextSlug) => {
                if (nextSlug !== slug) {
                  router.push(workspaceSwitchHref(slug, nextSlug, pathname));
                }
              }}
            >
              {workspaces.map((workspace) => (
                <DropdownMenuRadioItem
                  key={workspace.id}
                  value={workspace.slug}
                  closeOnSelect
                  textValue={workspace.name}
                >
                  <span className="min-w-0 flex-1 text-left">
                    <span className="block truncate text-xs font-medium">
                      {workspace.name}
                    </span>
                    <span className="block truncate text-[10px] text-muted-foreground">
                      {managementT(workspace.role ?? "member")}
                    </span>
                  </span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </div>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={atLimit}
            onSelect={() => setCreating(true)}
          >
            <Plus className="size-3.5 text-muted-foreground" />
            <span className="flex-1">{t("createWorkspace")}</span>
            {limit !== null && (
              <span className="tabular-nums text-xs text-muted-foreground">
                {quota.used}/{limit}
              </span>
            )}
          </DropdownMenuItem>
          {atLimit && (
            <p className="px-2.5 pb-1.5 text-[10px] leading-4 text-muted-foreground">
              {managementT("workspaceLimitReached", { limit })}
            </p>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      <CenterMorphModal open={creating} onOpenChange={setCreating}>
        <CenterMorphModalContent
          ariaLabel={t("createWorkspace")}
          closeButtonLabel={common("close")}
          className="flex max-h-[calc(100dvh-2rem)] w-full max-w-md flex-col"
        >
          <DialogHeader title={t("createWorkspace")} />
          <DialogBody>
            <CreateWorkspaceForm autoFocus quota={quota} />
          </DialogBody>
        </CenterMorphModalContent>
      </CenterMorphModal>
    </>
  );
}
