"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  Check,
  Crop,
  Maximize2,
  RotateCcw,
  SkipForward,
  X,
} from "lucide-react";
import { Button } from "@/components/motion/button";
import { notify } from "@/components/dashboard/Toaster";
import {
  buildErrorFeedbackHref,
  captureViewportSnapshot,
  clampViewportRect,
  cropImageDataUrl,
  setLastFeedbackSourceSnapshot,
  storeErrorFeedbackCapture,
  type ViewportRect,
} from "@/lib/feedback/error-capture";
import type { FeedbackCategory } from "@/lib/feedback/types";

export type StartFeedbackCaptureOptions = {
  workspaceSlug: string;
  category?: FeedbackCategory;
  failureCode?: string;
  errorText?: string;
  agentId?: string;
  agentName?: string;
  conversationId?: string;
  workSessionId?: string;
  taskId?: string;
  sessionTitle?: string;
};

type FeedbackCaptureContextValue = {
  startFeedbackCapture: (options: StartFeedbackCaptureOptions) => Promise<void>;
  capturing: boolean;
};

const FeedbackCaptureContext =
  createContext<FeedbackCaptureContextValue | null>(null);

export function useFeedbackCapture(): FeedbackCaptureContextValue {
  const ctx = useContext(FeedbackCaptureContext);
  const router = useRouter();

  const fallbackStart = useCallback(
    async (options: StartFeedbackCaptureOptions) => {
      storeErrorFeedbackCapture({
        workspaceSlug: options.workspaceSlug,
        errorText: options.errorText,
        failureCode: options.failureCode,
        agentName: options.agentName,
        sessionTitle: options.sessionTitle,
      });
      router.push(
        buildErrorFeedbackHref({
          workspaceSlug: options.workspaceSlug,
          category: options.category,
          failureCode: options.failureCode,
          workSessionId: options.workSessionId,
          taskId: options.taskId,
          conversationId: options.conversationId,
          agentId: options.agentId,
          captured: Boolean(options.errorText || options.failureCode),
        }),
      );
    },
    [router],
  );

  return useMemo(
    () =>
      ctx ?? {
        startFeedbackCapture: fallbackStart,
        capturing: false,
      },
    [ctx, fallbackStart],
  );
}

type ResizeHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

type DragInteraction =
  | {
      mode: "draw";
      startX: number;
      startY: number;
    }
  | {
      mode: "move";
      startX: number;
      startY: number;
      origin: ViewportRect;
    }
  | {
      mode: "resize";
      handle: ResizeHandle;
      startX: number;
      startY: number;
      origin: ViewportRect;
    };

const MIN_SELECTION_SIZE = 16;

function computeResizedRect(
  origin: ViewportRect,
  handle: ResizeHandle,
  dx: number,
  dy: number,
  boundsW: number,
  boundsH: number,
): ViewportRect {
  let left = origin.x;
  let right = origin.x + origin.width;
  let top = origin.y;
  let bottom = origin.y + origin.height;

  if (handle.includes("w")) {
    left = Math.max(0, Math.min(right - MIN_SELECTION_SIZE, left + dx));
  }
  if (handle.includes("e")) {
    right = Math.min(boundsW, Math.max(left + MIN_SELECTION_SIZE, right + dx));
  }
  if (handle.includes("n")) {
    top = Math.max(0, Math.min(bottom - MIN_SELECTION_SIZE, top + dy));
  }
  if (handle.includes("s")) {
    bottom = Math.min(boundsH, Math.max(top + MIN_SELECTION_SIZE, bottom + dy));
  }

  return clampViewportRect(
    {
      x: left,
      y: top,
      width: right - left,
      height: bottom - top,
    },
    boundsW,
    boundsH,
  );
}

const RESIZE_HANDLES: Array<{
  id: ResizeHandle;
  className: string;
}> = [
  {
    id: "nw",
    className: "-top-1.5 -left-1.5 h-3 w-3 cursor-nwse-resize rounded-full",
  },
  {
    id: "ne",
    className: "-top-1.5 -right-1.5 h-3 w-3 cursor-nesw-resize rounded-full",
  },
  {
    id: "sw",
    className: "-bottom-1.5 -left-1.5 h-3 w-3 cursor-nesw-resize rounded-full",
  },
  {
    id: "se",
    className: "-bottom-1.5 -right-1.5 h-3 w-3 cursor-nwse-resize rounded-full",
  },
  {
    id: "n",
    className:
      "-top-1 left-1/2 h-2 w-6 -translate-x-1/2 cursor-ns-resize rounded-full",
  },
  {
    id: "s",
    className:
      "-bottom-1 left-1/2 h-2 w-6 -translate-x-1/2 cursor-ns-resize rounded-full",
  },
  {
    id: "w",
    className:
      "top-1/2 -left-1 h-6 w-2 -translate-y-1/2 cursor-ew-resize rounded-full",
  },
  {
    id: "e",
    className:
      "top-1/2 -right-1 h-6 w-2 -translate-y-1/2 cursor-ew-resize rounded-full",
  },
];

export function FeedbackRegionCropModal({
  open,
  imageSrc,
  referenceWidth,
  referenceHeight,
  initialSelection = null,
  allowSkip = false,
  busy = false,
  onConfirmRegion,
  onConfirmFull,
  onSkip,
  onCancel,
}: {
  open: boolean;
  imageSrc: string;
  referenceWidth: number;
  referenceHeight: number;
  initialSelection?: ViewportRect | null;
  allowSkip?: boolean;
  busy?: boolean;
  onConfirmRegion: (
    stageRect: ViewportRect,
    normalizedRect: ViewportRect,
  ) => void;
  onConfirmFull: () => void;
  onSkip?: () => void;
  onCancel: () => void;
}) {
  const t = useTranslations("console.feedback");
  const stageRef = useRef<HTMLDivElement | null>(null);
  const interactionRef = useRef<DragInteraction | null>(null);
  const [stageBounds, setStageBounds] = useState<{
    width: number;
    height: number;
  }>({ width: 0, height: 0 });
  const [selection, setSelection] = useState<ViewportRect | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  // Measure the rendered stage container so selection works identically whether
  // full-viewport or letterboxed inside a resized browser window.
  useEffect(() => {
    if (!open) return;
    const measure = () => {
      const el = stageRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      setStageBounds({
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
      });
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open]);

  // Project initialSelection from reference space into stage space when opening.
  useEffect(() => {
    if (!open) {
      setSelection(null);
      setIsDragging(false);
      interactionRef.current = null;
      return;
    }
    if (
      !initialSelection ||
      stageBounds.width <= 0 ||
      stageBounds.height <= 0
    ) {
      return;
    }
    const scaleX = stageBounds.width / Math.max(1, referenceWidth);
    const scaleY = stageBounds.height / Math.max(1, referenceHeight);
    setSelection(
      clampViewportRect(
        {
          x: initialSelection.x * scaleX,
          y: initialSelection.y * scaleY,
          width: initialSelection.width * scaleX,
          height: initialSelection.height * scaleY,
        },
        stageBounds.width,
        stageBounds.height,
      ),
    );
  }, [
    open,
    initialSelection,
    referenceWidth,
    referenceHeight,
    stageBounds.width,
    stageBounds.height,
  ]);

  const toReferenceRect = useCallback(
    (stageRect: ViewportRect): ViewportRect => {
      const w = Math.max(1, stageBounds.width);
      const h = Math.max(1, stageBounds.height);
      const scaleX = referenceWidth / w;
      const scaleY = referenceHeight / h;
      return clampViewportRect(
        {
          x: stageRect.x * scaleX,
          y: stageRect.y * scaleY,
          width: stageRect.width * scaleX,
          height: stageRect.height * scaleY,
        },
        referenceWidth,
        referenceHeight,
      );
    },
    [referenceHeight, referenceWidth, stageBounds.height, stageBounds.width],
  );

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      } else if (event.key === "Enter" && selection && !busy && !isDragging) {
        event.preventDefault();
        event.stopPropagation();
        onConfirmRegion(selection, toReferenceRect(selection));
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    busy,
    isDragging,
    onCancel,
    onConfirmRegion,
    open,
    selection,
    toReferenceRect,
  ]);

  if (!open || typeof document === "undefined") return null;

  const getLocalPoint = (event: ReactPointerEvent) => {
    const el = stageRef.current;
    if (!el) return { x: 0, y: 0, w: 1, h: 1 };
    const rect = el.getBoundingClientRect();
    const w = Math.max(1, rect.width);
    const h = Math.max(1, rect.height);
    const x = Math.min(Math.max(0, event.clientX - rect.left), w);
    const y = Math.min(Math.max(0, event.clientY - rect.top), h);
    return { x, y, w, h };
  };

  const handleStagePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (busy || event.button !== 0) return;
    if ((event.target as HTMLElement | null)?.closest("[data-crop-toolbar]")) {
      return;
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const pt = getLocalPoint(event);
    setStageBounds({ width: Math.round(pt.w), height: Math.round(pt.h) });

    // Check resize handle hit first
    const handleAttr = (event.target as HTMLElement | null)
      ?.closest("[data-resize-handle]")
      ?.getAttribute("data-resize-handle") as ResizeHandle | null;

    if (handleAttr && selection) {
      interactionRef.current = {
        mode: "resize",
        handle: handleAttr,
        startX: pt.x,
        startY: pt.y,
        origin: selection,
      };
      setIsDragging(true);
      return;
    }

    // Check inside existing selection -> move
    if (
      selection &&
      pt.x >= selection.x &&
      pt.x <= selection.x + selection.width &&
      pt.y >= selection.y &&
      pt.y <= selection.y + selection.height
    ) {
      interactionRef.current = {
        mode: "move",
        startX: pt.x,
        startY: pt.y,
        origin: selection,
      };
      setIsDragging(true);
      return;
    }

    // Otherwise start drawing a new selection rectangle
    interactionRef.current = {
      mode: "draw",
      startX: pt.x,
      startY: pt.y,
    };
    setSelection(null);
    setIsDragging(true);
  };

  const handleStagePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const active = interactionRef.current;
    if (!active) return;
    const pt = getLocalPoint(event);

    if (active.mode === "draw") {
      const w = Math.abs(pt.x - active.startX);
      const h = Math.abs(pt.y - active.startY);
      if (w < 6 && h < 6) return;
      setSelection(
        clampViewportRect(
          {
            x: Math.min(active.startX, pt.x),
            y: Math.min(active.startY, pt.y),
            width: w,
            height: h,
          },
          pt.w,
          pt.h,
        ),
      );
      return;
    }

    if (active.mode === "move") {
      const dx = pt.x - active.startX;
      const dy = pt.y - active.startY;
      const nextX = Math.min(
        Math.max(0, active.origin.x + dx),
        Math.max(0, pt.w - active.origin.width),
      );
      const nextY = Math.min(
        Math.max(0, active.origin.y + dy),
        Math.max(0, pt.h - active.origin.height),
      );
      setSelection({
        x: Math.round(nextX),
        y: Math.round(nextY),
        width: active.origin.width,
        height: active.origin.height,
      });
      return;
    }

    if (active.mode === "resize") {
      const dx = pt.x - active.startX;
      const dy = pt.y - active.startY;
      setSelection(
        computeResizedRect(active.origin, active.handle, dx, dy, pt.w, pt.h),
      );
    }
  };

  const finishInteraction = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!interactionRef.current) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    interactionRef.current = null;
    setIsDragging(false);
    setSelection((current) => {
      if (
        !current ||
        current.width < MIN_SELECTION_SIZE ||
        current.height < MIN_SELECTION_SIZE
      ) {
        return null;
      }
      return current;
    });
  };

  const hasValidSelection =
    selection !== null &&
    selection.width >= MIN_SELECTION_SIZE &&
    selection.height >= MIN_SELECTION_SIZE;

  const refDimensions = hasValidSelection ? toReferenceRect(selection) : null;

  // Position floating action bar right under the selection (or above / inside if near bottom).
  const toolbarStyle = (() => {
    if (!hasValidSelection || stageBounds.height <= 0) return undefined;
    const barHeight = 46;
    const margin = 10;
    let top = selection.y + selection.height + margin;
    if (top + barHeight > stageBounds.height - 8) {
      top = selection.y - barHeight - margin;
    }
    if (top < 8) {
      top = Math.max(8, selection.y + selection.height - barHeight - 10);
    }
    const rightAlignedLeft = Math.min(
      Math.max(12, selection.x + selection.width - 340),
      Math.max(12, stageBounds.width - 360),
    );
    return {
      top: `${Math.round(top)}px`,
      left: `${Math.round(rightAlignedLeft)}px`,
    };
  })();

  const isFullViewportMatch =
    Math.abs(window.innerWidth - referenceWidth) <= 4 &&
    Math.abs(window.innerHeight - referenceHeight) <= 4;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("selectRegionButton")}
      data-feedback-capture-ignore="true"
      className="fixed inset-0 z-[9500] flex items-center justify-center bg-black/80 select-none"
    >
      <div
        ref={stageRef}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={finishInteraction}
        onPointerCancel={finishInteraction}
        style={
          isFullViewportMatch
            ? { width: "100vw", height: "100dvh" }
            : {
                aspectRatio: `${referenceWidth} / ${referenceHeight}`,
                maxWidth: "calc(100vw - 2rem)",
                maxHeight: "calc(100dvh - 2rem)",
              }
        }
        className={`relative overflow-hidden cursor-crosshair ${
          isFullViewportMatch
            ? ""
            : "w-full rounded-xl border border-white/15 shadow-2xl"
        }`}
      >
        {/* biome-ignore lint/performance/noImgElement: Captured inline data URL snapshot rendered as interactive crop stage. */}
        <img
          src={imageSrc}
          alt={t("screenshotAlt")}
          draggable={false}
          className="pointer-events-none block h-full w-full object-fill select-none"
        />

        {/* Dimmed mask when no selection exists */}
        {!hasValidSelection ? (
          <div className="pointer-events-none absolute inset-0 bg-black/42" />
        ) : null}

        {/* Top instruction & quick-action pill bar */}
        <div
          data-crop-toolbar="true"
          className="pointer-events-auto absolute top-4 left-1/2 z-20 flex max-w-[calc(100vw-1.5rem)] -translate-x-1/2 flex-wrap items-center gap-2 rounded-full border border-white/15 bg-zinc-950/90 px-3.5 py-1.5 text-xs text-zinc-100 shadow-xl backdrop-blur-md"
        >
          <Crop className="size-3.5 shrink-0 text-primary" />
          <span className="font-medium">
            {hasValidSelection
              ? t("cropAdjustInstruction")
              : t("cropInstruction")}
          </span>
          <span className="mx-0.5 h-3.5 w-px bg-white/15" aria-hidden="true" />
          <button
            type="button"
            disabled={busy}
            onClick={onConfirmFull}
            className="inline-flex items-center gap-1 rounded-full bg-white/10 px-2.5 py-1 text-xs font-medium text-zinc-100 transition-colors hover:bg-white/20 disabled:opacity-50"
          >
            <Maximize2 className="size-3" />
            <span>{t("cropFullScreen")}</span>
          </button>
          {allowSkip && onSkip ? (
            <button
              type="button"
              disabled={busy}
              onClick={onSkip}
              className="inline-flex items-center gap-1 rounded-full bg-white/10 px-2.5 py-1 text-xs font-medium text-zinc-200 transition-colors hover:bg-white/20 disabled:opacity-50"
            >
              <SkipForward className="size-3" />
              <span>{t("cropSkip")}</span>
            </button>
          ) : null}
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs text-zinc-300 transition-colors hover:bg-white/10 hover:text-white disabled:opacity-50"
          >
            <X className="size-3.5" />
            <span>{t("cropCancel")}</span>
          </button>
        </div>

        {/* Active selection spotlight + move/resize handles */}
        {hasValidSelection ? (
          <div
            style={{
              left: `${selection.x}px`,
              top: `${selection.y}px`,
              width: `${selection.width}px`,
              height: `${selection.height}px`,
              boxShadow: "0 0 0 9999px rgba(0, 0, 0, 0.52)",
            }}
            className="absolute z-10 cursor-move border-2 border-primary"
          >
            {/* Dimension readout */}
            {refDimensions ? (
              <div
                className={`pointer-events-none absolute left-0 rounded bg-zinc-950/90 px-1.5 py-0.5 font-mono text-[11px] text-zinc-100 tabular-nums shadow ${
                  selection.y < 72 ? "top-1.5 left-1.5" : "-top-6"
                }`}
              >
                {refDimensions.width} × {refDimensions.height}
              </div>
            ) : null}

            {/* 8-way resize handles */}
            {RESIZE_HANDLES.map((handle) => (
              <span
                key={handle.id}
                data-resize-handle={handle.id}
                className={`absolute border border-primary bg-white shadow-sm ${handle.className}`}
              />
            ))}
          </div>
        ) : null}

        {/* Floating confirm toolbar anchored to selection */}
        {hasValidSelection && !isDragging && toolbarStyle ? (
          <div
            data-crop-toolbar="true"
            style={toolbarStyle}
            className="pointer-events-auto absolute z-20 flex items-center gap-1.5 rounded-xl border border-white/15 bg-zinc-950/92 p-1.5 text-xs text-zinc-100 shadow-2xl backdrop-blur-md"
          >
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => setSelection(null)}
              className="h-7 gap-1 px-2.5 text-xs text-zinc-200 hover:bg-white/10 hover:text-white"
            >
              <RotateCcw className="size-3.5" />
              <span>{t("cropReselect")}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={onCancel}
              className="h-7 gap-1 px-2.5 text-xs text-zinc-300 hover:bg-white/10 hover:text-white"
            >
              <X className="size-3.5" />
              <span>{t("cropCancel")}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() =>
                onConfirmRegion(selection, toReferenceRect(selection))
              }
              className="h-7 gap-1 px-3 text-xs"
            >
              <Check className="size-3.5" />
              <span>{t("cropConfirm")}</span>
            </Button>
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}

type ActiveCaptureSession = {
  options: StartFeedbackCaptureOptions;
  fullDataUrl: string;
  width: number;
  height: number;
};

export function FeedbackCaptureProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const t = useTranslations("console.feedback");
  const [capturing, setCapturing] = useState(false);
  const [processingConfirm, setProcessingConfirm] = useState(false);
  const [session, setSession] = useState<ActiveCaptureSession | null>(null);

  const navigateToFeedback = useCallback(
    (
      options: StartFeedbackCaptureOptions,
      screenshotDataUrl: string | null,
      cropRegion?: ViewportRect,
    ) => {
      const hasAttachmentOrError = Boolean(
        screenshotDataUrl || options.errorText || options.failureCode,
      );
      if (hasAttachmentOrError) {
        storeErrorFeedbackCapture({
          workspaceSlug: options.workspaceSlug,
          screenshotDataUrl,
          errorText: options.errorText,
          failureCode: options.failureCode,
          agentName: options.agentName,
          sessionTitle: options.sessionTitle,
          cropRegion,
        });
      }
      router.push(
        buildErrorFeedbackHref({
          workspaceSlug: options.workspaceSlug,
          category: options.category,
          failureCode: options.failureCode,
          workSessionId: options.workSessionId,
          taskId: options.taskId,
          conversationId: options.conversationId,
          agentId: options.agentId,
          captured: hasAttachmentOrError,
        }),
      );
    },
    [router],
  );

  const startFeedbackCapture = useCallback(
    async (options: StartFeedbackCaptureOptions) => {
      if (capturing || session) return;
      setCapturing(true);
      try {
        const snapshot = await captureViewportSnapshot();
        if (!snapshot) {
          notify(t("cropCaptureFailed"), { severity: "warning" });
          navigateToFeedback(options, null);
          return;
        }
        setSession({
          options,
          fullDataUrl: snapshot.fullDataUrl,
          width: snapshot.width,
          height: snapshot.height,
        });
      } finally {
        setCapturing(false);
      }
    },
    [capturing, navigateToFeedback, session, t],
  );

  const handleConfirmRegion = useCallback(
    async (_stageRect: ViewportRect, normalizedRect: ViewportRect) => {
      if (!session || processingConfirm) return;
      setProcessingConfirm(true);
      try {
        const cropped = await cropImageDataUrl(
          session.fullDataUrl,
          normalizedRect,
          { width: session.width, height: session.height },
        );
        setLastFeedbackSourceSnapshot({
          workspaceSlug: session.options.workspaceSlug,
          fullDataUrl: session.fullDataUrl,
          width: session.width,
          height: session.height,
          region: normalizedRect,
          capturedAt: Date.now(),
        });
        const targetOptions = session.options;
        setSession(null);
        navigateToFeedback(
          targetOptions,
          cropped ?? session.fullDataUrl,
          normalizedRect,
        );
      } finally {
        setProcessingConfirm(false);
      }
    },
    [navigateToFeedback, processingConfirm, session],
  );

  const handleConfirmFull = useCallback(() => {
    if (!session || processingConfirm) return;
    const fullRect: ViewportRect = {
      x: 0,
      y: 0,
      width: session.width,
      height: session.height,
    };
    setLastFeedbackSourceSnapshot({
      workspaceSlug: session.options.workspaceSlug,
      fullDataUrl: session.fullDataUrl,
      width: session.width,
      height: session.height,
      region: fullRect,
      capturedAt: Date.now(),
    });
    const targetOptions = session.options;
    const fullDataUrl = session.fullDataUrl;
    setSession(null);
    navigateToFeedback(targetOptions, fullDataUrl, fullRect);
  }, [navigateToFeedback, processingConfirm, session]);

  const handleSkip = useCallback(() => {
    if (!session || processingConfirm) return;
    const targetOptions = session.options;
    setSession(null);
    navigateToFeedback(targetOptions, null);
  }, [navigateToFeedback, processingConfirm, session]);

  const handleCancel = useCallback(() => {
    if (processingConfirm) return;
    setSession(null);
  }, [processingConfirm]);

  const value = useMemo<FeedbackCaptureContextValue>(
    () => ({
      startFeedbackCapture,
      capturing,
    }),
    [capturing, startFeedbackCapture],
  );

  return (
    <FeedbackCaptureContext.Provider value={value}>
      {children}
      {session ? (
        <FeedbackRegionCropModal
          open
          imageSrc={session.fullDataUrl}
          referenceWidth={session.width}
          referenceHeight={session.height}
          allowSkip
          busy={processingConfirm}
          onConfirmRegion={(stageRect, normalizedRect) => {
            void handleConfirmRegion(stageRect, normalizedRect);
          }}
          onConfirmFull={handleConfirmFull}
          onSkip={handleSkip}
          onCancel={handleCancel}
        />
      ) : null}
    </FeedbackCaptureContext.Provider>
  );
}
