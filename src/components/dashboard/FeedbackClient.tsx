"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { Flag, Plus } from "lucide-react";
import { apiRequest } from "@/lib/client/api";
import { notify } from "@/components/dashboard/Toaster";
import {
  DiagnosticLogList,
  FEEDBACK_SUBMITTED_EVENT,
  useFeedbackCapture,
} from "@/components/dashboard/FeedbackScreenshotCapture";
import type {
  FeedbackCategory,
  FeedbackStatus,
  FeedbackSummaryItem,
} from "@/lib/feedback/types";
import {
  AnimatedBadge,
  type AnimatedBadgeStatus,
} from "@/components/motion/animated-badge";
import { Button } from "@/components/motion/button";
import {
  CenterMorphModal,
  CenterMorphModalContent,
} from "@/components/motion/center-morph-modal";
import { DialogHeader } from "@/components/dashboard/dialog";

type FeedbackPrefill = {
  category?: FeedbackCategory;
  failureCode?: string;
  workSessionId?: string;
  taskId?: string;
  conversationId?: string;
  agentId?: string;
};

function statusTone(status: FeedbackStatus): AnimatedBadgeStatus {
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

export function FeedbackClient({
  workspaceId,
  workspaceSlug,
  initialPrefill,
  autoOpen = false,
}: {
  workspaceId: string;
  workspaceSlug: string;
  initialPrefill?: FeedbackPrefill;
  autoOpen?: boolean;
}) {
  const t = useTranslations("console.feedback");
  const common = useTranslations("common");
  const format = useFormatter();
  const { openFeedbackDrawer } = useFeedbackCapture();

  const [items, setItems] = useState<FeedbackSummaryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [previewImageSrc, setPreviewImageSrc] = useState<string | null>(null);
  const autoOpenedRef = useRef(false);

  const loadFeedback = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<{ items: FeedbackSummaryItem[] }>(
        "/api/v1/feedback",
      );
      if (res.ok && Array.isArray(res.data.items)) {
        setItems(res.data.items);
      } else {
        notify(t("loadFailed"), { severity: "error" });
      }
    } catch {
      notify(t("loadFailed"), { severity: "error" });
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadFeedback();
  }, [loadFeedback]);

  useEffect(() => {
    const onSubmitted = () => {
      void loadFeedback();
    };
    window.addEventListener(FEEDBACK_SUBMITTED_EVENT, onSubmitted);
    return () =>
      window.removeEventListener(FEEDBACK_SUBMITTED_EVENT, onSubmitted);
  }, [loadFeedback]);

  useEffect(() => {
    if (!autoOpen || autoOpenedRef.current) return;
    autoOpenedRef.current = true;
    openFeedbackDrawer({
      workspaceId,
      workspaceSlug,
      ...initialPrefill,
    });
  }, [
    autoOpen,
    initialPrefill,
    openFeedbackDrawer,
    workspaceId,
    workspaceSlug,
  ]);

  return (
    <div className="space-y-6">
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <h2 className="text-base font-semibold text-foreground">
              {t("myFeedbackTitle")}
            </h2>
            <span className="text-xs text-muted-foreground">
              {t("itemCount", { count: items.length })}
            </span>
          </div>
          <Button
            type="button"
            size="sm"
            onClick={() =>
              openFeedbackDrawer({
                workspaceId,
                workspaceSlug,
              })
            }
          >
            <Plus className="mr-1.5 size-4" />
            {t("submitTitle")}
          </Button>
        </div>

        {loading ? (
          <div className="rounded-xl border border-border bg-card p-6 text-sm text-muted-foreground">
            {t("loading")}
          </div>
        ) : items.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-card/50 px-6 py-12 text-center">
            <Flag className="mb-3 size-8 text-muted-foreground/60" />
            <p className="text-sm font-medium text-foreground">
              {t("emptyTitle")}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {t("emptyDescription")}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="mt-4"
              onClick={() =>
                openFeedbackDrawer({
                  workspaceId,
                  workspaceSlug,
                })
              }
            >
              <Plus className="mr-1.5 size-4" />
              {t("submitTitle")}
            </Button>
          </div>
        ) : (
          <div className="space-y-3">
            {items.map((item) => (
              <article
                key={item.id}
                className="rounded-xl border border-border bg-card p-5"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <h3 className="break-words text-sm font-semibold text-foreground">
                      {item.title}
                    </h3>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <AnimatedBadge
                        status={statusTone(item.status)}
                        size="sm"
                        showIcon
                      >
                        {t(`statuses.${item.status}`)}
                      </AnimatedBadge>
                      <AnimatedBadge status="neutral" size="sm">
                        {t(`categories.${item.category}`)}
                      </AnimatedBadge>
                      <AnimatedBadge status="neutral" size="sm">
                        {t(`sources.${item.source}`)}
                      </AnimatedBadge>
                      <span>
                        {format.dateTime(new Date(item.createdAt), {
                          year: "numeric",
                          month: "short",
                          day: "numeric",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                    </div>
                  </div>
                </div>

                {item.body ? (
                  <p className="mt-3 whitespace-pre-wrap break-words text-sm text-muted-foreground">
                    {item.body}
                  </p>
                ) : null}

                {item.screenshotDataUrl ? (
                  <div className="mt-3">
                    <button
                      type="button"
                      onClick={() => setPreviewImageSrc(item.screenshotDataUrl)}
                      className="overflow-hidden rounded-lg border border-border bg-muted/20 p-1 transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {/* biome-ignore lint/performance/noImgElement: Inline data URL screenshot cannot use next/image optimizer. */}
                      <img
                        src={item.screenshotDataUrl}
                        alt={t("screenshotAlt")}
                        className="max-h-40 w-auto max-w-full object-contain"
                      />
                    </button>
                  </div>
                ) : null}

                {item.diagnosticLogs && item.diagnosticLogs.length > 0 ? (
                  <details className="mt-3 rounded-xl border border-border/80 bg-muted/30 px-3.5 py-2.5 text-xs">
                    <summary className="cursor-pointer font-medium text-foreground">
                      {t("diagnosticLogCount", {
                        count: item.diagnosticLogs.length,
                      })}
                    </summary>
                    <div className="mt-2">
                      <DiagnosticLogList
                        logs={item.diagnosticLogs}
                        format={format}
                      />
                    </div>
                  </details>
                ) : null}

                {item.adminNote ? (
                  <div className="mt-3 rounded-xl border border-border/80 bg-muted/40 px-3.5 py-2.5 text-xs">
                    <span className="font-medium text-foreground">
                      {t("adminNoteLabel")}:{" "}
                    </span>
                    <span className="whitespace-pre-wrap break-words text-muted-foreground">
                      {item.adminNote}
                    </span>
                  </div>
                ) : null}
              </article>
            ))}
          </div>
        )}
      </section>

      <CenterMorphModal
        open={Boolean(previewImageSrc)}
        onOpenChange={(open) => {
          if (!open) setPreviewImageSrc(null);
        }}
      >
        <CenterMorphModalContent
          ariaLabel={t("screenshotAlt")}
          closeButtonLabel={common("close")}
          className="flex max-h-[calc(100dvh-2rem)] w-full max-w-5xl flex-col overflow-hidden"
        >
          <DialogHeader
            title={t("screenshotAlt")}
            className="border-b border-border"
          />
          <div className="min-h-0 flex-1 overflow-auto bg-muted/20 p-4">
            {previewImageSrc ? (
              /* biome-ignore lint/performance/noImgElement: Inline data URL screenshot cannot use next/image optimizer. */
              <img
                src={previewImageSrc}
                alt={t("screenshotAlt")}
                className="mx-auto max-h-[78dvh] w-auto max-w-full rounded-lg border border-border object-contain"
              />
            ) : null}
          </div>
        </CenterMorphModalContent>
      </CenterMorphModal>
    </div>
  );
}
