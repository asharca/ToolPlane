"use client";

import type { FeedbackCategory } from "./types";

export type ViewportRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type FeedbackDraft = {
  category: FeedbackCategory;
  body: string;
  updatedAt: number;
};

export type DisplayCaptureResult =
  | {
      status: "captured";
      canvas: HTMLCanvasElement;
      width: number;
      height: number;
      displaySurface?: string;
    }
  | { status: "cancelled" }
  | { status: "unsupported" }
  | { status: "failed" };

const DRAFT_KEY_PREFIX = "toolplane:feedback-draft:";
const MAX_DRAFT_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_SCREENSHOT_DATA_URL_LENGTH = 2_000_000;
const MAX_OUTPUT_DIMENSION = 2400;

export function buildErrorFeedbackHref(options: {
  workspaceSlug: string;
  category?: FeedbackCategory;
  failureCode?: string;
  workSessionId?: string;
  taskId?: string;
  conversationId?: string;
  agentId?: string;
}): string {
  const category =
    options.category ?? (options.failureCode ? "failure" : "bug");
  const params = new URLSearchParams({ category });
  if (options.failureCode) params.set("failureCode", options.failureCode);
  if (options.workSessionId) params.set("workSessionId", options.workSessionId);
  if (options.taskId) params.set("taskId", options.taskId);
  if (options.conversationId) {
    params.set("conversationId", options.conversationId);
  }
  if (options.agentId) params.set("agentId", options.agentId);
  return `/app/${encodeURIComponent(options.workspaceSlug)}/feedback?${params.toString()}`;
}

export function clampViewportRect(
  rect: ViewportRect,
  boundsWidth: number,
  boundsHeight: number,
): ViewportRect {
  const maxW = Math.max(1, Math.round(boundsWidth));
  const maxH = Math.max(1, Math.round(boundsHeight));
  const rawX = Number.isFinite(rect.x) ? rect.x : 0;
  const rawY = Number.isFinite(rect.y) ? rect.y : 0;
  const rawW = Number.isFinite(rect.width) ? rect.width : maxW;
  const rawH = Number.isFinite(rect.height) ? rect.height : maxH;

  const normX = rawW < 0 ? rawX + rawW : rawX;
  const normY = rawH < 0 ? rawY + rawH : rawY;
  const absW = Math.abs(rawW);
  const absH = Math.abs(rawH);

  const x = Math.min(Math.max(0, Math.round(normX)), Math.max(0, maxW - 1));
  const y = Math.min(Math.max(0, Math.round(normY)), Math.max(0, maxH - 1));
  const width = Math.min(Math.max(1, Math.round(absW)), maxW - x);
  const height = Math.min(Math.max(1, Math.round(absH)), maxH - y);
  return { x, y, width, height };
}

/**
 * Map a rectangle drawn on the rendered crop stage into exact physical pixel
 * coordinates on the source image/canvas, independent of browser zoom or DPR.
 */
export function mapStageRectToSourcePixels(
  stageRect: ViewportRect,
  stageBounds: { width: number; height: number },
  sourceSize: { width: number; height: number },
): ViewportRect {
  const stageW = Math.max(1, stageBounds.width);
  const stageH = Math.max(1, stageBounds.height);
  const scaleX = sourceSize.width / stageW;
  const scaleY = sourceSize.height / stageH;
  return clampViewportRect(
    {
      x: stageRect.x * scaleX,
      y: stageRect.y * scaleY,
      width: stageRect.width * scaleX,
      height: stageRect.height * scaleY,
    },
    sourceSize.width,
    sourceSize.height,
  );
}

export function canCaptureBrowserScreen(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") {
    return false;
  }
  if (!window.isSecureContext) return false;
  if (typeof navigator.mediaDevices?.getDisplayMedia !== "function") {
    return false;
  }
  const ua = navigator.userAgent ?? "";
  // Mobile browsers and Safari (which lacks preferCurrentTab) use system screenshot/upload instead.
  if (
    /Android|iPhone|iPad|iPod/i.test(ua) ||
    /^((?!chrome|android|crios|fxios|edg).)*safari/i.test(ua)
  ) {
    return false;
  }
  return true;
}

export function getSystemScreenshotShortcut(): string {
  if (typeof navigator === "undefined") return "Ctrl+V";
  const ua = navigator.userAgent ?? "";
  if (/Mac|Macintosh/i.test(ua)) return "⌘+Shift+4";
  if (/Windows/i.test(ua)) return "Win+Shift+S";
  return "PrintScreen";
}

function waitAnimationFrames(count = 2): Promise<void> {
  return new Promise((resolve) => {
    let remaining = Math.max(1, count);
    const step = () => {
      remaining -= 1;
      if (remaining <= 0) {
        resolve();
      } else {
        window.requestAnimationFrame(step);
      }
    };
    window.requestAnimationFrame(step);
  });
}

function waitForVideoFrame(
  video: HTMLVideoElement,
  timeoutMs = 5000,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      video.removeEventListener("loadedmetadata", onMetadata);
      video.removeEventListener("error", onError);
      resolve(ok);
    };

    const timer = window.setTimeout(() => finish(false), timeoutMs);
    const onError = () => finish(false);

    const waitPaintedFrame = () => {
      const v = video as HTMLVideoElement & {
        requestVideoFrameCallback?: (cb: () => void) => number;
      };
      if (typeof v.requestVideoFrameCallback === "function") {
        // Wait two video frames so any recently hidden drawer/modal has settled.
        v.requestVideoFrameCallback(() => {
          v.requestVideoFrameCallback?.(() => finish(true));
        });
      } else {
        void waitAnimationFrames(3).then(() => finish(true));
      }
    };

    const onMetadata = () => {
      void video
        .play()
        .then(() => {
          if (video.videoWidth > 0 && video.videoHeight > 0) {
            waitPaintedFrame();
          } else {
            finish(false);
          }
        })
        .catch(() => finish(false));
    };

    video.addEventListener("error", onError, { once: true });
    if (video.readyState >= 1 && video.videoWidth > 0) {
      onMetadata();
    } else {
      video.addEventListener("loadedmetadata", onMetadata, { once: true });
    }
  });
}

/**
 * Capture a single native-resolution frame via browser getDisplayMedia and stop
 * the media stream immediately so Chrome's sharing banner disappears right away.
 */
export async function captureDisplayFrame(options?: {
  beforeFrame?: () => void | Promise<void>;
}): Promise<DisplayCaptureResult> {
  if (!canCaptureBrowserScreen()) {
    return { status: "unsupported" };
  }

  let stream: MediaStream;
  try {
    const constraints = {
      video: {
        displaySurface: "browser",
      },
      audio: false,
      preferCurrentTab: true,
      selfBrowserSurface: "include",
      surfaceSwitching: "exclude",
    } as DisplayMediaStreamOptions;
    stream = await navigator.mediaDevices.getDisplayMedia(constraints);
  } catch (error) {
    if (
      error instanceof DOMException &&
      (error.name === "NotAllowedError" ||
        error.name === "AbortError" ||
        error.name === "NotFoundError")
    ) {
      return { status: "cancelled" };
    }
    return { status: "failed" };
  }

  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.autoplay = true;

  try {
    if (options?.beforeFrame) {
      await options.beforeFrame();
      await waitAnimationFrames(2);
    }

    const track = stream.getVideoTracks()[0];
    const displaySurface = track?.getSettings?.().displaySurface;

    video.srcObject = stream;
    const ready = await waitForVideoFrame(video, 5000);
    if (!ready || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return { status: "failed" };
    }

    const width = video.videoWidth;
    const height = video.videoHeight;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return { status: "failed" };
    }
    ctx.drawImage(video, 0, 0, width, height);

    return {
      status: "captured",
      canvas,
      width,
      height,
      displaySurface,
    };
  } catch {
    return { status: "failed" };
  } finally {
    for (const track of stream.getTracks()) {
      track.stop();
    }
    video.pause();
    video.srcObject = null;
  }
}

function loadImageElement(
  src: string,
  timeoutMs = 4000,
): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    let settled = false;
    const finish = (result: HTMLImageElement | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(result);
    };
    const timer = window.setTimeout(() => finish(null), timeoutMs);
    img.onload = () => finish(img);
    img.onerror = () => finish(null);
    img.src = src;
  });
}

/**
 * Encode a cropped screenshot canvas once: prefer lossless PNG for sharp UI
 * text, fall back to high-quality WebP, and only downscale if still over budget.
 */
export function encodeCanvasWithinBudget(
  canvas: HTMLCanvasElement,
  maxChars = MAX_SCREENSHOT_DATA_URL_LENGTH,
): string | null {
  try {
    const png = canvas.toDataURL("image/png");
    if (png.startsWith("data:image/png;base64,") && png.length <= maxChars) {
      return png;
    }

    for (const quality of [0.94, 0.9, 0.84]) {
      const webp = canvas.toDataURL("image/webp", quality);
      if (
        webp.startsWith("data:image/webp;base64,") &&
        webp.length <= maxChars
      ) {
        return webp;
      }
    }

    for (const quality of [0.92, 0.85]) {
      const jpeg = canvas.toDataURL("image/jpeg", quality);
      if (
        jpeg.startsWith("data:image/jpeg;base64,") &&
        jpeg.length <= maxChars
      ) {
        return jpeg;
      }
    }

    let current = canvas;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const next = document.createElement("canvas");
      next.width = Math.max(1, Math.round(current.width * 0.85));
      next.height = Math.max(1, Math.round(current.height * 0.85));
      const ctx = next.getContext("2d");
      if (!ctx) break;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(current, 0, 0, next.width, next.height);
      current = next;

      const webp = current.toDataURL("image/webp", 0.9);
      if (
        webp.startsWith("data:image/webp;base64,") &&
        webp.length <= maxChars
      ) {
        return webp;
      }
      const jpeg = current.toDataURL("image/jpeg", 0.88);
      if (
        jpeg.startsWith("data:image/jpeg;base64,") &&
        jpeg.length <= maxChars
      ) {
        return jpeg;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function cropCanvasToScreenshotDataUrl(
  sourceCanvas: HTMLCanvasElement,
  cropPixels: ViewportRect,
): string | null {
  if (
    typeof document === "undefined" ||
    sourceCanvas.width <= 0 ||
    sourceCanvas.height <= 0
  ) {
    return null;
  }
  const clamped = clampViewportRect(
    cropPixels,
    sourceCanvas.width,
    sourceCanvas.height,
  );
  const downscale = Math.min(
    1,
    MAX_OUTPUT_DIMENSION / Math.max(clamped.width, clamped.height),
  );
  const outW = Math.max(1, Math.round(clamped.width * downscale));
  const outH = Math.max(1, Math.round(clamped.height * downscale));

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(
    sourceCanvas,
    clamped.x,
    clamped.y,
    clamped.width,
    clamped.height,
    0,
    0,
    outW,
    outH,
  );

  return encodeCanvasWithinBudget(canvas);
}

export async function readImageFileAsScreenshot(file: Blob): Promise<{
  dataUrl: string;
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
} | null> {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return null;
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await loadImageElement(objectUrl, 4000);
    if (!img || img.naturalWidth <= 0 || img.naturalHeight <= 0) return null;
    const scale = Math.min(
      1,
      MAX_OUTPUT_DIMENSION / Math.max(img.naturalWidth, img.naturalHeight),
    );
    const outW = Math.max(1, Math.round(img.naturalWidth * scale));
    const outH = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, outW, outH);
    const dataUrl = encodeCanvasWithinBudget(canvas);
    if (!dataUrl) return null;
    return { dataUrl, canvas, width: outW, height: outH };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function dataUrlToCanvas(dataUrl: string): Promise<{
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
} | null> {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return null;
  }
  const img = await loadImageElement(dataUrl, 4000);
  if (!img || img.naturalWidth <= 0 || img.naturalHeight <= 0) return null;
  const scale = Math.min(
    1,
    MAX_OUTPUT_DIMENSION / Math.max(img.naturalWidth, img.naturalHeight),
  );
  const outW = Math.max(1, Math.round(img.naturalWidth * scale));
  const outH = Math.max(1, Math.round(img.naturalHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, outW, outH);
  return { canvas, width: outW, height: outH };
}

function draftStorageKey(workspaceSlug: string) {
  return `${DRAFT_KEY_PREFIX}${workspaceSlug}`;
}

export function saveFeedbackDraft(
  workspaceSlug: string,
  draft: { category: FeedbackCategory; body: string },
): void {
  if (typeof window === "undefined") return;
  try {
    if (!draft.body.trim()) {
      window.sessionStorage.removeItem(draftStorageKey(workspaceSlug));
      return;
    }
    const payload: FeedbackDraft = {
      category: draft.category,
      body: draft.body.slice(0, 4000),
      updatedAt: Date.now(),
    };
    window.sessionStorage.setItem(
      draftStorageKey(workspaceSlug),
      JSON.stringify(payload),
    );
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function loadFeedbackDraft(workspaceSlug: string): FeedbackDraft | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(draftStorageKey(workspaceSlug));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<FeedbackDraft>;
    if (!parsed || typeof parsed !== "object") return null;
    if (
      typeof parsed.updatedAt === "number" &&
      Date.now() - parsed.updatedAt > MAX_DRAFT_AGE_MS
    ) {
      window.sessionStorage.removeItem(draftStorageKey(workspaceSlug));
      return null;
    }
    if (typeof parsed.body !== "string") return null;
    const category: FeedbackCategory =
      parsed.category === "bug" ||
      parsed.category === "failure" ||
      parsed.category === "suggestion" ||
      parsed.category === "other"
        ? parsed.category
        : "bug";
    return {
      category,
      body: parsed.body,
      updatedAt:
        typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function clearFeedbackDraft(workspaceSlug: string): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(draftStorageKey(workspaceSlug));
  } catch {
    // Ignore storage errors.
  }
}
