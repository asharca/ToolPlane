import "server-only";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import {
  feedbackSummaryInclude,
  formatFeedbackDetail,
  formatFeedbackSummary,
} from "@/lib/feedback/service";
import {
  FEEDBACK_CATEGORIES,
  FEEDBACK_SOURCES,
  FEEDBACK_STATUSES,
  type FeedbackCategory,
  type FeedbackDetailItem,
  type FeedbackSource,
  type FeedbackStatus,
  type FeedbackSummaryItem,
} from "@/lib/feedback/types";

export const ADMIN_FEEDBACK_SORTS = ["lastSeen", "occurrences"] as const;
export type AdminFeedbackSort = (typeof ADMIN_FEEDBACK_SORTS)[number];

export type AdminFeedbackFilters = {
  source?: string;
  status?: string;
  category?: string;
  workspaceId?: string;
  q?: string;
  sort?: AdminFeedbackSort;
  page?: number;
  pageSize?: number;
};

export type AdminFeedbackStats = {
  total: number;
  open: number;
  acknowledged: number;
  resolved: number;
  dismissed: number;
  systemOpen: number;
};

export async function getAdminFeedbackStats(): Promise<AdminFeedbackStats> {
  const [byStatus, systemOpen] = await Promise.all([
    db.feedback.groupBy({
      by: ["status"],
      _count: { _all: true },
    }),
    db.feedback.count({
      where: { source: "system", status: "open" },
    }),
  ]);
  const counts = new Map(byStatus.map((row) => [row.status, row._count._all]));
  const open = counts.get("open") ?? 0;
  const acknowledged = counts.get("acknowledged") ?? 0;
  const resolved = counts.get("resolved") ?? 0;
  const dismissed = counts.get("dismissed") ?? 0;
  return {
    total: open + acknowledged + resolved + dismissed,
    open,
    acknowledged,
    resolved,
    dismissed,
    systemOpen,
  };
}

export async function listAdminFeedback(
  filters?: AdminFeedbackFilters,
): Promise<{
  items: FeedbackSummaryItem[];
  total: number;
  page: number;
  pageSize: number;
}> {
  const where: Prisma.FeedbackWhereInput = {};

  if (
    filters?.source &&
    (FEEDBACK_SOURCES as readonly string[]).includes(filters.source)
  ) {
    where.source = filters.source as FeedbackSource;
  }

  if (
    filters?.status &&
    (FEEDBACK_STATUSES as readonly string[]).includes(filters.status)
  ) {
    where.status = filters.status as FeedbackStatus;
  }

  if (
    filters?.category &&
    (FEEDBACK_CATEGORIES as readonly string[]).includes(filters.category)
  ) {
    where.category = filters.category as FeedbackCategory;
  }

  const workspaceId = filters?.workspaceId?.trim();
  if (workspaceId && workspaceId !== "all") {
    where.workspaceId = workspaceId;
  }

  const q = filters?.q?.trim();
  if (q) {
    where.OR = [
      { title: { contains: q, mode: "insensitive" } },
      { failureCode: { contains: q, mode: "insensitive" } },
      { failureReason: { contains: q, mode: "insensitive" } },
    ];
  }

  const orderBy: Prisma.FeedbackOrderByWithRelationInput[] =
    filters?.sort === "occurrences"
      ? [{ occurrences: "desc" }, { lastSeenAt: "desc" }]
      : [{ lastSeenAt: "desc" }, { createdAt: "desc" }];

  const rawPage = filters?.page ?? 1;
  const page = Number.isFinite(rawPage) ? Math.max(1, Math.floor(rawPage)) : 1;
  const rawPageSize = filters?.pageSize ?? 25;
  const pageSize = Number.isFinite(rawPageSize)
    ? Math.min(100, Math.max(1, Math.floor(rawPageSize)))
    : 25;

  const [rows, total] = await Promise.all([
    db.feedback.findMany({
      where,
      orderBy,
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: feedbackSummaryInclude,
    }),
    db.feedback.count({ where }),
  ]);

  return {
    items: rows.map(formatFeedbackSummary),
    total,
    page,
    pageSize,
  };
}

export async function getAdminFeedbackDetail(
  id: string,
): Promise<FeedbackDetailItem | null> {
  const trimmedId = id.trim();
  if (!trimmedId) return null;

  const row = await db.feedback.findUnique({
    where: { id: trimmedId },
    include: {
      ...feedbackSummaryInclude,
      occurrenceRecords: {
        orderBy: { createdAt: "desc" },
        take: 50,
      },
    },
  });

  if (!row) return null;
  return formatFeedbackDetail(row);
}
