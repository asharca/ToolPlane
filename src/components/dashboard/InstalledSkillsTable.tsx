"use client";

import { useMemo, useRef, useState, type ReactNode } from "react";
import Image from "next/image";
import Link from "next/link";
import { Brain, MoreHorizontal, Search, Trash2, X } from "lucide-react";
import { useTranslations } from "next-intl";
import { Button, ButtonLink } from "@/components/motion/button";
import { Checkbox } from "@/components/motion/checkbox";
import { Input } from "@/components/motion/input";
import { Pagination } from "@/components/motion/pagination";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/motion/dropdown-menu";
import { ConfirmSubmitButton } from "@/components/dashboard/ConfirmSubmitButton";
import {
  ConfirmActionDialog,
  useSlashFocusSearch,
} from "@/components/dashboard/ConversationUxPrimitives";
import {
  DashboardEmptyState,
  DashboardTable,
} from "@/components/dashboard/DashboardUI";
import { uninstallSkillAction } from "@/lib/workspace/actions";

export type InstalledSkillListItem = {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  iconUrl: string | null;
  createdAt: string;
};

const PAGE_SIZE = 20;

export function InstalledSkillsTable({
  slug,
  skills,
  actions,
}: {
  slug: string;
  skills: InstalledSkillListItem[];
  actions?: ReactNode;
}) {
  const t = useTranslations("console.skills");
  const common = useTranslations("common");
  const selection = useTranslations("console.agents");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const searchInputRef = useRef<HTMLInputElement>(null);
  useSlashFocusSearch(searchInputRef);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const availableIds = useMemo(
    () => new Set(skills.map((skill) => skill.id)),
    [skills],
  );
  const activeSelectedIds = selectedIds.filter((id) => availableIds.has(id));
  function toggleMobileSelection(id: string, checked: boolean) {
    setSelectedIds((current) => {
      const next = new Set(current.filter((item) => availableIds.has(item)));
      if (checked) next.add(id);
      else next.delete(id);
      return [...next];
    });
  }
  const filtered = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    return skills.filter((skill) =>
      [skill.name, skill.slug, skill.description ?? ""].some((value) =>
        value.toLocaleLowerCase().includes(term),
      ),
    );
  }, [skills, query]);
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const visible = filtered.slice(
    (currentPage - 1) * PAGE_SIZE,
    currentPage * PAGE_SIZE,
  );
  const renderBulkActions = (ids: string[]) => (
    <form action={uninstallSkillAction} className="flex items-center gap-2">
      <input type="hidden" name="workspace" value={slug} />
      {ids.map((id) => (
        <input key={id} type="hidden" name="installId" value={id} />
      ))}
      <ConfirmSubmitButton
        triggerLabel={
          <>
            <Trash2 className="size-3.5" />
            {t("uninstall")} ({ids.length})
          </>
        }
        confirmLabel={common("confirm")}
        cancelLabel={common("cancel")}
        prompt={`${t("uninstall")} (${ids.length})?`}
        pendingLabel={`${t("uninstall")}…`}
        className="items-center"
        triggerVariant="secondary"
        triggerSize="sm"
        confirmVariant="primary"
        confirmSize="sm"
        cancelVariant="ghost"
        cancelSize="sm"
      />
    </form>
  );
  const [uninstallTarget, setUninstallTarget] =
    useState<InstalledSkillListItem | null>(null);
  const uninstallFormRef = useRef<HTMLFormElement>(null);
  const renderRowActions = (skill: InstalledSkillListItem) => (
    <div key="actions" className="flex items-center justify-end gap-1">
      <ButtonLink
        href={`/app/${slug}/skills/${skill.id}`}
        variant="secondary"
        size="sm"
      >
        {t("use")}
      </ButtonLink>
      <DropdownMenu>
        <DropdownMenuTrigger>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`${t("actions")}: ${skill.name}`}
          >
            <MoreHorizontal className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          <DropdownMenuItem
            tone="destructive"
            onSelect={() => setUninstallTarget(skill)}
          >
            <Trash2 className="size-3.5" aria-hidden="true" />
            {t("uninstall")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );

  return (
    <section className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Input
          ref={searchInputRef}
          value={query}
          onChange={(value) => {
            setQuery(value);
            setPage(1);
          }}
          placeholder={t("searchSkills")}
          aria-label={t("searchSkills")}
          leftIcon={<Search className="size-4" />}
          rightIcon={
            !query ? (
              <span
                aria-hidden="true"
                className="pointer-events-none mr-3 hidden h-5 items-center rounded border border-border bg-muted px-1.5 font-mono text-[10px] font-medium text-muted-foreground sm:inline-flex"
              >
                /
              </span>
            ) : undefined
          }
          className="w-full sm:w-72"
        />
        {actions ? (
          <div className="flex flex-wrap items-center gap-2">{actions}</div>
        ) : null}
      </div>
      {filtered.length ? (
        <>
          <div className="space-y-3 md:hidden">
            {activeSelectedIds.length > 0 ? (
              <div
                role="toolbar"
                aria-label={selection("selectedResources", {
                  count: activeSelectedIds.length,
                })}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2"
              >
                <div className="flex items-center gap-1.5">
                  <span className="text-xs font-medium tabular-nums">
                    {selection("selectedResources", {
                      count: activeSelectedIds.length,
                    })}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={selection("clearSelection")}
                    onClick={() => setSelectedIds([])}
                  >
                    <X className="size-3.5" />
                  </Button>
                </div>
                {renderBulkActions(activeSelectedIds)}
              </div>
            ) : null}
            <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
              {visible.map((skill) => {
                const checked = activeSelectedIds.includes(skill.id);
                return (
                  <li key={skill.id} className="space-y-3 p-3.5">
                    <div className="flex items-start gap-2.5">
                      <div className="pt-1">
                        <Checkbox
                          checked={checked}
                          onCheckedChange={(next) =>
                            toggleMobileSelection(skill.id, Boolean(next))
                          }
                          aria-label={skill.name}
                        />
                      </div>
                      <Link
                        href={`/app/${slug}/skills/${skill.id}`}
                        className="flex min-w-0 flex-1 items-start gap-3 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {skill.iconUrl ? (
                          <Image
                            unoptimized
                            loading="eager"
                            decoding="auto"
                            src={skill.iconUrl}
                            alt=""
                            width={32}
                            height={32}
                            className="size-8 shrink-0 rounded-lg object-cover"
                          />
                        ) : (
                          <Brain className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
                        )}
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium text-foreground">
                            {skill.name}
                          </span>
                          <span className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                            {skill.description || skill.slug}
                          </span>
                        </span>
                      </Link>
                    </div>
                    <div className="flex items-center justify-between gap-2 pl-7">
                      <span className="text-xs text-muted-foreground">
                        {skill.createdAt}
                      </span>
                      {renderRowActions(skill)}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
          <div className="hidden md:block">
            <DashboardTable
              minWidth="36rem"
              adjustableColumns={false}
              selectionPlacement="above"
              selectedRowIds={activeSelectedIds}
              onSelectionChange={setSelectedIds}
              selectionActions={({ selectedRowIds }) =>
                renderBulkActions(selectedRowIds)
              }
              headers={[
                { label: t("skillColumn") },
                { label: t("added"), width: "8.5rem" },
                { label: t("actions"), align: "right", width: "8rem" },
              ]}
              rows={visible.map((skill) => ({
                id: skill.id,
                cells: [
                  <Link
                    key="identity"
                    href={`/app/${slug}/skills/${skill.id}`}
                    aria-label={skill.name}
                    className="flex w-full min-w-0 max-w-full items-center gap-3 overflow-hidden rounded-lg px-2 py-2.5 hover:bg-muted/40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    {skill.iconUrl ? (
                      <Image
                        unoptimized
                        loading="eager"
                        decoding="auto"
                        src={skill.iconUrl}
                        alt=""
                        width={32}
                        height={32}
                        className="size-8 shrink-0 rounded-lg object-cover"
                      />
                    ) : (
                      <Brain className="size-5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">
                        {skill.name}
                      </span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {skill.description || skill.slug}
                      </span>
                    </span>
                  </Link>,
                  <span key="date" className="text-xs text-muted-foreground">
                    {skill.createdAt}
                  </span>,
                  renderRowActions(skill),
                ],
              }))}
            />
          </div>
        </>
      ) : skills.length ? (
        <DashboardEmptyState
          title={t("noMatchingSkills")}
          actions={
            <Button
              variant="secondary"
              onClick={() => {
                setQuery("");
                setPage(1);
              }}
            >
              {t("clearFilters")}
            </Button>
          }
        />
      ) : null}
      {skills.length ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
          <p className="text-xs tabular-nums text-muted-foreground">
            {currentPage} / {totalPages}
          </p>
          {totalPages > 1 ? (
            <Pagination
              totalPages={totalPages}
              page={currentPage}
              onPageChange={setPage}
              aria-label={common("pagination")}
            />
          ) : null}
        </div>
      ) : null}
      <form ref={uninstallFormRef} action={uninstallSkillAction} hidden>
        <input type="hidden" name="workspace" value={slug} />
        <input
          type="hidden"
          name="installId"
          value={uninstallTarget?.id ?? ""}
        />
      </form>
      <ConfirmActionDialog
        open={uninstallTarget !== null}
        title={t("uninstall")}
        description={
          uninstallTarget ? `${t("uninstall")} ${uninstallTarget.name}?` : ""
        }
        confirmLabel={common("confirm")}
        cancelLabel={common("cancel")}
        destructive
        onClose={() => setUninstallTarget(null)}
        onConfirm={() => {
          uninstallFormRef.current?.requestSubmit();
          setUninstallTarget(null);
        }}
      />
    </section>
  );
}
