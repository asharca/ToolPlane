"use client";

import type { FeedbackCategory } from "./types";

export type ViewportRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type ErrorFeedbackCapture = {
  screenshotDataUrl: string;
  errorText: string;
  failureCode?: string;
  agentName?: string;
  sessionTitle?: string;
  path: string;
  capturedAt: string;
  cropRegion?: ViewportRect;
};

export type FeedbackSourceSnapshot = {
  workspaceSlug: string;
  fullDataUrl: string;
  width: number;
  height: number;
  region?: ViewportRect;
  capturedAt: number;
};

const CAPTURE_KEY_PREFIX = "toolplane:feedback-capture:";
const MAX_CAPTURE_AGE_MS = 15 * 60 * 1000;
const MAX_SCREENSHOT_DATA_URL_LENGTH = 560_000;
const MAX_OUTPUT_DIMENSION = 1600;

let lastSourceSnapshot: FeedbackSourceSnapshot | null = null;

function captureStorageKey(workspaceSlug: string) {
  return `${CAPTURE_KEY_PREFIX}${workspaceSlug}`;
}

export function setLastFeedbackSourceSnapshot(
  snapshot: FeedbackSourceSnapshot | null,
): void {
  lastSourceSnapshot = snapshot;
}

export function getLastFeedbackSourceSnapshot(
  workspaceSlug: string,
): FeedbackSourceSnapshot | null {
  if (!lastSourceSnapshot) return null;
  if (lastSourceSnapshot.workspaceSlug !== workspaceSlug) return null;
  if (Date.now() - lastSourceSnapshot.capturedAt > MAX_CAPTURE_AGE_MS) {
    lastSourceSnapshot = null;
    return null;
  }
  return lastSourceSnapshot;
}

export function buildErrorFeedbackHref(options: {
  workspaceSlug: string;
  category?: FeedbackCategory;
  failureCode?: string;
  workSessionId?: string;
  taskId?: string;
  conversationId?: string;
  agentId?: string;
  captured?: boolean;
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
  if (options.captured) params.set("captured", "1");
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

export function sanitizeXmlText(text: string): string {
  // XML 1.0 rejects control characters outside TAB (\x09), LF (\x0A), CR (\x0D).
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      (code >= 0x20 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd)
    ) {
      out += text[i];
    }
  }
  return out;
}

function sanitizeCssUrlValue(value: string): string {
  if (!value || value === "none") return "";
  if (!value.includes("url(")) return value;
  // Preserve inline data: URLs and CSS gradients, strip external network URLs so
  // SVG foreignObject remains 100% self-contained and never taints the canvas.
  const replaced = value.replace(
    /url\(\s*(['"]?)(?!data:)[^)'"]*\1\s*\)/gi,
    "none",
  );
  return replaced === "none" ? "" : replaced;
}

const HTML_STYLE_PROPERTIES = [
  "display",
  "position",
  "top",
  "right",
  "bottom",
  "left",
  "width",
  "height",
  "min-width",
  "min-height",
  "max-width",
  "max-height",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "overflow-x",
  "overflow-y",
  "flex-direction",
  "flex-wrap",
  "flex-grow",
  "flex-shrink",
  "flex-basis",
  "justify-content",
  "align-items",
  "align-self",
  "align-content",
  "row-gap",
  "column-gap",
  "grid-template-columns",
  "grid-template-rows",
  "grid-column-start",
  "grid-column-end",
  "grid-row-start",
  "grid-row-end",
  "order",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-variant-numeric",
  "line-height",
  "letter-spacing",
  "text-align",
  "text-decoration-line",
  "text-transform",
  "white-space",
  "word-break",
  "overflow-wrap",
  "text-overflow",
  "-webkit-line-clamp",
  "-webkit-box-orient",
  "vertical-align",
  "tab-size",
  "color",
  "background-color",
  "background-image",
  "background-size",
  "background-position",
  "background-repeat",
  "border-top-left-radius",
  "border-top-right-radius",
  "border-bottom-right-radius",
  "border-bottom-left-radius",
  "box-shadow",
  "opacity",
  "visibility",
  "z-index",
  "transform",
  "transform-origin",
  "border-collapse",
  "border-spacing",
  "table-layout",
] as const;

const DEFAULT_SKIP_VALUES: Partial<Record<string, string>> = {
  position: "static",
  top: "auto",
  right: "auto",
  bottom: "auto",
  left: "auto",
  "min-width": "0px",
  "min-height": "0px",
  "max-width": "none",
  "max-height": "none",
  "margin-top": "0px",
  "margin-right": "0px",
  "margin-bottom": "0px",
  "margin-left": "0px",
  "padding-top": "0px",
  "padding-right": "0px",
  "padding-bottom": "0px",
  "padding-left": "0px",
  "overflow-x": "visible",
  "overflow-y": "visible",
  "flex-direction": "row",
  "flex-wrap": "nowrap",
  "flex-grow": "0",
  "flex-shrink": "1",
  "flex-basis": "auto",
  "justify-content": "normal",
  "align-items": "normal",
  "align-self": "auto",
  "align-content": "normal",
  "row-gap": "normal",
  "column-gap": "normal",
  "grid-template-columns": "none",
  "grid-template-rows": "none",
  "grid-column-start": "auto",
  "grid-column-end": "auto",
  "grid-row-start": "auto",
  "grid-row-end": "auto",
  order: "0",
  "font-style": "normal",
  "font-variant-numeric": "normal",
  "letter-spacing": "normal",
  "text-align": "start",
  "text-decoration-line": "none",
  "text-transform": "none",
  "white-space": "normal",
  "word-break": "normal",
  "overflow-wrap": "normal",
  "text-overflow": "clip",
  "-webkit-line-clamp": "none",
  "-webkit-box-orient": "horizontal",
  "vertical-align": "baseline",
  "tab-size": "8",
  "background-color": "rgba(0, 0, 0, 0)",
  "background-image": "none",
  "background-size": "auto",
  "background-position": "0% 0%",
  "background-repeat": "repeat",
  "border-top-left-radius": "0px",
  "border-top-right-radius": "0px",
  "border-bottom-right-radius": "0px",
  "border-bottom-left-radius": "0px",
  "box-shadow": "none",
  opacity: "1",
  visibility: "visible",
  "z-index": "auto",
  transform: "none",
  "border-collapse": "separate",
  "table-layout": "auto",
};

const SVG_STYLE_PROPERTIES = [
  "display",
  "width",
  "height",
  "color",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-opacity",
  "opacity",
  "transform",
  "transform-origin",
  "overflow",
] as const;

const SAFE_SVG_ATTRIBUTES = new Set([
  "xmlns",
  "viewBox",
  "preserveAspectRatio",
  "d",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "x",
  "x1",
  "x2",
  "y",
  "y1",
  "y2",
  "points",
  "width",
  "height",
  "fill",
  "fill-rule",
  "clip-rule",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-dasharray",
  "stroke-dashoffset",
  "transform",
  "opacity",
]);

const SAFE_HTML_ATTRIBUTES = new Set([
  "type",
  "checked",
  "disabled",
  "rows",
  "cols",
  "colspan",
  "rowspan",
  "alt",
  "dir",
]);

const SKIPPED_TAGS = new Set([
  "SCRIPT",
  "NOSCRIPT",
  "STYLE",
  "LINK",
  "META",
  "HEAD",
  "IFRAME",
  "OBJECT",
  "EMBED",
  "AUDIO",
]);

const AUTO_SIZE_TEXT_TAGS = new Set([
  "SPAN",
  "P",
  "A",
  "TIME",
  "LABEL",
  "STRONG",
  "EM",
  "B",
  "I",
  "SMALL",
  "CODE",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "BUTTON",
]);

function buildHtmlInlineStyle(
  cs: CSSStyleDeclaration,
  _isRootBody: boolean,
  liveEl?: Element,
): string {
  const parts: string[] = [];
  const tagUpper = liveEl?.tagName.toUpperCase() ?? "";
  const pos = cs.getPropertyValue("position");
  const hasText = Boolean(liveEl?.textContent?.trim());
  const isLeafText = Boolean(
    liveEl && liveEl.childElementCount === 0 && hasText,
  );
  const rect = liveEl ? liveEl.getBoundingClientRect() : null;
  const fontSize = Number.parseFloat(cs.getPropertyValue("font-size")) || 14;
  const isSingleLineLeaf = Boolean(
    isLeafText &&
      rect &&
      rect.height > 0 &&
      rect.height <= fontSize * 1.95 &&
      cs.getPropertyValue("white-space") === "normal",
  );
  const clipsBox = cs.overflowX !== "visible" || cs.overflowY !== "visible";
  const allowNaturalTextWidth =
    pos !== "absolute" &&
    pos !== "fixed" &&
    !clipsBox &&
    (isSingleLineLeaf ||
      (hasText && AUTO_SIZE_TEXT_TAGS.has(tagUpper)) ||
      (hasText &&
        rect !== null &&
        rect.height > 0 &&
        rect.height <= 42 &&
        cs.getPropertyValue("flex-grow") === "0"));

  for (const prop of HTML_STYLE_PROPERTIES) {
    if (allowNaturalTextWidth && (prop === "width" || prop === "height")) {
      const dimVal = cs.getPropertyValue(prop);
      if (
        prop === "width" &&
        dimVal &&
        dimVal !== "auto" &&
        !isSingleLineLeaf
      ) {
        parts.push(`min-width:${dimVal}`);
      }
      continue;
    }
    let val = cs.getPropertyValue(prop);
    if (!val) continue;
    if (prop === "white-space" && isSingleLineLeaf) {
      parts.push("white-space:nowrap");
      continue;
    }
    if (prop === "background-image") {
      val = sanitizeCssUrlValue(val);
      if (!val) continue;
    }
    if (prop === "font-family") {
      const lower = val.toLowerCase();
      if (lower.includes("mono")) {
        val = `${val}, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;
      } else {
        val = `${val}, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif`;
      }
    }
    if (
      prop === "transform-origin" &&
      cs.getPropertyValue("transform") === "none"
    ) {
      continue;
    }
    const skipVal = DEFAULT_SKIP_VALUES[prop];
    if (skipVal !== undefined && val === skipVal) continue;
    if (prop === "background-color" && val === "transparent") continue;
    parts.push(`${prop}:${val}`);
  }

  for (const side of ["top", "right", "bottom", "left"] as const) {
    const w = cs.getPropertyValue(`border-${side}-width`);
    const s = cs.getPropertyValue(`border-${side}-style`);
    if (w && w !== "0px" && s && s !== "none") {
      const c = cs.getPropertyValue(`border-${side}-color`) || "currentColor";
      parts.push(`border-${side}:${w} ${s} ${c}`);
    }
  }

  const outlineStyle = cs.getPropertyValue("outline-style");
  const outlineWidth = cs.getPropertyValue("outline-width");
  if (
    outlineStyle &&
    outlineStyle !== "none" &&
    outlineWidth &&
    outlineWidth !== "0px"
  ) {
    const outlineColor = cs.getPropertyValue("outline-color") || "currentColor";
    parts.push(`outline:${outlineWidth} ${outlineStyle} ${outlineColor}`);
  }

  return parts.join(";");
}

function buildSvgInlineStyle(
  cs: CSSStyleDeclaration,
  isRootSvg: boolean,
): string {
  const parts: string[] = [];
  for (const prop of SVG_STYLE_PROPERTIES) {
    if (
      !isRootSvg &&
      (prop === "width" || prop === "height" || prop === "display")
    ) {
      continue;
    }
    const val = cs.getPropertyValue(prop);
    if (!val) continue;
    if (prop === "transform" && val === "none") continue;
    if (
      prop === "transform-origin" &&
      cs.getPropertyValue("transform") === "none"
    ) {
      continue;
    }
    if (prop === "opacity" && val === "1") continue;
    if (prop === "fill-opacity" && val === "1") continue;
    if (prop === "stroke-opacity" && val === "1") continue;
    if (prop === "stroke-dasharray" && val === "none") continue;
    if (prop === "stroke-dashoffset" && val === "0px") continue;
    parts.push(`${prop}:${val}`);
  }
  return parts.join(";");
}

function inlineLiveImageToDataUrl(img: HTMLImageElement): string | null {
  const currentSrc = img.currentSrc || img.getAttribute("src") || "";
  if (currentSrc.startsWith("data:image/")) return currentSrc;
  if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
    return null;
  }
  try {
    const scale = Math.min(
      1,
      800 / Math.max(img.naturalWidth, img.naturalHeight),
    );
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  }
}

function cloneDomForForeignObject(
  liveNode: Node,
  vpW: number,
  vpH: number,
): Node | null {
  if (liveNode.nodeType === Node.TEXT_NODE) {
    const cleaned = sanitizeXmlText(liveNode.nodeValue ?? "");
    return document.createTextNode(cleaned);
  }
  if (liveNode.nodeType !== Node.ELEMENT_NODE) {
    return null;
  }

  const liveEl = liveNode as Element;
  if (
    liveEl.hasAttribute("data-feedback-capture-ignore") ||
    SKIPPED_TAGS.has(liveEl.tagName.toUpperCase())
  ) {
    return null;
  }

  const cs = window.getComputedStyle(liveEl);
  if (cs.display === "none") {
    return null;
  }

  const isSvg = liveEl instanceof SVGElement;
  const tagUpper = liveEl.tagName.toUpperCase();
  const isBody = tagUpper === "BODY";

  if (!isSvg && !isBody && cs.display !== "contents") {
    const rect = liveEl.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0 && cs.overflow !== "visible") {
      return null;
    }
    const clipsChildren =
      cs.overflowX === "hidden" ||
      cs.overflowX === "clip" ||
      cs.overflowX === "auto" ||
      cs.overflowX === "scroll" ||
      cs.overflowY === "hidden" ||
      cs.overflowY === "clip" ||
      cs.overflowY === "auto" ||
      cs.overflowY === "scroll";
    if (
      clipsChildren &&
      (rect.bottom < -40 ||
        rect.top > vpH + 40 ||
        rect.right < -40 ||
        rect.left > vpW + 40)
    ) {
      // Keep an empty sized placeholder box so parent flex/grid spacing stays exact.
      const placeholder = document.createElement("div");
      placeholder.setAttribute("style", buildHtmlInlineStyle(cs, false));
      return placeholder;
    }
  }

  // Convert live <canvas> (e.g. terminal / chart) into an inline <img>.
  if (tagUpper === "CANVAS") {
    const liveCanvas = liveEl as HTMLCanvasElement;
    try {
      const url = liveCanvas.toDataURL("image/png");
      const img = document.createElement("img");
      img.setAttribute("src", url);
      img.setAttribute("style", buildHtmlInlineStyle(cs, false));
      return img;
    } catch {
      const box = document.createElement("div");
      box.setAttribute("style", buildHtmlInlineStyle(cs, false));
      return box;
    }
  }

  if (tagUpper === "VIDEO") {
    const box = document.createElement("div");
    box.setAttribute("style", buildHtmlInlineStyle(cs, false));
    return box;
  }

  if (tagUpper === "IMG") {
    const dataUrl = inlineLiveImageToDataUrl(liveEl as HTMLImageElement);
    if (!dataUrl) {
      const box = document.createElement("div");
      box.setAttribute("style", buildHtmlInlineStyle(cs, false));
      return box;
    }
    const img = document.createElement("img");
    img.setAttribute("src", dataUrl);
    img.setAttribute("style", buildHtmlInlineStyle(cs, false));
    return img;
  }

  if (tagUpper === "INPUT") {
    const input = liveEl as HTMLInputElement;
    const type = (input.type || "text").toLowerCase();
    if (type === "checkbox" || type === "radio") {
      const cloneInput = document.createElement("input");
      cloneInput.setAttribute("type", type);
      if (input.checked) cloneInput.setAttribute("checked", "checked");
      cloneInput.setAttribute("style", buildHtmlInlineStyle(cs, false));
      return cloneInput;
    }
    // Render text/search/password inputs as styled boxes so value/placeholder
    // always paints cleanly and password values stay masked.
    const box = document.createElement("div");
    const rawVal =
      type === "password"
        ? "•".repeat(Math.min(12, input.value.length))
        : input.value;
    const showPlaceholder = !rawVal && Boolean(input.placeholder);
    const displayVal = sanitizeXmlText(rawVal || input.placeholder || "");
    let style = buildHtmlInlineStyle(cs, false);
    style +=
      ";display:flex;align-items:center;overflow:hidden;white-space:nowrap";
    if (showPlaceholder) {
      style += ";opacity:0.55";
    }
    box.setAttribute("style", style);
    box.textContent = displayVal;
    return box;
  }

  if (tagUpper === "TEXTAREA") {
    const textarea = liveEl as HTMLTextAreaElement;
    const box = document.createElement("div");
    const hasValue = Boolean(textarea.value);
    const text = sanitizeXmlText(textarea.value || textarea.placeholder || "");
    let style = buildHtmlInlineStyle(cs, false);
    style += ";white-space:pre-wrap;word-break:break-word;overflow:hidden";
    if (!hasValue && textarea.placeholder) {
      style += ";opacity:0.55";
    }
    box.setAttribute("style", style);
    box.textContent = text;
    return box;
  }

  if (tagUpper === "SELECT") {
    const select = liveEl as HTMLSelectElement;
    const selectedText =
      select.selectedOptions?.[0]?.textContent ?? select.value ?? "";
    const box = document.createElement("div");
    box.setAttribute(
      "style",
      `${buildHtmlInlineStyle(cs, false)};display:flex;align-items:center;overflow:hidden;white-space:nowrap`,
    );
    box.textContent = sanitizeXmlText(selectedText);
    return box;
  }

  const cloneEl = isSvg
    ? document.createElementNS(
        "http://www.w3.org/2000/svg",
        liveEl.localName || "svg",
      )
    : document.createElement(isBody ? "div" : liveEl.localName || "div");

  const allowedAttrs = isSvg ? SAFE_SVG_ATTRIBUTES : SAFE_HTML_ATTRIBUTES;
  for (const attr of Array.from(liveEl.attributes)) {
    if (allowedAttrs.has(attr.name)) {
      cloneEl.setAttribute(attr.name, sanitizeXmlText(attr.value));
    }
  }

  if (isSvg) {
    const isRootSvg = liveEl.tagName.toLowerCase() === "svg";
    if (isRootSvg) {
      cloneEl.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    }
    const svgStyle = buildSvgInlineStyle(cs, isRootSvg);
    if (svgStyle) cloneEl.setAttribute("style", svgStyle);
    for (const child of Array.from(liveEl.childNodes)) {
      const clonedChild = cloneDomForForeignObject(child, vpW, vpH);
      if (clonedChild) cloneEl.appendChild(clonedChild);
    }
    return cloneEl;
  }

  const htmlEl = liveEl as HTMLElement;
  const scrollTop = !isBody ? htmlEl.scrollTop : 0;
  const scrollLeft = !isBody ? htmlEl.scrollLeft : 0;
  const hasScrollOffset = scrollTop > 0 || scrollLeft > 0;

  let baseStyle = buildHtmlInlineStyle(cs, isBody, liveEl);
  if (isBody) {
    baseStyle += `;width:${vpW}px;height:${vpH}px;margin:0;overflow:hidden;position:relative`;
  }

  if (hasScrollOffset) {
    // Preserve layout & visual scroll offset on scrolled containers (e.g. MessageScroller).
    cloneEl.setAttribute(
      "style",
      `${baseStyle};padding:0;overflow:hidden;display:block;position:${cs.position === "static" ? "relative" : cs.position}`,
    );
    const inner = document.createElement("div");
    const innerLayoutParts = [
      `display:${cs.display}`,
      `flex-direction:${cs.flexDirection}`,
      `flex-wrap:${cs.flexWrap}`,
      `justify-content:${cs.justifyContent}`,
      `align-items:${cs.alignItems}`,
      `align-content:${cs.alignContent}`,
      `row-gap:${cs.rowGap}`,
      `column-gap:${cs.columnGap}`,
      `grid-template-columns:${cs.gridTemplateColumns}`,
      `grid-template-rows:${cs.gridTemplateRows}`,
      `padding-top:${cs.paddingTop}`,
      `padding-right:${cs.paddingRight}`,
      `padding-bottom:${cs.paddingBottom}`,
      `padding-left:${cs.paddingLeft}`,
      `width:100%`,
      `min-height:100%`,
      `box-sizing:border-box`,
      `transform:translate(${-Math.round(scrollLeft)}px, ${-Math.round(scrollTop)}px)`,
    ];
    inner.setAttribute("style", innerLayoutParts.join(";"));
    for (const child of Array.from(liveEl.childNodes)) {
      const clonedChild = cloneDomForForeignObject(child, vpW, vpH);
      if (clonedChild) inner.appendChild(clonedChild);
    }
    cloneEl.appendChild(inner);
    return cloneEl;
  }

  if (baseStyle) {
    cloneEl.setAttribute("style", baseStyle);
  }
  for (const child of Array.from(liveEl.childNodes)) {
    const clonedChild = cloneDomForForeignObject(child, vpW, vpH);
    if (clonedChild) cloneEl.appendChild(clonedChild);
  }
  return cloneEl;
}

function loadImageElement(
  src: string,
  timeoutMs = 3000,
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

export function encodeCanvasWithinBudget(
  canvas: HTMLCanvasElement,
  maxChars = MAX_SCREENSHOT_DATA_URL_LENGTH,
): string | null {
  try {
    const png = canvas.toDataURL("image/png");
    if (png.startsWith("data:image/png;base64,") && png.length <= maxChars) {
      return png;
    }

    for (const quality of [0.88, 0.76, 0.64]) {
      const webp = canvas.toDataURL("image/webp", quality);
      if (
        webp.startsWith("data:image/webp;base64,") &&
        webp.length <= maxChars
      ) {
        return webp;
      }
      const jpeg = canvas.toDataURL("image/jpeg", quality);
      if (
        jpeg.startsWith("data:image/jpeg;base64,") &&
        jpeg.length <= maxChars
      ) {
        return jpeg;
      }
    }

    // Downscale progressively if still over budget.
    let current = canvas;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const next = document.createElement("canvas");
      next.width = Math.max(1, Math.round(current.width * 0.72));
      next.height = Math.max(1, Math.round(current.height * 0.72));
      const ctx = next.getContext("2d");
      if (!ctx) break;
      ctx.drawImage(current, 0, 0, next.width, next.height);
      current = next;
      const jpeg = current.toDataURL("image/jpeg", 0.76);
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

function getRootBackgroundColor(): string {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return "#09090b";
  }
  const bodyBg = window.getComputedStyle(document.body).backgroundColor;
  if (bodyBg && bodyBg !== "rgba(0, 0, 0, 0)" && bodyBg !== "transparent") {
    return bodyBg;
  }
  const htmlBg = window.getComputedStyle(
    document.documentElement,
  ).backgroundColor;
  if (htmlBg && htmlBg !== "rgba(0, 0, 0, 0)" && htmlBg !== "transparent") {
    return htmlBg;
  }
  return document.documentElement.classList.contains("dark")
    ? "#09090b"
    : "#ffffff";
}

export async function captureViewportSnapshot(): Promise<{
  fullDataUrl: string;
  width: number;
  height: number;
} | null> {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return null;
  }
  try {
    const vpW = Math.max(1, Math.round(window.innerWidth));
    const vpH = Math.max(1, Math.round(window.innerHeight));
    const clonedBody = cloneDomForForeignObject(document.body, vpW, vpH);
    if (!clonedBody) return null;

    const rootBg = getRootBackgroundColor();
    const xhtmlRoot = document.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "div",
    );
    xhtmlRoot.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
    xhtmlRoot.setAttribute(
      "style",
      `width:${vpW}px;height:${vpH}px;overflow:hidden;position:relative;background:${rootBg};margin:0;padding:0`,
    );

    const resetStyle = document.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "style",
    );
    resetStyle.textContent =
      "*,*::before,*::after{box-sizing:border-box;margin:0;padding:0;border:0 solid transparent;scrollbar-width:none}*::-webkit-scrollbar{display:none}button,input,textarea,select{font:inherit;color:inherit;background:transparent;appearance:none}ul,ol{list-style:none}a{color:inherit;text-decoration:none}svg{display:block}";
    xhtmlRoot.appendChild(resetStyle);
    xhtmlRoot.appendChild(clonedBody);

    const serializedXhtml = new XMLSerializer().serializeToString(xhtmlRoot);
    const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg" width="${vpW}" height="${vpH}" viewBox="0 0 ${vpW} ${vpH}"><foreignObject x="0" y="0" width="${vpW}" height="${vpH}">${serializedXhtml}</foreignObject></svg>`;
    const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`;

    const img = await loadImageElement(svgDataUrl, 3000);
    if (!img) return null;

    const rawDpr = Math.min(window.devicePixelRatio || 1, 2);
    const maxScale = Math.min(
      rawDpr,
      MAX_OUTPUT_DIMENSION / Math.max(vpW, vpH),
    );
    const scale = Math.max(0.5, maxScale);
    const outW = Math.max(1, Math.round(vpW * scale));
    const outH = Math.max(1, Math.round(vpH * scale));

    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = rootBg;
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(img, 0, 0, outW, outH);

    const fullDataUrl = encodeCanvasWithinBudget(canvas);
    if (!fullDataUrl) return null;
    return { fullDataUrl, width: vpW, height: vpH };
  } catch {
    return null;
  }
}

export async function cropImageDataUrl(
  sourceDataUrl: string,
  crop: ViewportRect,
  referenceSize?: { width: number; height: number },
): Promise<string | null> {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return null;
  }
  const img = await loadImageElement(sourceDataUrl, 3000);
  if (!img || img.naturalWidth <= 0 || img.naturalHeight <= 0) return null;

  const refW = referenceSize?.width ?? img.naturalWidth;
  const refH = referenceSize?.height ?? img.naturalHeight;
  const clamped = clampViewportRect(crop, refW, refH);

  const scaleX = img.naturalWidth / refW;
  const scaleY = img.naturalHeight / refH;
  const sx = Math.max(0, Math.round(clamped.x * scaleX));
  const sy = Math.max(0, Math.round(clamped.y * scaleY));
  const sw = Math.min(
    img.naturalWidth - sx,
    Math.max(1, Math.round(clamped.width * scaleX)),
  );
  const sh = Math.min(
    img.naturalHeight - sy,
    Math.max(1, Math.round(clamped.height * scaleY)),
  );

  const downscale = Math.min(1, MAX_OUTPUT_DIMENSION / Math.max(sw, sh));
  const outW = Math.max(1, Math.round(sw * downscale));
  const outH = Math.max(1, Math.round(sh * downscale));

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.fillStyle = getRootBackgroundColor();
  ctx.fillRect(0, 0, outW, outH);
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, outW, outH);

  return encodeCanvasWithinBudget(canvas);
}

export async function readImageFileAsScreenshotDataUrl(file: Blob): Promise<{
  dataUrl: string;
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
    ctx.drawImage(img, 0, 0, outW, outH);
    const dataUrl = encodeCanvasWithinBudget(canvas);
    if (!dataUrl) return null;
    return { dataUrl, width: outW, height: outH };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export function storeErrorFeedbackCapture(options: {
  workspaceSlug: string;
  screenshotDataUrl?: string | null;
  errorText?: string;
  failureCode?: string;
  agentName?: string;
  sessionTitle?: string;
  cropRegion?: ViewportRect;
}): void {
  if (typeof window === "undefined") return;
  const capturedAt = new Date().toISOString();
  const path = `${window.location.pathname}${window.location.search}`;
  const payload: ErrorFeedbackCapture = {
    screenshotDataUrl: options.screenshotDataUrl ?? "",
    errorText: (options.errorText ?? "").slice(0, 2000),
    ...(options.failureCode ? { failureCode: options.failureCode } : {}),
    ...(options.agentName ? { agentName: options.agentName } : {}),
    ...(options.sessionTitle ? { sessionTitle: options.sessionTitle } : {}),
    ...(options.cropRegion ? { cropRegion: options.cropRegion } : {}),
    path,
    capturedAt,
  };
  try {
    window.sessionStorage.setItem(
      captureStorageKey(options.workspaceSlug),
      JSON.stringify(payload),
    );
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export async function captureAndStoreErrorFeedback(options: {
  workspaceSlug: string;
  errorText: string;
  failureCode?: string;
  agentName?: string;
  sessionTitle?: string;
  region?: ViewportRect;
}): Promise<string | null> {
  const snapshot = await captureViewportSnapshot();
  let screenshotDataUrl: string | null = null;
  let cropRegion: ViewportRect | undefined;
  if (snapshot) {
    if (options.region) {
      cropRegion = clampViewportRect(
        options.region,
        snapshot.width,
        snapshot.height,
      );
      screenshotDataUrl = await cropImageDataUrl(
        snapshot.fullDataUrl,
        cropRegion,
        { width: snapshot.width, height: snapshot.height },
      );
    } else {
      screenshotDataUrl = snapshot.fullDataUrl;
    }
    setLastFeedbackSourceSnapshot({
      workspaceSlug: options.workspaceSlug,
      fullDataUrl: snapshot.fullDataUrl,
      width: snapshot.width,
      height: snapshot.height,
      region: cropRegion,
      capturedAt: Date.now(),
    });
  }
  storeErrorFeedbackCapture({
    workspaceSlug: options.workspaceSlug,
    screenshotDataUrl,
    errorText: options.errorText,
    failureCode: options.failureCode,
    agentName: options.agentName,
    sessionTitle: options.sessionTitle,
    cropRegion,
  });
  return screenshotDataUrl;
}

export function consumeStoredErrorFeedbackCapture(
  workspaceSlug: string,
): ErrorFeedbackCapture | null {
  if (typeof window === "undefined") return null;
  const key = captureStorageKey(workspaceSlug);
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    window.sessionStorage.removeItem(key);
    const parsed = JSON.parse(raw) as Partial<ErrorFeedbackCapture>;
    if (!parsed || typeof parsed !== "object") return null;
    const capturedAtMs =
      typeof parsed.capturedAt === "string"
        ? Date.parse(parsed.capturedAt)
        : Number.NaN;
    if (
      Number.isFinite(capturedAtMs) &&
      Date.now() - capturedAtMs > MAX_CAPTURE_AGE_MS
    ) {
      return null;
    }
    return {
      screenshotDataUrl:
        typeof parsed.screenshotDataUrl === "string"
          ? parsed.screenshotDataUrl
          : "",
      errorText: typeof parsed.errorText === "string" ? parsed.errorText : "",
      failureCode:
        typeof parsed.failureCode === "string" ? parsed.failureCode : undefined,
      agentName:
        typeof parsed.agentName === "string" ? parsed.agentName : undefined,
      sessionTitle:
        typeof parsed.sessionTitle === "string"
          ? parsed.sessionTitle
          : undefined,
      cropRegion:
        parsed.cropRegion &&
        typeof parsed.cropRegion === "object" &&
        typeof parsed.cropRegion.x === "number" &&
        typeof parsed.cropRegion.y === "number" &&
        typeof parsed.cropRegion.width === "number" &&
        typeof parsed.cropRegion.height === "number"
          ? parsed.cropRegion
          : undefined,
      path: typeof parsed.path === "string" ? parsed.path : "",
      capturedAt:
        typeof parsed.capturedAt === "string"
          ? parsed.capturedAt
          : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}
