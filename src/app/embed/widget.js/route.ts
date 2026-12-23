export const dynamic = "force-static";

const WIDGET_LOADER_SCRIPT = `(() => {
  const APP_PATTERN = /^tpw_[A-Za-z0-9_-]{24}$/;
  const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

  const script =
    document.currentScript ||
    document.querySelector("script[data-app]");
  if (!script) return;

  const appId = (script.getAttribute("data-app") || "").trim();
  if (!APP_PATTERN.test(appId)) return;

  let origin;
  try {
    origin = new URL(script.src, window.location.href).origin;
  } catch {
    return;
  }

  const positionAttr = script.getAttribute("data-position");
  const position = positionAttr === "bottom-left" ? "bottom-left" : "bottom-right";
  const themeAttr = script.getAttribute("data-theme");
  const theme = themeAttr === "light" || themeAttr === "dark" ? themeAttr : "auto";
  const accentAttr = (script.getAttribute("data-accent") || "").trim();
  const accent = HEX_COLOR.test(accentAttr) ? accentAttr : "";
  const containerSelector = (script.getAttribute("data-container") || "").trim();
  const label = (script.getAttribute("data-label") || "Open chat").trim() || "Open chat";
  const openInitially = script.getAttribute("data-open") === "true";

  if (window.ToolPlaneWidget && typeof window.ToolPlaneWidget.destroy === "function") {
    try {
      window.ToolPlaneWidget.destroy();
    } catch {
      // Ignore stale cleanup failures.
    }
  }

  const isInline = Boolean(containerSelector);
  const query = new URLSearchParams();
  query.set("mode", isInline ? "inline" : "floating");
  if (theme !== "auto") query.set("theme", theme);
  if (accent) query.set("accent", accent);
  const iframeUrl = origin + "/embed/apps/" + encodeURIComponent(appId) + "?" + query.toString();

  const host = document.createElement("div");
  host.setAttribute("data-toolplane-widget", appId);
  const shadow = host.attachShadow({ mode: "open" });

  const sideProp = position === "bottom-left" ? "left" : "right";
  const accentBg = accent || "#111827";
  const style = document.createElement("style");
  style.textContent = \`
    :host { all: initial; }
    .tp-root {
      position: fixed;
      bottom: 20px;
      \${sideProp}: 20px;
      z-index: 2147483000;
      display: flex;
      flex-direction: column;
      align-items: \${position === "bottom-left" ? "flex-start" : "flex-end"};
      gap: 12px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .tp-root.tp-inline {
      position: relative;
      inset: auto;
      z-index: auto;
      width: 100%;
      height: 100%;
      min-height: 480px;
      display: block;
    }
    .tp-panel {
      width: min(400px, calc(100vw - 24px));
      height: min(640px, calc(100dvh - 104px));
      border-radius: 16px;
      overflow: hidden;
      border: 1px solid rgba(15, 23, 42, 0.14);
      box-shadow: 0 20px 50px rgba(15, 23, 42, 0.24);
      background: #ffffff;
      display: none;
    }
    .tp-panel.tp-open {
      display: block;
    }
    .tp-inline .tp-panel {
      display: block;
      width: 100%;
      height: 100%;
      min-height: 480px;
      box-shadow: none;
    }
    .tp-frame {
      width: 100%;
      height: 100%;
      border: 0;
      display: block;
      background: transparent;
    }
    .tp-launcher {
      width: 56px;
      height: 56px;
      border-radius: 9999px;
      border: 0;
      padding: 0;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: #ffffff;
      background: \${accentBg};
      box-shadow: 0 10px 28px rgba(15, 23, 42, 0.26);
      transition: transform 0.16s ease, opacity 0.16s ease;
    }
    .tp-launcher:hover { transform: scale(1.04); }
    .tp-launcher:active { transform: scale(0.96); }
    .tp-launcher:focus-visible {
      outline: 2px solid \${accentBg};
      outline-offset: 3px;
    }
    .tp-launcher svg {
      width: 24px;
      height: 24px;
    }
    @media (max-width: 480px) {
      .tp-root:not(.tp-inline) {
        bottom: 12px;
        \${sideProp}: 12px;
      }
      .tp-root:not(.tp-inline) .tp-panel {
        width: calc(100vw - 24px);
        height: min(76dvh, 640px);
      }
    }
  \`;
  shadow.appendChild(style);

  const root = document.createElement("div");
  root.className = isInline ? "tp-root tp-inline" : "tp-root";
  shadow.appendChild(root);

  const panel = document.createElement("div");
  panel.className = isInline ? "tp-panel tp-open" : "tp-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", label);
  root.appendChild(panel);

  let iframe = null;
  let opened = isInline;
  let launcher = null;

  const ensureFrame = () => {
    if (iframe) return iframe;
    iframe = document.createElement("iframe");
    iframe.className = "tp-frame";
    iframe.src = iframeUrl;
    iframe.title = label;
    iframe.setAttribute("allow", "clipboard-write");
    panel.appendChild(iframe);
    return iframe;
  };

  const chatIcon =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';
  const closeIcon =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

  const syncLauncher = () => {
    if (!launcher) return;
    launcher.innerHTML = opened ? closeIcon : chatIcon;
    launcher.setAttribute("aria-expanded", opened ? "true" : "false");
  };

  const open = () => {
    ensureFrame();
    opened = true;
    panel.classList.add("tp-open");
    syncLauncher();
  };

  const close = () => {
    if (isInline) return;
    opened = false;
    panel.classList.remove("tp-open");
    syncLauncher();
  };

  const toggle = () => {
    if (opened) close();
    else open();
  };

  if (!isInline) {
    launcher = document.createElement("button");
    launcher.type = "button";
    launcher.className = "tp-launcher";
    launcher.setAttribute("aria-label", label);
    launcher.addEventListener("click", toggle);
    syncLauncher();
    root.appendChild(launcher);
  }

  const onMessage = (event) => {
    if (event.origin !== origin) return;
    if (!iframe || event.source !== iframe.contentWindow) return;
    const data = event.data;
    if (!data || typeof data !== "object") return;
    if (data.type === "toolplane:widget:close") {
      close();
    } else if (data.type === "toolplane:widget:ready") {
      if (typeof data.title === "string" && data.title && launcher) {
        launcher.setAttribute("aria-label", data.title);
        panel.setAttribute("aria-label", data.title);
      }
      if (
        !accent &&
        typeof data.accentColor === "string" &&
        HEX_COLOR.test(data.accentColor) &&
        launcher
      ) {
        launcher.style.background = data.accentColor;
      }
    }
  };
  window.addEventListener("message", onMessage);

  const destroy = () => {
    window.removeEventListener("message", onMessage);
    host.remove();
    if (window.ToolPlaneWidget && window.ToolPlaneWidget.destroy === destroy) {
      delete window.ToolPlaneWidget;
    }
  };

  const mount = () => {
    if (isInline) {
      let target = null;
      try {
        target = document.querySelector(containerSelector);
      } catch {
        return;
      }
      if (!target) return;
      target.appendChild(host);
      ensureFrame();
      return;
    }
    if (document.body) {
      document.body.appendChild(host);
      if (openInitially) open();
    }
  };

  window.ToolPlaneWidget = { open, close, toggle, destroy };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount, { once: true });
  } else {
    mount();
  }
})();
`;

export function GET() {
  return new Response(WIDGET_LOADER_SCRIPT, {
    status: 200,
    headers: {
      "content-type": "application/javascript; charset=utf-8",
      "cross-origin-resource-policy": "cross-origin",
      "x-content-type-options": "nosniff",
      "cache-control": "public, max-age=300, stale-while-revalidate=3600",
    },
  });
}
