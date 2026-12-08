"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import {
  ArrowRight,
  Camera,
  Check,
  ChevronDown,
  Crop,
  ImagePlus,
  Info,
  Maximize2,
  RotateCcw,
  Send,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { apiRequest } from "@/lib/client/api";
import { displayErrorText } from "@/components/dashboard/display-error";
import { notify } from "@/components/dashboard/Toaster";
import {
  AnimatedBadge,
  type AnimatedBadgeStatus,
} from "@/components/motion/animated-badge";
import { Button } from "@/components/motion/button";
import {
  CenterMorphModal,
  CenterMorphModalContent,
} from "@/components/motion/center-morph-modal";
import { Drawer } from "@/components/motion/drawer";
import { DialogHeader } from "@/components/dashboard/dialog";
import { FormSelect } from "@/components/ui/FormSelect";
import {
  buildErrorFeedbackHref,
  canCaptureBrowserScreen,
  captureDisplayFrame,
  clampViewportRect,
  clearFeedbackDraft,
  cropCanvasToScreenshotDataUrl,
  dataUrlToCanvas,
  getSystemScreenshotShortcut,
  loadFeedbackDraft,
  mapStageRectToSourcePixels,
  readImageFileAsScreenshot,
  saveFeedbackDraft,
  type ViewportRect,
} from "@/lib/feedback/error-capture";
import type {
  FeedbackCategory,
  FeedbackDiagnosticContext,
  FeedbackDiagnosticLogItem,
  FeedbackSummaryItem,
} from "@/lib/feedback/types";

export const FEEDBACK_SUBMITTED_EVENT = "toolplane:feedback-submitted";

export type OpenFeedbackDrawerOptions = {
  workspaceSlug?: string;
  workspaceId?: string;
  category?: FeedbackCategory;
  failureCode?: string;
  errorText?: string;
  agentId?: string;
  agentName?: string;
  conversationId?: string;
  workSessionId?: string;
  taskId?: string;
  sessionTitle?: string;
  onSubmitted?: (item: FeedbackSummaryItem) => void;
};

type FeedbackCaptureContextValue = {
  openFeedbackDrawer: (options?: OpenFeedbackDrawerOptions) => void;
  capturing: boolean;
};

const FeedbackCaptureContext =
  createContext<FeedbackCaptureContextValue | null>(null);

export function useFeedbackCapture(): FeedbackCaptureContextValue {
  const ctx = useContext(FeedbackCaptureContext);
  const router = useRouter();

  const fallbackOpen = useCallback(
    (options?: OpenFeedbackDrawerOptions) => {
      if (!options?.workspaceSlug) return;
      router.push(
        buildErrorFeedbackHref({
          workspaceSlug: options.workspaceSlug,
          category: options.category,
          failureCode: options.failureCode,
          workSessionId: options.workSessionId,
          taskId: options.taskId,
          conversationId: options.conversationId,
          agentId: options.agentId,
        }),
      );
    },
    [router],
  );

  return useMemo(
    () =>
      ctx ?? {
        openFeedbackDrawer: fallbackOpen,
        capturing: false,
      },
    [ctx, fallbackOpen],
  );
}

function logBadgeTone(
  level: FeedbackDiagnosticLogItem["level"],
): AnimatedBadgeStatus {
  if (level === "error") return "danger";
  if (level === "warn") return "warning";
  return "neutral";
}

export function DiagnosticLogList({
  logs,
  format,
}: {
  logs: FeedbackDiagnosticLogItem[];
  format: ReturnType<typeof useFormatter>;
}) {
  return (
    <ul className="max-h-52 space-y-2 overflow-y-auto overscroll-contain pr-1 text-xs">
      {logs.map((entry, index) => (
        <li
          // biome-ignore lint/suspicious/noArrayIndexKey: Diagnostic logs are ordered immutable records.
          key={index}
          className="rounded-lg border border-border/70 bg-background/80 px-3 py-2"
        >
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
            <AnimatedBadge
              status={logBadgeTone(entry.level)}
              size="sm"
              showIcon={false}
            >
              {entry.level.toUpperCase()}
            </AnimatedBadge>
            <span className="font-mono text-foreground">{entry.source}</span>
            {entry.code ? (
              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                {entry.code}
              </span>
            ) : null}
            {entry.stage ? (
              <span className="font-mono text-[10px]">{entry.stage}</span>
            ) : null}
            {entry.occurredAt ? (
              <span className="ml-auto tabular-nums">
                {format.dateTime(new Date(entry.occurredAt), {
                  hour: "2-digit",
                  minute: "2-digit",
                  second: "2-digit",
                })}
              </span>
            ) : null}
          </div>
          <p className="mt-1 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-foreground">
            {entry.message}
          </p>
        </li>
      ))}
    </ul>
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

function computeFittedStageSize(
  sourceW: number,
  sourceH: number,
  viewportW: number,
  viewportH: number,
): { width: number; height: number } {
  const safeSrcW = Math.max(1, sourceW);
  const safeSrcH = Math.max(1, sourceH);
  // Leave room for the top instruction bar and subtle outer margins so image
  // edges stay comfortably selectable and never stretch.
  const maxW = Math.max(160, viewportW - 32);
  const maxH = Math.max(160, viewportH - 88);
  const scale = Math.min(maxW / safeSrcW, maxH / safeSrcH, 1);
  // Allow upscaling small uploaded screenshots slightly only if tiny, else fit down.
  const fittedScale =
    safeSrcW < maxW * 0.4 && safeSrcH < maxH * 0.4
      ? Math.min(maxW / safeSrcW, maxH / safeSrcH, 2)
      : scale;
  return {
    width: Math.max(1, Math.round(safeSrcW * fittedScale)),
    height: Math.max(1, Math.round(safeSrcH * fittedScale)),
  };
}

export function FeedbackRegionCropModal({
  open,
  sourceCanvas,
  sourceWidth,
  sourceHeight,
  displaySurface,
  initialSelection = null,
  busy = false,
  onConfirmRegion,
  onConfirmFull,
  onCancel,
}: {
  open: boolean;
  sourceCanvas: HTMLCanvasElement;
  sourceWidth: number;
  sourceHeight: number;
  displaySurface?: string;
  initialSelection?: ViewportRect | null;
  busy?: boolean;
  onConfirmRegion: (sourcePixelRect: ViewportRect) => void;
  onConfirmFull: () => void;
  onCancel: () => void;
}) {
  const t = useTranslations("console.feedback");
  const stageRef = useRef<HTMLDivElement | null>(null);
  const displayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const interactionRef = useRef<DragInteraction | null>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>(
    () =>
      typeof window === "undefined"
        ? { width: sourceWidth, height: sourceHeight }
        : computeFittedStageSize(
            sourceWidth,
            sourceHeight,
            window.innerWidth,
            window.innerHeight,
          ),
  );
  const [selection, setSelection] = useState<ViewportRect | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  // Paint the native-resolution in-memory frame 1:1 into the display canvas
  // backing store so Retina / HiDPI screens stay razor sharp with zero lossy
  // encoding before crop confirmation.
  useEffect(() => {
    if (!open) return;
    const target = displayCanvasRef.current;
    if (!target) return;
    target.width = sourceWidth;
    target.height = sourceHeight;
    const ctx = target.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, sourceWidth, sourceHeight);
    ctx.drawImage(sourceCanvas, 0, 0, sourceWidth, sourceHeight);
  }, [open, sourceCanvas, sourceHeight, sourceWidth]);

  useEffect(() => {
    if (!open) return;
    const updateSize = () => {
      setStageSize(
        computeFittedStageSize(
          sourceWidth,
          sourceHeight,
          window.innerWidth,
          window.innerHeight,
        ),
      );
    };
    updateSize();
    window.addEventListener("resize", updateSize);
    return () => window.removeEventListener("resize", updateSize);
  }, [open, sourceHeight, sourceWidth]);

  // Project any previous physical-pixel selection into the exact fitted stage.
  useEffect(() => {
    if (!open) {
      setSelection(null);
      setIsDragging(false);
      interactionRef.current = null;
      return;
    }
    if (!initialSelection || stageSize.width <= 0 || stageSize.height <= 0) {
      return;
    }
    const scaleX = stageSize.width / Math.max(1, sourceWidth);
    const scaleY = stageSize.height / Math.max(1, sourceHeight);
    setSelection(
      clampViewportRect(
        {
          x: initialSelection.x * scaleX,
          y: initialSelection.y * scaleY,
          width: initialSelection.width * scaleX,
          height: initialSelection.height * scaleY,
        },
        stageSize.width,
        stageSize.height,
      ),
    );
  }, [
    initialSelection,
    open,
    sourceHeight,
    sourceWidth,
    stageSize.height,
    stageSize.width,
  ]);

  const toSourcePixels = useCallback(
    (stageRect: ViewportRect): ViewportRect => {
      const rect = stageRef.current?.getBoundingClientRect();
      const bounds =
        rect && rect.width > 0 && rect.height > 0
          ? { width: rect.width, height: rect.height }
          : stageSize;
      return mapStageRectToSourcePixels(stageRect, bounds, {
        width: sourceWidth,
        height: sourceHeight,
      });
    },
    [sourceHeight, sourceWidth, stageSize],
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
        onConfirmRegion(toSourcePixels(selection));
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
    toSourcePixels,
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

  const pixelDimensions = hasValidSelection ? toSourcePixels(selection) : null;

  const toolbarStyle = (() => {
    if (!hasValidSelection || stageSize.height <= 0) return undefined;
    const barHeight = 44;
    const margin = 10;
    let top = selection.y + selection.height + margin;
    if (top + barHeight > stageSize.height - 8) {
      top = selection.y - barHeight - margin;
    }
    if (top < 8) {
      top = Math.max(8, selection.y + selection.height - barHeight - 10);
    }
    const left = Math.min(
      Math.max(10, selection.x + selection.width - 310),
      Math.max(10, stageSize.width - 320),
    );
    return {
      top: `${Math.round(top)}px`,
      left: `${Math.round(left)}px`,
    };
  })();

  const isExternalSurface =
    Boolean(displaySurface) && displaySurface !== "browser";

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("selectRegionButton")}
      className="fixed inset-0 z-[9500] flex flex-col items-center justify-center gap-3 bg-zinc-950/90 p-4 select-none backdrop-blur-xs"
    >
      {/* Top toolbar stays outside the image frame so the top edge of the captured page is never covered. */}
      <div
        data-crop-toolbar="true"
        className={`flex max-w-[calc(100vw-2rem)] flex-wrap items-center justify-center gap-2 rounded-full border px-3.5 py-1.5 text-xs text-zinc-100 shadow-xl ${
          isExternalSurface
            ? "border-amber-400/50 bg-zinc-900/95"
            : "border-white/15 bg-zinc-900/95"
        }`}
      >
        <Crop
          className={`size-3.5 shrink-0 ${isExternalSurface ? "text-amber-400" : "text-primary"}`}
        />
        <span className="font-medium">
          {hasValidSelection
            ? t("cropAdjustInstruction")
            : isExternalSurface
              ? t("cropExternalSurfaceInstruction")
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

      {/* Exact-aspect-ratio stage matching sourceCanvas pixel ratio (zero stretching). */}
      <div
        ref={stageRef}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={finishInteraction}
        onPointerCancel={finishInteraction}
        style={{
          width: `${stageSize.width}px`,
          height: `${stageSize.height}px`,
        }}
        className="relative overflow-hidden rounded-lg border border-white/15 shadow-2xl cursor-crosshair"
      >
        <canvas
          ref={displayCanvasRef}
          className="pointer-events-none block h-full w-full select-none"
        />

        {!hasValidSelection ? (
          <div className="pointer-events-none absolute inset-0 bg-black/35" />
        ) : null}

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
            {pixelDimensions ? (
              <div
                className={`pointer-events-none absolute left-0 rounded bg-zinc-950/90 px-1.5 py-0.5 font-mono text-[11px] text-zinc-100 tabular-nums shadow ${
                  selection.y < 32 ? "top-1.5 left-1.5" : "-top-6"
                }`}
              >
                {pixelDimensions.width} × {pixelDimensions.height}
              </div>
            ) : null}

            {RESIZE_HANDLES.map((handle) => (
              <span
                key={handle.id}
                data-resize-handle={handle.id}
                className={`absolute border border-primary bg-white shadow-sm ${handle.className}`}
              />
            ))}
          </div>
        ) : null}

        {hasValidSelection && !isDragging && toolbarStyle ? (
          <div
            data-crop-toolbar="true"
            style={toolbarStyle}
            className="pointer-events-auto absolute z-20 flex items-center gap-1.5 rounded-xl border border-white/15 bg-zinc-950/95 p-1.5 text-xs text-zinc-100 shadow-2xl"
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
              onClick={() => onConfirmRegion(toSourcePixels(selection))}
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

type CropSourceState = {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  displaySurface?: string;
  region?: ViewportRect;
};

export function FeedbackCaptureProvider({
  workspaceId,
  workspaceSlug,
  children,
}: {
  workspaceId: string;
  workspaceSlug: string;
  children: ReactNode;
}) {
  const t = useTranslations("console.feedback");
  const common = useTranslations("common");
  const format = useFormatter();
  const pathname = usePathname() ?? "";

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerHiddenForCapture, setDrawerHiddenForCapture] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [cropModalOpen, setCropModalOpen] = useState(false);
  const [cropBusy, setCropBusy] = useState(false);

  const [drawerContext, setDrawerContext] =
    useState<OpenFeedbackDrawerOptions | null>(null);
  const [category, setCategory] = useState<FeedbackCategory>("bug");
  const [body, setBody] = useState("");
  const [screenshotDataUrl, setScreenshotDataUrl] = useState<string | null>(
    null,
  );
  const [cropSource, setCropSource] = useState<CropSourceState | null>(null);
  const [draggingFile, setDraggingFile] = useState(false);
  const [previewImageSrc, setPreviewImageSrc] = useState<string | null>(null);

  const [diagnostics, setDiagnostics] =
    useState<FeedbackDiagnosticContext | null>(null);
  const [loadingDiagnostics, setLoadingDiagnostics] = useState(false);
  const [includeDiagnosticLogs, setIncludeDiagnosticLogs] = useState(true);
  const [showLogsPreview, setShowLogsPreview] = useState(false);
  const [includeSnippet, setIncludeSnippet] = useState(false);
  const [snippetMessageCount, setSnippetMessageCount] = useState(6);
  const [submitting, setSubmitting] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const activeSlug = drawerContext?.workspaceSlug || workspaceSlug;
  const activeWorkspaceId = drawerContext?.workspaceId || workspaceId;
  const hasErrorContext = Boolean(
    drawerContext?.failureCode || drawerContext?.errorText,
  );
  const isFeedbackHistoryRoute = pathname.startsWith(
    `/app/${activeSlug}/feedback`,
  );
  const screenCaptureSupported = canCaptureBrowserScreen();
  const screenshotShortcut = getSystemScreenshotShortcut();

  const openFeedbackDrawer = useCallback(
    (options?: OpenFeedbackDrawerOptions) => {
      const nextOptions = options ?? {};
      const targetSlug = nextOptions.workspaceSlug || workspaceSlug;
      const hasError = Boolean(
        nextOptions.failureCode || nextOptions.errorText,
      );

      setDrawerContext(nextOptions);
      setDiagnostics(null);
      setShowLogsPreview(false);
      setIncludeDiagnosticLogs(true);
      setIncludeSnippet(Boolean(nextOptions.conversationId));
      setSnippetMessageCount(6);
      setScreenshotDataUrl(null);
      setCropSource(null);

      if (hasError) {
        setCategory(nextOptions.category ?? "failure");
        setBody("");
      } else {
        const draft = loadFeedbackDraft(targetSlug);
        setCategory(nextOptions.category ?? draft?.category ?? "bug");
        setBody(draft?.body ?? "");
      }
      setDrawerOpen(true);
    },
    [workspaceSlug],
  );

  // Persist manual feedback drafts while typing so closing the Drawer doesn't lose text.
  useEffect(() => {
    if (!drawerOpen || hasErrorContext) return;
    saveFeedbackDraft(activeSlug, { category, body });
  }, [activeSlug, body, category, drawerOpen, hasErrorContext]);

  // Fetch redacted server-side diagnostics when opened with session/error context.
  useEffect(() => {
    if (!drawerOpen || !drawerContext) return;
    const { agentId, conversationId, taskId, workSessionId, failureCode } =
      drawerContext;
    if (
      !agentId &&
      !conversationId &&
      !taskId &&
      !workSessionId &&
      !failureCode
    ) {
      return;
    }

    const controller = new AbortController();
    const params = new URLSearchParams();
    if (activeWorkspaceId) params.set("workspaceId", activeWorkspaceId);
    if (agentId) params.set("agentId", agentId);
    if (conversationId) params.set("conversationId", conversationId);
    if (taskId) params.set("taskId", taskId);
    if (workSessionId) params.set("workSessionId", workSessionId);
    if (failureCode) params.set("failureCode", failureCode);

    setLoadingDiagnostics(true);
    void apiRequest<{ context: FeedbackDiagnosticContext | null }>(
      `/api/v1/feedback/diagnostics?${params.toString()}`,
      { signal: controller.signal },
    )
      .then((res) => {
        if (controller.signal.aborted) return;
        if (res.ok && res.data.context) {
          setDiagnostics(res.data.context);
          if (res.data.context.conversationId) {
            setIncludeSnippet(true);
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!controller.signal.aborted) setLoadingDiagnostics(false);
      });

    return () => controller.abort();
  }, [activeWorkspaceId, drawerContext, drawerOpen]);

  const resolvedConversationId =
    drawerContext?.conversationId ?? diagnostics?.conversationId ?? undefined;
  const resolvedFailureCode =
    drawerContext?.failureCode ?? diagnostics?.failureCode ?? undefined;

  const previewLogs = useMemo<FeedbackDiagnosticLogItem[]>(() => {
    const serverLogs = diagnostics?.diagnosticLogs ?? [];
    const errorText = drawerContext?.errorText?.trim();
    if (!errorText) return serverLogs;
    if (serverLogs.some((entry) => entry.message === errorText)) {
      return serverLogs;
    }
    return [
      {
        level: "error",
        source: "ui",
        code: resolvedFailureCode ?? null,
        stage: diagnostics?.executionStage ?? null,
        message: errorText,
      },
      ...serverLogs,
    ];
  }, [
    diagnostics?.diagnosticLogs,
    diagnostics?.executionStage,
    drawerContext?.errorText,
    resolvedFailureCode,
  ]);

  const categoryChoices = useMemo<FeedbackCategory[]>(
    () =>
      hasErrorContext || category === "failure"
        ? ["failure", "bug", "suggestion", "other"]
        : ["bug", "suggestion", "other"],
    [category, hasErrorContext],
  );

  async function ingestImageBlob(blob: Blob) {
    const parsed = await readImageFileAsScreenshot(blob);
    if (!parsed) {
      notify(t("screenshotInvalidImage"), { severity: "error" });
      return;
    }
    setScreenshotDataUrl(parsed.dataUrl);
    setCropSource({
      canvas: parsed.canvas,
      width: parsed.width,
      height: parsed.height,
    });
  }

  async function handleFileInputChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    await ingestImageBlob(file);
  }

  function handleFormPaste(event: ClipboardEvent<HTMLFormElement>) {
    const clipboardItems = event.clipboardData?.items;
    if (!clipboardItems) return;
    for (const item of Array.from(clipboardItems)) {
      if (item.type.startsWith("image/")) {
        const blob = item.getAsFile();
        if (blob) {
          event.preventDefault();
          void ingestImageBlob(blob);
          return;
        }
      }
    }
  }

  function handleDragOver(event: DragEvent<HTMLFormElement>) {
    if (
      Array.from(event.dataTransfer?.items ?? []).some((item) =>
        item.type.startsWith("image/"),
      )
    ) {
      event.preventDefault();
      setDraggingFile(true);
    }
  }

  function handleDrop(event: DragEvent<HTMLFormElement>) {
    const file = Array.from(event.dataTransfer?.files ?? []).find((f) =>
      f.type.startsWith("image/"),
    );
    setDraggingFile(false);
    if (file) {
      event.preventDefault();
      void ingestImageBlob(file);
    }
  }

  async function handleStartScreenCapture() {
    if (capturing || cropBusy) return;
    setCapturing(true);
    try {
      const result = await captureDisplayFrame({
        beforeFrame: () => {
          setDrawerHiddenForCapture(true);
        },
      });
      if (result.status === "captured") {
        setCropSource({
          canvas: result.canvas,
          width: result.width,
          height: result.height,
          displaySurface: result.displaySurface,
        });
        setCropModalOpen(true);
        return;
      }
      // Restore drawer silently on user cancel or unsupported context.
      setDrawerHiddenForCapture(false);
      if (result.status === "failed") {
        notify(t("cropCaptureFailed"), { severity: "warning" });
      }
    } finally {
      setCapturing(false);
    }
  }

  async function handleOpenReselect() {
    if (cropSource) {
      setDrawerHiddenForCapture(true);
      setCropModalOpen(true);
      return;
    }
    if (!screenshotDataUrl) {
      await handleStartScreenCapture();
      return;
    }
    const loaded = await dataUrlToCanvas(screenshotDataUrl);
    if (!loaded) return;
    setCropSource(loaded);
    setDrawerHiddenForCapture(true);
    setCropModalOpen(true);
  }

  function handleConfirmCropRegion(sourcePixelRect: ViewportRect) {
    if (!cropSource || cropBusy) return;
    setCropBusy(true);
    try {
      const cropped = cropCanvasToScreenshotDataUrl(
        cropSource.canvas,
        sourcePixelRect,
      );
      if (cropped) {
        setScreenshotDataUrl(cropped);
        setCropSource((prev) =>
          prev ? { ...prev, region: sourcePixelRect } : prev,
        );
      } else {
        notify(t("screenshotInvalidImage"), { severity: "warning" });
      }
    } finally {
      setCropBusy(false);
      setCropModalOpen(false);
      setDrawerHiddenForCapture(false);
    }
  }

  function handleConfirmCropFull() {
    if (!cropSource || cropBusy) return;
    setCropBusy(true);
    try {
      const fullRect: ViewportRect = {
        x: 0,
        y: 0,
        width: cropSource.width,
        height: cropSource.height,
      };
      const fullEncoded = cropCanvasToScreenshotDataUrl(
        cropSource.canvas,
        fullRect,
      );
      if (fullEncoded) {
        setScreenshotDataUrl(fullEncoded);
        setCropSource((prev) => (prev ? { ...prev, region: fullRect } : prev));
      } else {
        notify(t("screenshotInvalidImage"), { severity: "warning" });
      }
    } finally {
      setCropBusy(false);
      setCropModalOpen(false);
      setDrawerHiddenForCapture(false);
    }
  }

  function handleCancelCrop() {
    if (cropBusy) return;
    setCropModalOpen(false);
    setDrawerHiddenForCapture(false);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedBody = body.trim();
    if (!trimmedBody && !hasErrorContext) {
      notify(t("validationRequired"), { severity: "error" });
      textareaRef.current?.focus();
      return;
    }

    setSubmitting(true);
    try {
      const currentPath =
        typeof window !== "undefined"
          ? `${window.location.pathname}${window.location.search}`
          : pathname;
      const res = await apiRequest<{ item: FeedbackSummaryItem }>(
        "/api/v1/feedback",
        {
          method: "POST",
          body: JSON.stringify({
            category,
            ...(trimmedBody ? { body: trimmedBody } : {}),
            ...(currentPath ? { pagePath: currentPath } : {}),
            workspaceId: activeWorkspaceId,
            ...(drawerContext?.agentId || diagnostics?.agentId
              ? { agentId: drawerContext?.agentId ?? diagnostics?.agentId }
              : {}),
            ...(resolvedConversationId
              ? { conversationId: resolvedConversationId }
              : {}),
            ...(drawerContext?.taskId || diagnostics?.taskId
              ? { taskId: drawerContext?.taskId ?? diagnostics?.taskId }
              : {}),
            ...(drawerContext?.workSessionId || diagnostics?.workSessionId
              ? {
                  workSessionId:
                    drawerContext?.workSessionId ?? diagnostics?.workSessionId,
                }
              : {}),
            ...(resolvedFailureCode
              ? { failureCode: resolvedFailureCode }
              : {}),
            ...(resolvedConversationId && includeSnippet
              ? {
                  includeConversationSnippet: true,
                  snippetMessageCount,
                }
              : {}),
            ...(screenshotDataUrl ? { screenshotDataUrl } : {}),
            includeDiagnosticLogs,
            ...(drawerContext?.errorText && includeDiagnosticLogs
              ? { clientErrorText: drawerContext.errorText }
              : {}),
          }),
        },
      );
      if (!res.ok) {
        notify(res.message || t("submitFailed"), { severity: "error" });
        return;
      }

      notify(t("submitSuccess"), { severity: "info" });
      if (!hasErrorContext) {
        clearFeedbackDraft(activeSlug);
      }
      setBody("");
      setScreenshotDataUrl(null);
      setCropSource(null);
      setDrawerOpen(false);
      drawerContext?.onSubmitted?.(res.data.item);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(FEEDBACK_SUBMITTED_EVENT));
      }
    } catch (error) {
      notify(displayErrorText(error, t("submitFailed")), {
        severity: "error",
      });
    } finally {
      setSubmitting(false);
    }
  }

  const value = useMemo<FeedbackCaptureContextValue>(
    () => ({
      openFeedbackDrawer,
      capturing,
    }),
    [capturing, openFeedbackDrawer],
  );

  return (
    <FeedbackCaptureContext.Provider value={value}>
      {children}

      <Drawer
        open={drawerOpen && !drawerHiddenForCapture}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !submitting && !capturing) {
            setDrawerOpen(false);
          }
        }}
        side="right"
        ariaLabel={t("submitTitle")}
        backdropClassName="bg-black/25 backdrop-blur-[1px]"
        className="w-[min(30rem,100vw)] max-w-full"
      >
        <div className="flex h-full min-h-0 flex-col">
          <div className="flex items-center justify-between border-b border-border px-5 py-4">
            <h2 className="text-base font-semibold text-foreground">
              {t("submitTitle")}
            </h2>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={common("close")}
              disabled={submitting}
              onClick={() => setDrawerOpen(false)}
              className="size-8 rounded-lg"
            >
              <X className="size-4" />
            </Button>
          </div>

          <form
            onSubmit={handleSubmit}
            onPaste={handleFormPaste}
            onDragOver={handleDragOver}
            onDragLeave={(event) => {
              if (
                !event.currentTarget.contains(
                  event.relatedTarget as Node | null,
                )
              ) {
                setDraggingFile(false);
              }
            }}
            onDrop={handleDrop}
            className="flex min-h-0 flex-1 flex-col"
          >
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={(e) => void handleFileInputChange(e)}
              className="hidden"
            />

            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-5 py-4">
              {hasErrorContext ? (
                <div className="rounded-xl border border-destructive/25 bg-destructive/5 px-3.5 py-2.5 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                    <span>{t("attachedErrorLabel")}</span>
                    {resolvedFailureCode ? (
                      <span className="rounded bg-destructive/10 px-1.5 py-0.5 font-mono text-[11px] text-destructive">
                        {resolvedFailureCode}
                      </span>
                    ) : null}
                  </div>
                  {drawerContext?.errorText ? (
                    <p className="mt-1 line-clamp-3 whitespace-pre-wrap break-words text-muted-foreground">
                      {drawerContext.errorText}
                    </p>
                  ) : null}
                </div>
              ) : null}

              <fieldset className="space-y-1.5">
                <legend className="text-xs font-medium text-foreground">
                  {t("categoryLabel")}
                </legend>
                <div className="flex flex-wrap gap-1.5">
                  {categoryChoices.map((cat) => {
                    const selected = category === cat;
                    return (
                      <button
                        key={cat}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => setCategory(cat)}
                        className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                          selected
                            ? "border-foreground bg-foreground text-background"
                            : "border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                        }`}
                      >
                        {t(`categories.${cat}`)}
                      </button>
                    );
                  })}
                </div>
              </fieldset>

              <div className="space-y-1.5">
                <label
                  htmlFor="feedback-drawer-body"
                  className="text-xs font-medium text-foreground"
                >
                  {t("bodyLabel")}
                </label>
                <textarea
                  ref={textareaRef}
                  id="feedback-drawer-body"
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  maxLength={4000}
                  rows={5}
                  required={!hasErrorContext}
                  placeholder={
                    hasErrorContext
                      ? t("errorBodyPlaceholder")
                      : t("bodyPlaceholder")
                  }
                  className="w-full resize-y rounded-xl border border-border bg-background px-3 py-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                />
              </div>

              {screenshotDataUrl ? (
                <div className="space-y-2.5 rounded-xl border border-border bg-muted/25 p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <Camera className="size-3.5 text-muted-foreground" />
                      <span>{t("capturedScreenshotTitle")}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={cropBusy || capturing}
                        onClick={() => void handleOpenReselect()}
                        className="h-7 gap-1 px-2 text-xs"
                      >
                        <Crop className="size-3" />
                        <span>{t("reselectRegionButton")}</span>
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => fileInputRef.current?.click()}
                        className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                      >
                        <ImagePlus className="size-3" />
                        <span>{t("replaceScreenshotButton")}</span>
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setScreenshotDataUrl(null);
                          setCropSource(null);
                        }}
                        className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-destructive"
                      >
                        <Trash2 className="size-3" />
                        <span>{t("removeScreenshot")}</span>
                      </Button>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setPreviewImageSrc(screenshotDataUrl)}
                    className="flex w-full items-center justify-center overflow-hidden rounded-lg border border-border bg-background/80 p-1 transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {/* biome-ignore lint/performance/noImgElement: Inline data URL screenshot cannot use next/image optimizer. */}
                    <img
                      src={screenshotDataUrl}
                      alt={t("screenshotAlt")}
                      className="max-h-48 w-full object-contain"
                    />
                  </button>
                </div>
              ) : (
                <div
                  className={`space-y-2.5 rounded-xl border border-dashed px-3.5 py-3 transition-colors ${
                    draggingFile
                      ? "border-primary bg-primary/5"
                      : "border-border bg-muted/20"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <Camera className="size-3.5 text-muted-foreground" />
                      <span>{t("screenshotSectionTitle")}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {screenCaptureSupported ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={capturing || cropBusy}
                          onClick={() => void handleStartScreenCapture()}
                          className="h-7 gap-1 px-2.5 text-xs"
                        >
                          <Crop className="size-3" />
                          <span>{t("selectRegionButton")}</span>
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => fileInputRef.current?.click()}
                        className="h-7 gap-1 px-2.5 text-xs"
                      >
                        <ImagePlus className="size-3" />
                        <span>{t("uploadScreenshotButton")}</span>
                      </Button>
                    </div>
                  </div>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    {screenCaptureSupported
                      ? t("screenshotEmptyHint")
                      : t("screenshotPasteFallbackHint", {
                          shortcut: screenshotShortcut,
                        })}
                  </p>
                </div>
              )}

              {previewLogs.length > 0 || loadingDiagnostics ? (
                <div className="space-y-2.5 rounded-xl border border-border bg-muted/25 p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                      <input
                        type="checkbox"
                        checked={includeDiagnosticLogs}
                        onChange={(e) =>
                          setIncludeDiagnosticLogs(e.target.checked)
                        }
                        className="size-3.5 rounded border-border"
                      />
                      <Terminal className="size-3.5 text-muted-foreground" />
                      <span>
                        {loadingDiagnostics && previewLogs.length === 0
                          ? t("loadingDiagnostics")
                          : t("diagnosticLogsTitle", {
                              count: previewLogs.length,
                            })}
                      </span>
                    </label>
                    {previewLogs.length > 0 && includeDiagnosticLogs ? (
                      <button
                        type="button"
                        onClick={() => setShowLogsPreview((v) => !v)}
                        className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
                      >
                        <span>
                          {showLogsPreview
                            ? t("hideDetails")
                            : t("viewDetails")}
                        </span>
                        <ChevronDown
                          className={`size-3 transition-transform ${showLogsPreview ? "rotate-180" : ""}`}
                        />
                      </button>
                    ) : null}
                  </div>
                  {showLogsPreview &&
                  includeDiagnosticLogs &&
                  previewLogs.length > 0 ? (
                    <DiagnosticLogList logs={previewLogs} format={format} />
                  ) : null}
                </div>
              ) : null}

              {resolvedConversationId ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/25 px-3.5 py-2.5 text-xs">
                  <label className="flex cursor-pointer items-center gap-2 text-foreground">
                    <input
                      type="checkbox"
                      checked={includeSnippet}
                      onChange={(e) => setIncludeSnippet(e.target.checked)}
                      className="size-3.5 rounded border-border"
                    />
                    <span>{t("attachSnippetLabel")}</span>
                  </label>
                  {includeSnippet ? (
                    <div className="flex items-center gap-1.5 text-muted-foreground">
                      <label htmlFor="drawer-snippet-count">
                        {t("snippetCountLabel")}
                      </label>
                      <FormSelect
                        id="drawer-snippet-count"
                        label={t("snippetCountLabel")}
                        value={String(snippetMessageCount)}
                        onValueChange={(val) =>
                          setSnippetMessageCount(Number(val))
                        }
                        className="w-16"
                        options={[2, 4, 6, 8, 10].map((count) => ({
                          value: String(count),
                          label: String(count),
                        }))}
                      />
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                <Info className="size-3.5 shrink-0" />
                <span>{t("adminVisibilityNotice")}</span>
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-border px-5 py-3.5">
              {!isFeedbackHistoryRoute ? (
                <Link
                  href={`/app/${encodeURIComponent(activeSlug)}/feedback`}
                  onClick={() => setDrawerOpen(false)}
                  className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  <span>{t("viewMyFeedback")}</span>
                  <ArrowRight className="size-3.5" />
                </Link>
              ) : (
                <span />
              )}
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={submitting}
                  onClick={() => setDrawerOpen(false)}
                >
                  {common("cancel")}
                </Button>
                <Button type="submit" size="sm" disabled={submitting}>
                  <Send className="mr-1.5 size-3.5" />
                  {submitting ? t("submitting") : t("submitButton")}
                </Button>
              </div>
            </div>
          </form>
        </div>
      </Drawer>

      {cropSource ? (
        <FeedbackRegionCropModal
          open={cropModalOpen}
          sourceCanvas={cropSource.canvas}
          sourceWidth={cropSource.width}
          sourceHeight={cropSource.height}
          displaySurface={cropSource.displaySurface}
          initialSelection={cropSource.region ?? null}
          busy={cropBusy}
          onConfirmRegion={handleConfirmCropRegion}
          onConfirmFull={handleConfirmCropFull}
          onCancel={handleCancelCrop}
        />
      ) : null}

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
    </FeedbackCaptureContext.Provider>
  );
}
