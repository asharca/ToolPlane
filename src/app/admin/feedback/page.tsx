/* DashboardTable consumes cell arrays as indexed values. */
import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  Flag,
  Search,
} from "lucide-react";
import { getLocale, getTranslations } from "next-intl/server";
import Link from "next/link";
import { redirect } from "next/navigation";
import {
  AdminBadge,
  AdminEmptyState,
  AdminMetric,
  AdminPage,
  AdminPageHeader,
  AdminPagination,
  AdminTableLink,
  type AdminBadgeTone,
} from "@/components/admin/AdminUI";
import { DashboardTable } from "@/components/dashboard/DashboardUI";
import { FormSelect } from "@/components/ui/FormSelect";
import { Button, ButtonLink } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import {
  ADMIN_FEEDBACK_SORTS,
  getAdminFeedbackStats,
  listAdminFeedback,
  type AdminFeedbackSort,
} from "@/lib/admin/feedback";
import { normalizeAdminPage } from "@/lib/admin/pagination";
import { adminHref } from "@/lib/admin/navigation";
import { requireAdmin } from "@/lib/auth/admin";
import { formatInTimeZone, resolveUserTimeZone } from "@/lib/timezone";
import {
  FEEDBACK_CATEGORIES,
  FEEDBACK_SOURCES,
  FEEDBACK_STATUSES,
  type FeedbackCategory,
  type FeedbackSource,
  type FeedbackStatus,
} from "@/lib/feedback/types";

export const dynamic = "force-dynamic";
function sourceTone(source: FeedbackSource): AdminBadgeTone {
  switch (source) {
    case "system":
      return "warning";
    case "model":
      return "info";
    case "user":
      return "neutral";
  }
}

function statusTone(status: FeedbackStatus): AdminBadgeTone {
  switch (status) {
    case "open":
      return "warning";
    case "acknowledged":
      return "info";
    case "resolved":
      return "success";
    case "dismissed":
      return "neutral";
  }
}

export default async function AdminFeedbackPage({
  searchParams,
}: {
  searchParams: Promise<{
    source?: string;
    status?: string;
    category?: string;
    workspaceId?: string;
    q?: string;
    sort?: string;
    page?: string;
  }>;
}) {
  const [t, locale, admin, params] = await Promise.all([
    getTranslations("adminFeedback"),
    getLocale(),
    requireAdmin(),
    searchParams,
  ]);

  const source = (FEEDBACK_SOURCES as readonly string[]).includes(
    params.source ?? "",
  )
    ? (params.source as FeedbackSource)
    : undefined;
  const status = (FEEDBACK_STATUSES as readonly string[]).includes(
    params.status ?? "",
  )
    ? (params.status as FeedbackStatus)
    : undefined;
  const category = (FEEDBACK_CATEGORIES as readonly string[]).includes(
    params.category ?? "",
  )
    ? (params.category as FeedbackCategory)
    : undefined;
  const workspaceId = params.workspaceId?.trim() || undefined;
  const q = params.q?.trim() || undefined;
  const sort: AdminFeedbackSort = (
    ADMIN_FEEDBACK_SORTS as readonly string[]
  ).includes(params.sort ?? "")
    ? (params.sort as AdminFeedbackSort)
    : "lastSeen";

  const rawPage = Number(params.page ?? "1");
  const requestedPage = normalizeAdminPage(rawPage);
  const timeZone = resolveUserTimeZone(admin);

  const [{ items, total, page: currentPage, pageSize }, stats] =
    await Promise.all([
      listAdminFeedback({
        source,
        status,
        category,
        workspaceId,
        q,
        sort,
        page: requestedPage,
      }),
      getAdminFeedbackStats(),
    ]);

  const hrefForPage = (targetPage: number) =>
    adminHref("/admin/feedback", {
      source,
      status,
      category,
      workspaceId,
      q,
      sort: sort === "lastSeen" ? undefined : sort,
      page: targetPage > 1 ? String(targetPage) : undefined,
    });

  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  if (rawPage !== requestedPage || currentPage > lastPage) {
    redirect(hrefForPage(Math.min(currentPage, lastPage)));
  }

  const hasFilters = Boolean(
    source || status || category || workspaceId || q || sort !== "lastSeen",
  );

  return (
    <AdminPage>
      <AdminPageHeader
        title={t("title")}
        description={t("description")}
        meta={t("itemCount", { count: total.toLocaleString() })}
      />

      <section className="grid grid-cols-2 gap-px border-y border-border bg-border xl:grid-cols-4">
        <AdminMetric
          icon={Flag}
          label={t("statuses.open")}
          value={stats.open.toLocaleString(locale)}
          valueClassName={
            stats.open > 0 ? "text-amber-600 dark:text-amber-400" : undefined
          }
          href="/admin/feedback?status=open"
          note={t("statsAllItems", {
            count: stats.total.toLocaleString(locale),
          })}
        />
        <AdminMetric
          icon={AlertTriangle}
          label={t("statsSystemOpen")}
          value={stats.systemOpen.toLocaleString(locale)}
          valueClassName={stats.systemOpen > 0 ? "text-destructive" : undefined}
          href="/admin/feedback?source=system&status=open&sort=occurrences"
          note={t("statsPrioritizeFrequent")}
        />
        <AdminMetric
          icon={Clock3}
          label={t("statuses.acknowledged")}
          value={stats.acknowledged.toLocaleString(locale)}
          href="/admin/feedback?status=acknowledged"
          note={t("statsInProgress")}
        />
        <AdminMetric
          icon={CheckCircle2}
          label={t("statuses.resolved")}
          value={stats.resolved.toLocaleString(locale)}
          href="/admin/feedback?status=resolved"
          note={t("statsDismissedCount", {
            count: stats.dismissed.toLocaleString(locale),
          })}
        />
      </section>

      <form
        method="GET"
        action="/admin/feedback"
        className="flex flex-wrap items-center gap-2"
      >
        {workspaceId ? (
          <input type="hidden" name="workspaceId" value={workspaceId} />
        ) : null}
        <Input
          name="q"
          defaultValue={q ?? ""}
          placeholder={t("searchPlaceholder")}
          aria-label={t("searchPlaceholder")}
          leftIcon={<Search aria-hidden="true" />}
          maxLength={200}
          className="min-w-0 basis-full sm:min-w-56 sm:flex-1 sm:basis-0"
        />
        <FormSelect
          name="source"
          defaultValue={source ?? ""}
          className="w-auto"
          label={t("sourceColumn")}
          options={[
            { value: "", label: t("allSources") },
            ...FEEDBACK_SOURCES.map((value) => ({
              value,
              label: t(`sources.${value}`),
            })),
          ]}
        />
        <FormSelect
          name="status"
          defaultValue={status ?? ""}
          className="w-auto"
          label={t("statusColumn")}
          options={[
            { value: "", label: t("allStatuses") },
            ...FEEDBACK_STATUSES.map((value) => ({
              value,
              label: t(`statuses.${value}`),
            })),
          ]}
        />
        <FormSelect
          name="category"
          defaultValue={category ?? ""}
          className="w-auto"
          label={t("categoryColumn")}
          options={[
            { value: "", label: t("allCategories") },
            ...FEEDBACK_CATEGORIES.map((value) => ({
              value,
              label: t(`categories.${value}`),
            })),
          ]}
        />
        <FormSelect
          name="sort"
          defaultValue={sort}
          className="w-auto"
          label={t("sortLabel")}
          options={[
            { value: "lastSeen", label: t("sortLastSeen") },
            { value: "occurrences", label: t("sortOccurrences") },
          ]}
        />
        <Button type="submit" size="sm" variant="secondary">
          {t("filter")}
        </Button>
        {hasFilters ? (
          <ButtonLink href="/admin/feedback" size="sm" variant="ghost">
            {t("clear")}
          </ButtonLink>
        ) : null}
      </form>
      {items.length === 0 ? (
        <AdminEmptyState
          icon={Flag}
          title={t("emptyTitle")}
          description={
            hasFilters ? t("emptyFilteredDescription") : t("emptyDescription")
          }
        />
      ) : (
        <DashboardTable
          ariaLabel={t("tableLabel")}
          minWidth="58rem"
          selectable={false}
          adjustableColumns={false}
          headers={[
            { label: t("titleColumn") },
            { label: t("sourceColumn"), width: "4.5rem" },
            { label: t("categoryColumn"), width: "4.5rem" },
            { label: t("statusColumn"), width: "6.5rem" },
            { label: t("occurrencesColumn"), align: "right", width: "5.5rem" },
            { label: t("workspaceColumn"), width: "8rem" },
            { label: t("lastSeenColumn"), width: "10.5rem" },
            {
              label: <span className="sr-only">{t("viewDetails")}</span>,
              width: "3rem",
            },
          ]}
          rows={items.map((item) => {
            const detailHref = adminHref(`/admin/feedback/${item.id}`, {
              returnTo: hrefForPage(currentPage),
            });
            return {
              id: item.id,
              cells: [
                <div key="title" className="min-w-0 space-y-0.5">
                  <Link
                    href={detailHref}
                    className="block truncate font-medium text-foreground hover:underline"
                  >
                    {item.title}
                  </Link>
                  {item.failureCode ? (
                    <span className="block truncate font-mono text-xs text-muted-foreground">
                      {item.failureCode}
                    </span>
                  ) : null}
                </div>,
                <AdminBadge key="source" tone={sourceTone(item.source)}>
                  {t(`sources.${item.source}`)}
                </AdminBadge>,
                <span key="category" className="text-xs text-muted-foreground">
                  {t(`categories.${item.category}`)}
                </span>,
                <AdminBadge key="status" tone={statusTone(item.status)} dot>
                  {t(`statuses.${item.status}`)}
                </AdminBadge>,
                item.occurrences.toLocaleString(),
                item.workspaceId ? (
                  <Link
                    key="workspace"
                    href={adminHref(`/admin/workspaces/${item.workspaceId}`, {
                      returnTo: hrefForPage(currentPage),
                    })}
                    className="block truncate text-xs text-muted-foreground hover:text-foreground hover:underline"
                  >
                    {item.workspaceName ??
                      item.workspaceSlug ??
                      item.workspaceId}
                  </Link>
                ) : (
                  <span
                    key="workspace"
                    className="text-xs text-muted-foreground"
                  >
                    —
                  </span>
                ),
                formatInTimeZone(
                  item.lastSeenAt || item.createdAt,
                  timeZone,
                  {
                    year: "numeric",
                    month: "short",
                    day: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                  },
                  locale,
                ),
                <AdminTableLink
                  key="link"
                  href={detailHref}
                  label={t("viewDetails")}
                />,
              ],
            };
          })}
        />
      )}

      {total > pageSize ? (
        <AdminPagination
          page={currentPage}
          total={total}
          pageSize={pageSize}
          itemLabel={t("paginationItems")}
          pageLabel={t("paginationPage")}
          previousLabel={t("previous")}
          nextLabel={t("next")}
          hrefForPage={hrefForPage}
        />
      ) : null}
    </AdminPage>
  );
}
