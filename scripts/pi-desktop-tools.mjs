import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

// Desktop tools for sandboxes built from the ToolPlane desktop image. The image
// sets TOOLPLANE_DESKTOP_DISPLAY; any other image gets no desktop tools.
const LEASE_PATH = "/tmp/.toolplane-desktop/user-control";
const MAX_TEXT = 12_000;
const MAX_ELEMENTS = 150;
const CDP_TIMEOUT_MS = 20_000;
// A tab whose renderer does not answer Page.enable is blocked, almost always by
// a dialog that opened while no tool connection was watching it.
const ATTACH_TIMEOUT_MS = 3_000;
const NAVIGATION_TIMEOUT_MS = 20_000;
const FILE_CHOOSER_WAIT_MS = 3_000;
const DOWNLOAD_WAIT_MS = 30_000;
const MAX_WAIT_MS = 30_000;
const MAX_UPLOAD_FILES = 20;
// Within the image passthrough bound in pi-sdk-session.mjs and live-output.ts.
const MAX_SCREENSHOT_BASE64 = 200_000;
const HANDBACK_POLL_MS = 1_000;
const HANDBACK_WAIT_MS = 10 * 60_000;
export const TAKEOVER_REASONS = [
  "captcha",
  "sso",
  "passkey",
  "qr",
  "payment_verification",
  "human_required",
];

const fail = (code, message) =>
  Object.assign(new Error(`${code}: ${message}`), { code });

function text(value) {
  const body = String(value);
  return {
    type: "text",
    text:
      body.length > MAX_TEXT
        ? `${body.slice(0, MAX_TEXT)}\n…[truncated]`
        : body,
  };
}

const delay = (ms, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

async function userControlsDesktop() {
  let expires = 0;
  try {
    expires = Number((await readFile(LEASE_PATH, "utf8")).trim());
  } catch {
    return false;
  }
  return Number.isFinite(expires) && expires > Date.now();
}

/**
 * The user took over the screen: pause until they hand it back (or their viewer
 * lease lapses), so the Agent resumes on its own instead of failing the action.
 */
async function waitForAgentControl(signal) {
  const deadline = Date.now() + HANDBACK_WAIT_MS;
  while (await userControlsDesktop()) {
    signal?.throwIfAborted();
    if (Date.now() >= deadline)
      throw fail(
        "DISPLAY_USER_CONTROLLED",
        "The user has kept control of the desktop for 10 minutes. Stop using the screen and tell the user what is left to do.",
      );
    await delay(HANDBACK_POLL_MS, signal);
  }
}

function coordinate(value, name) {
  if (!Number.isInteger(value) || value < 0 || value > 10_000)
    throw fail(
      "DESKTOP_INVALID_ARGUMENT",
      `${name} must be a non-negative integer.`,
    );
  return value;
}

function requiredText(value, name) {
  if (typeof value !== "string" || !value)
    throw fail("DESKTOP_INVALID_ARGUMENT", `${name} is required.`);
  return value;
}

// ---- browser: Chrome DevTools Protocol against the desktop Chromium --------

const SNAPSHOT_SCRIPT = String.raw`(() => {
  const max = ${MAX_ELEMENTS};
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const clean = (value, size) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, size);
  document.querySelectorAll('[data-toolplane-ref]').forEach((el) => el.removeAttribute('data-toolplane-ref'));
  const nodes = document.querySelectorAll('a[href],button,input:not([type=hidden]),textarea,select,[role=button],[role=link],[role=tab],[role=checkbox],[role=radio],[role=switch],[role=option],[role=menuitem],[role=combobox],[contenteditable=""],[contenteditable=true],summary');
  const elements = [];
  for (const el of nodes) {
    if (elements.length >= max) break;
    const fileInput = el.tagName === 'INPUT' && el.type === 'file';
    if (!visible(el) && !(fileInput && el.labels?.length)) continue;
    const ref = String(elements.length + 1);
    el.setAttribute('data-toolplane-ref', ref);
    const tag = el.tagName.toLowerCase();
    const field = tag === 'input' || tag === 'textarea' || tag === 'select';
    const buttonInput = tag === 'input' && ['submit', 'button', 'reset'].includes(el.type);
    const label = clean(el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.getAttribute('placeholder') || (buttonInput ? el.value : field ? '' : el.innerText) || el.getAttribute('title') || el.getAttribute('alt'), 120);
    const state = [];
    if (tag === 'select') {
      state.push('selected=' + JSON.stringify(clean([...el.selectedOptions].map((o) => o.text).join(', '), 80)));
      state.push('options=' + JSON.stringify([...el.options].slice(0, 30).map((o) => clean(o.text, 60))));
    } else if (el.type === 'checkbox' || el.type === 'radio') state.push(el.checked ? 'checked' : 'unchecked');
    else if (['checkbox', 'radio', 'switch'].includes(el.getAttribute('role'))) state.push(el.getAttribute('aria-checked') === 'true' ? 'checked' : 'unchecked');
    else if (el.type === 'password') { if (el.value) state.push('value=(filled)'); }
    else if (fileInput) { state.push(el.files?.length ? 'files=' + el.files.length : 'no file'); if (el.multiple) state.push('multiple'); }
    else if (field && !buttonInput && el.value) state.push('value=' + JSON.stringify(clean(el.value, 80)));
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') state.push('disabled');
    elements.push({ ref, tag, type: el.getAttribute('type') || el.getAttribute('role') || undefined, label, state: state.join(' '), href: tag === 'a' ? el.href.slice(0, 200) : undefined });
  }
  return JSON.stringify({ url: location.href, title: document.title, text: (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').slice(0, ${MAX_TEXT}), elements });
})()`;

const NAMED_KEYS = {
  Enter: { code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { code: "Tab", windowsVirtualKeyCode: 9 },
  Escape: { code: "Escape", windowsVirtualKeyCode: 27 },
  Backspace: { code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { code: "Delete", windowsVirtualKeyCode: 46 },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  ArrowUp: { code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowDown: { code: "ArrowDown", windowsVirtualKeyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowRight: { code: "ArrowRight", windowsVirtualKeyCode: 39 },
  Home: { code: "Home", windowsVirtualKeyCode: 36 },
  End: { code: "End", windowsVirtualKeyCode: 35 },
  PageDown: { code: "PageDown", windowsVirtualKeyCode: 34 },
  PageUp: { code: "PageUp", windowsVirtualKeyCode: 33 },
};
const MODIFIERS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

/** Parses `Enter`, `Shift+Tab` or `Control+a` into one CDP key event. */
function keyEvent(value) {
  const parts = requiredText(value, "key").split("+");
  const name = parts.pop();
  let modifiers = 0;
  for (const part of parts) {
    if (!MODIFIERS[part])
      throw fail("DESKTOP_INVALID_ARGUMENT", `Unsupported modifier ${part}.`);
    modifiers |= MODIFIERS[part];
  }
  const named = NAMED_KEYS[name];
  if (named) {
    const event = { key: name, ...named, modifiers };
    // A shortcut does not type the key's character.
    if (modifiers & ~MODIFIERS.Shift) delete event.text;
    return event;
  }
  if (!/^[A-Za-z0-9]$/.test(name ?? ""))
    throw fail(
      "DESKTOP_INVALID_ARGUMENT",
      `key must be one of ${Object.keys(NAMED_KEYS).join(", ")} or a letter/digit, optionally with modifiers (Control+a).`,
    );
  const upper = name.toUpperCase();
  return {
    key: name,
    code: /\d/.test(name) ? `Digit${name}` : `Key${upper}`,
    windowsVirtualKeyCode: upper.charCodeAt(0),
    modifiers,
    ...(modifiers & ~MODIFIERS.Shift ? {} : { text: name }),
  };
}

const elementExpression = (ref) =>
  `document.querySelector('[data-toolplane-ref="${ref}"]')`;

function checkedRef(ref) {
  if (!/^\d{1,4}$/.test(String(ref ?? "")))
    throw fail(
      "DESKTOP_INVALID_ARGUMENT",
      "ref must come from the latest snapshot.",
    );
  return String(ref);
}

/** The pending request was cut short by a JavaScript dialog the page opened. */
const dialogInterrupt = () =>
  fail("DESKTOP_DIALOG_OPEN", "A JavaScript dialog is open.");

/**
 * One CDP connection to a tab, kept for the tool's lifetime so dialogs,
 * file choosers and downloads raised by the page are observed.
 */
async function attach(target, downloadPath) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener(
      "error",
      () =>
        reject(fail("DESKTOP_BROWSER_UNAVAILABLE", "CDP connection failed.")),
      { once: true },
    );
  });
  let next = 0;
  const pending = new Map();
  const listeners = new Set();
  const page = {
    targetId: target.id,
    closed: false,
    dialog: null,
    downloads: new Map(),
    listen(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    send(method, params = {}, timeout = CDP_TIMEOUT_MS) {
      if (page.closed)
        return Promise.reject(
          fail("DESKTOP_BROWSER_FAILED", "CDP connection closed."),
        );
      if (page.dialog && method !== "Page.handleJavaScriptDialog")
        return Promise.reject(dialogInterrupt());
      return new Promise((resolve, reject) => {
        const id = ++next;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(fail("DESKTOP_BROWSER_TIMEOUT", `${method} timed out.`));
        }, timeout);
        pending.set(id, {
          method,
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    close() {
      socket.close();
    },
  };
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id) {
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error)
        waiter.reject(fail("DESKTOP_BROWSER_FAILED", message.error.message));
      else waiter.resolve(message.result);
      return;
    }
    const { method, params } = message;
    if (method === "Page.javascriptDialogOpening") {
      page.dialog = {
        type: params.type,
        message: String(params.message ?? "").slice(0, 1_000),
        defaultPrompt: String(params.defaultPrompt ?? "").slice(0, 200),
      };
      // The renderer is paused: nothing else on this tab can answer.
      for (const [id, waiter] of pending)
        if (waiter.method !== "Page.handleJavaScriptDialog") {
          pending.delete(id);
          waiter.reject(dialogInterrupt());
        }
    } else if (method === "Page.javascriptDialogClosed") page.dialog = null;
    else if (method === "Browser.downloadWillBegin")
      page.downloads.set(params.guid, {
        name: params.suggestedFilename,
        state: "inProgress",
      });
    else if (method === "Browser.downloadProgress") {
      const download = page.downloads.get(params.guid);
      if (download && params.state !== "inProgress") {
        download.state = params.state;
        download.path = params.filePath;
      }
    }
    for (const listener of listeners) listener(message);
  });
  socket.addEventListener("close", () => {
    page.closed = true;
    for (const waiter of pending.values())
      waiter.reject(fail("DESKTOP_BROWSER_FAILED", "CDP connection closed."));
    pending.clear();
  });
  try {
    await page.send("Page.enable", {}, ATTACH_TIMEOUT_MS);
    await page.send("Browser.setDownloadBehavior", {
      behavior: "allow",
      downloadPath,
      eventsEnabled: true,
    });
  } catch (error) {
    page.close();
    if (error?.code === "DESKTOP_BROWSER_TIMEOUT")
      throw fail(
        "DESKTOP_BROWSER_BLOCKED",
        "The current tab is not responding, usually because a dialog opened while no tool was watching. Use action close_tab to close it, or desktop_request_takeover so the user can dismiss it.",
      );
    throw error;
  }
  return page;
}

async function evaluate(page, expression) {
  const result = await page.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (result.exceptionDetails)
    throw fail(
      "DESKTOP_BROWSER_FAILED",
      result.exceptionDetails.exception?.description?.slice(0, 300) ??
        "Page script failed.",
    );
  return result.result?.value;
}

async function waitForLoad(page, signal) {
  const until = Date.now() + NAVIGATION_TIMEOUT_MS;
  while (Date.now() < until && !signal?.aborted) {
    await delay(250, signal);
    const state = await evaluate(page, "document.readyState").catch((error) => {
      if (error?.code === "DESKTOP_DIALOG_OPEN") throw error;
      return "";
    });
    if (state === "complete" || state === "interactive") return;
  }
}

// After an interaction, give a triggered navigation up to 1.5s to start before
// waiting for the document; interactions without navigation return quickly.
async function settle(page, signal) {
  const before = await evaluate(page, "location.href");
  const until = Date.now() + 1_500;
  while (Date.now() < until && !signal?.aborted) {
    await delay(150, signal);
    const state = await evaluate(
      page,
      "JSON.stringify([location.href, document.readyState])",
    ).catch((error) => {
      if (error?.code === "DESKTOP_DIALOG_OPEN") throw error;
      return null;
    });
    if (!state) continue;
    const [href, readyState] = JSON.parse(state);
    if (href !== before || readyState === "loading") break;
  }
  await waitForLoad(page, signal);
}

async function elementCenter(page, ref) {
  const value = await evaluate(
    page,
    `(() => { const el = ${elementExpression(checkedRef(ref))}; if (!el) return null; el.scrollIntoView({ block: 'center', inline: 'center' }); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
  );
  if (!value)
    throw fail(
      "DESKTOP_ELEMENT_NOT_FOUND",
      "Element ref not found; take a new snapshot.",
    );
  return value;
}

/** A snapshot ref, or x/y pixels in the latest screenshot. */
async function point(page, params, prefix = "") {
  const ref = params[prefix ? `${prefix}ref` : "ref"];
  if (ref !== undefined) return elementCenter(page, ref);
  const x = params[`${prefix}x`];
  const y = params[`${prefix}y`];
  if (x === undefined && y === undefined)
    throw fail(
      "DESKTOP_INVALID_ARGUMENT",
      `${prefix}ref or ${prefix}x and ${prefix}y is required.`,
    );
  return { x: coordinate(x, `${prefix}x`), y: coordinate(y, `${prefix}y`) };
}

const BUTTONS = ["left", "right", "middle"];

async function click(page, { x, y }, { button = "left", clicks = 1 } = {}) {
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  for (let count = 1; count <= clicks; count++)
    for (const type of ["mousePressed", "mouseReleased"])
      await page.send("Input.dispatchMouseEvent", {
        type,
        x,
        y,
        button,
        clickCount: count,
      });
}

async function drag(page, from, to) {
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...from });
  await page.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    ...from,
    button: "left",
    clickCount: 1,
  });
  for (let step = 1; step <= 10; step++)
    await page.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: from.x + ((to.x - from.x) * step) / 10,
      y: from.y + ((to.y - from.y) * step) / 10,
      button: "left",
      buttons: 1,
    });
  await page.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    ...to,
    button: "left",
    clickCount: 1,
  });
}

async function pressKey(page, value) {
  const event = keyEvent(value);
  await page.send("Input.dispatchKeyEvent", {
    ...event,
    type: event.text ? "keyDown" : "rawKeyDown",
  });
  await page.send("Input.dispatchKeyEvent", {
    ...event,
    type: "keyUp",
    text: undefined,
  });
}

async function screenshot(page) {
  for (const quality of [70, 55, 40]) {
    const shot = await page.send("Page.captureScreenshot", {
      format: "jpeg",
      quality,
    });
    if (shot.data.length <= MAX_SCREENSHOT_BASE64)
      return { type: "image", data: shot.data, mimeType: "image/jpeg" };
  }
  throw fail(
    "DESKTOP_SCREENSHOT_TOO_LARGE",
    "The screenshot is too large; use snapshot instead.",
  );
}

async function selectOption(page, ref, value) {
  const result = await evaluate(
    page,
    `(() => { const el = ${elementExpression(checkedRef(ref))}; if (!el) return null; if (el.tagName !== 'SELECT') return { error: 'not a select' }; const want = ${JSON.stringify(requiredText(value, "value"))}; const options = [...el.options]; const option = options.find((o) => o.value === want) || options.find((o) => o.text.trim() === want.trim()); if (!option) return { error: 'no option', options: options.slice(0, 50).map((o) => o.text.trim()) }; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, option.value); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return { selected: option.text.trim() }; })()`,
  );
  if (!result)
    throw fail(
      "DESKTOP_ELEMENT_NOT_FOUND",
      "Element ref not found; take a new snapshot.",
    );
  if (result.error === "not a select")
    throw fail(
      "DESKTOP_INVALID_ARGUMENT",
      "select works on <select> elements; click custom dropdowns instead.",
    );
  if (result.error)
    throw fail(
      "DESKTOP_INVALID_ARGUMENT",
      `No matching option. Options: ${JSON.stringify(result.options)}`,
    );
  return result.selected;
}

async function uploadFiles(paths, cwd) {
  if (
    !Array.isArray(paths) ||
    paths.length < 1 ||
    paths.length > MAX_UPLOAD_FILES
  )
    throw fail(
      "DESKTOP_INVALID_ARGUMENT",
      `paths must list 1-${MAX_UPLOAD_FILES} files.`,
    );
  const files = [];
  for (const path of paths) {
    const file = resolve(cwd, requiredText(path, "paths[]"));
    const info = await stat(file).catch(() => null);
    if (!info?.isFile())
      throw fail("DESKTOP_INVALID_ARGUMENT", `${path} is not a file.`);
    files.push(file);
  }
  return files;
}

/** Waits for the next matching CDP event, or resolves null after `timeout`. */
function nextEvent(page, method, timeout) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      stop();
      resolve(null);
    }, timeout);
    const stop = page.listen((message) => {
      if (message.method !== method) return;
      clearTimeout(timer);
      stop();
      resolve(message.params);
    });
  });
}

async function upload(page, ref, files) {
  const input = await evaluate(
    page,
    `(() => { const el = ${elementExpression(checkedRef(ref))}; if (!el) return null; return { file: el.tagName === 'INPUT' && el.type === 'file', multiple: Boolean(el.multiple) }; })()`,
  );
  if (!input)
    throw fail(
      "DESKTOP_ELEMENT_NOT_FOUND",
      "Element ref not found; take a new snapshot.",
    );
  const single = () =>
    fail("DESKTOP_INVALID_ARGUMENT", "This control accepts a single file.");
  if (input.file) {
    if (!input.multiple && files.length > 1) throw single();
    const { result } = await page.send("Runtime.evaluate", {
      expression: elementExpression(ref),
    });
    await page.send("DOM.setFileInputFiles", {
      files,
      objectId: result.objectId,
    });
    return;
  }
  // A button that opens the chooser: intercept it only for this call so the
  // user's own uploads during takeover still get the native dialog.
  await page.send("Page.setInterceptFileChooserDialog", { enabled: true });
  try {
    const opened = nextEvent(
      page,
      "Page.fileChooserOpened",
      FILE_CHOOSER_WAIT_MS,
    );
    await click(page, await elementCenter(page, ref));
    const chooser = await opened;
    if (!chooser?.backendNodeId)
      throw fail(
        "DESKTOP_INVALID_ARGUMENT",
        "The element did not open a file chooser.",
      );
    if (chooser.mode === "selectSingle" && files.length > 1) throw single();
    await page.send("DOM.setFileInputFiles", {
      files,
      backendNodeId: chooser.backendNodeId,
    });
  } finally {
    await page
      .send("Page.setInterceptFileChooserDialog", { enabled: false })
      .catch(() => {});
  }
}

function createBrowser(port, downloadPath) {
  let page = null;
  let currentId = null;
  const http = async (path, signal, method = "GET") => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(5_000)])
          : AbortSignal.timeout(5_000),
      });
      if (!response.ok) throw new Error(String(response.status));
      return response;
    } catch {
      throw fail(
        "DESKTOP_BROWSER_UNAVAILABLE",
        "Chromium is not reachable; it may still be starting. Retry shortly.",
      );
    }
  };
  const browser = {
    async tabs(signal) {
      const targets = await (await http("/json/list", signal)).json();
      return Array.isArray(targets)
        ? targets.filter(
            (target) => target.type === "page" && target.webSocketDebuggerUrl,
          )
        : [];
    },
    async page(signal) {
      if (page && !page.closed) return page;
      const tabs = await browser.tabs(signal);
      const target = tabs.find((tab) => tab.id === currentId) ?? tabs[0];
      if (!target)
        throw fail("DESKTOP_BROWSER_UNAVAILABLE", "No Chromium tab is open.");
      await mkdir(downloadPath, { recursive: true });
      // Remember a tab that fails to attach so close_tab can still target it.
      currentId = target.id;
      page = await attach(target, downloadPath);
      return page;
    },
    /** Controls `target` and brings it to the front of the visible window. */
    async switchTo(target, signal) {
      page?.close();
      page = null;
      currentId = target.id;
      await http(`/json/activate/${target.id}`, signal);
      return browser.page(signal);
    },
    async close(target, signal) {
      // Closing Chromium's last tab would quit the browser; keep a blank one.
      if ((await browser.tabs(signal)).length === 1)
        await http("/json/new?about:blank", signal, "PUT");
      await http(`/json/close/${target.id}`, signal);
      if (target.id === currentId) {
        page?.close();
        page = null;
        currentId = null;
      }
    },
    get currentId() {
      return currentId;
    },
  };
  return browser;
}

async function waitForDownloads(page, since, signal) {
  const until = Date.now() + DOWNLOAD_WAIT_MS;
  const started = () =>
    [...page.downloads.entries()].filter(([guid]) => !since.has(guid));
  while (
    started().some(([, download]) => download.state === "inProgress") &&
    Date.now() < until &&
    !signal?.aborted
  )
    await delay(250, signal);
  return started().map(([, download]) => download);
}

function createBrowserTool(env) {
  const browser = createBrowser(env.cdpPort, join(env.cwd, "downloads"));
  return {
    name: "browser",
    label: "Browser",
    description: `Control the Chromium browser on the session sandbox desktop (the user can watch and take over the same window). To search the web or read a public page, prefer web_search and web_fetch when they are available; use this browser for interaction, signed-in pages, or pages that only render with JavaScript. Actions: navigate (url); snapshot (page text plus numbered interactive elements with their state); click (ref, or x and y from the latest screenshot; optional button, clicks); hover (ref or x, y); drag (ref or x, y → to_ref or to_x, to_y); type (optional ref, text, optional submit); select (ref of a <select>, value or option text); upload (ref of a file input or the button that opens a file chooser, paths relative to the session workspace); press (key: ${Object.keys(NAMED_KEYS).join(", ")} or a letter/digit, with optional Control/Shift/Alt/Meta modifiers, e.g. "Shift+Tab", "Control+a"); scroll (direction, amount); wait (seconds, or text to appear); dialog (accept, optional text) to answer an alert/confirm/prompt; back; forward; reload; screenshot; tabs; switch_tab (tab); close_tab (optional tab). Element refs come from the latest snapshot and change after navigation; use x/y only for things a snapshot cannot reach, such as canvas. Downloads are saved to downloads/ in the session workspace. New tabs opened by the page are followed automatically. This tool only controls the session sandbox browser, never an attached computer. While the user has taken over the screen, actions wait until they hand it back; take a fresh snapshot afterwards because the page may have changed. Sign-in pages, CAPTCHAs, passkeys, QR codes and payment verification need the user: call desktop_request_takeover instead of guessing credentials.`,
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "navigate",
            "snapshot",
            "click",
            "hover",
            "drag",
            "type",
            "select",
            "upload",
            "press",
            "scroll",
            "wait",
            "dialog",
            "back",
            "forward",
            "reload",
            "screenshot",
            "tabs",
            "switch_tab",
            "close_tab",
          ],
        },
        url: { type: "string", maxLength: 4000 },
        ref: { type: "string", maxLength: 8 },
        x: { type: "integer", minimum: 0 },
        y: { type: "integer", minimum: 0 },
        to_ref: { type: "string", maxLength: 8 },
        to_x: { type: "integer", minimum: 0 },
        to_y: { type: "integer", minimum: 0 },
        button: { type: "string", enum: BUTTONS },
        clicks: { type: "integer", minimum: 1, maximum: 2 },
        text: { type: "string", maxLength: 8000 },
        submit: { type: "boolean" },
        value: { type: "string", maxLength: 1000 },
        paths: {
          type: "array",
          items: { type: "string", maxLength: 4000 },
          minItems: 1,
          maxItems: MAX_UPLOAD_FILES,
        },
        key: { type: "string", maxLength: 40 },
        direction: { type: "string", enum: ["up", "down"] },
        amount: { type: "integer", minimum: 1, maximum: 20 },
        seconds: { type: "number", minimum: 0, maximum: 30 },
        accept: { type: "boolean" },
        tab: { type: "integer", minimum: 1 },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal) {
      await waitForAgentControl(signal);
      const action = params?.action;
      const done = (content, details = {}) => ({
        content: [text(content)],
        details: { action, ...details },
      });
      const listTabs = async () => {
        const tabs = await browser.tabs(signal);
        return done(
          tabs
            .map(
              (tab, index) =>
                `[${index + 1}]${tab.id === browser.currentId ? " (current)" : ""} ${tab.title || "(untitled)"} — ${tab.url}`,
            )
            .join("\n") || "No tabs are open.",
          { tabs: tabs.length },
        );
      };
      const tabAt = async (number) => {
        const tabs = await browser.tabs(signal);
        const tab =
          number === undefined
            ? tabs.find((entry) => entry.id === browser.currentId)
            : tabs[number - 1];
        if (!tab)
          throw fail(
            "DESKTOP_INVALID_ARGUMENT",
            "No such tab; list them with action tabs.",
          );
        return tab;
      };
      if (action === "tabs") return listTabs();
      if (action === "switch_tab") {
        if (!Number.isInteger(params.tab))
          throw fail("DESKTOP_INVALID_ARGUMENT", "tab is required.");
        await browser.switchTo(await tabAt(params.tab), signal);
        return listTabs();
      }
      if (action === "close_tab") {
        await browser.close(await tabAt(params.tab), signal);
        return listTabs();
      }
      const page = await browser.page(signal);
      const dialogText = () =>
        `${page.dialog.type === "alert" ? "An" : "A"} ${page.dialog.type} dialog is open: ${JSON.stringify(page.dialog.message)}${page.dialog.type === "prompt" ? ` (default ${JSON.stringify(page.dialog.defaultPrompt)})` : ""}. The page is paused until you answer it with action dialog (accept true/false${page.dialog.type === "prompt" ? ", text" : ""}).`;
      if (action === "dialog") {
        if (!page.dialog)
          throw fail("DESKTOP_INVALID_ARGUMENT", "No dialog is open.");
        if (typeof params.accept !== "boolean")
          throw fail("DESKTOP_INVALID_ARGUMENT", "accept is required.");
        const { type } = page.dialog;
        await page.send("Page.handleJavaScriptDialog", {
          accept: params.accept,
          ...(typeof params.text === "string"
            ? { promptText: params.text }
            : {}),
        });
        page.dialog = null;
        await settle(page, signal).catch((error) => {
          if (error?.code !== "DESKTOP_DIALOG_OPEN") throw error;
        });
        if (page.dialog)
          return done(dialogText(), { dialog: page.dialog.type });
        return done(
          `${params.accept ? "Accepted" : "Dismissed"} the ${type} dialog.`,
        );
      }
      if (page.dialog) return done(dialogText(), { dialog: page.dialog.type });
      const tabsBefore = new Set(
        (await browser.tabs(signal)).map((tab) => tab.id),
      );
      const downloadsBefore = new Set(page.downloads.keys());
      // Reports where the page is after an interaction: a dialog, a newly
      // opened tab, finished downloads, then the URL and title.
      const outcome = async (summary = `${action} done.`) => {
        const lines = [summary];
        if (page.dialog) {
          lines.push(dialogText());
          return done(lines.join("\n"), { dialog: page.dialog.type });
        }
        let current = page;
        const opened = (await browser.tabs(signal)).find(
          (tab) => !tabsBefore.has(tab.id),
        );
        if (opened) {
          current = await browser.switchTo(opened, signal);
          await waitForLoad(current, signal);
          lines.push("The page opened a new tab; now controlling it.");
        }
        for (const download of await waitForDownloads(
          page,
          downloadsBefore,
          signal,
        ))
          lines.push(
            download.state === "completed"
              ? `Downloaded ${download.path ?? download.name}.`
              : `Download of ${download.name} ${download.state === "canceled" ? "was canceled" : "is still in progress"}.`,
          );
        const { url, title } = JSON.parse(
          await evaluate(
            current,
            "JSON.stringify({ url: location.href, title: document.title })",
          ),
        );
        lines.push(`URL: ${url}`, `Title: ${title}`);
        return done(lines.join("\n"), { url, title });
      };
      const snapshot = async () => {
        const value = JSON.parse(await evaluate(page, SNAPSHOT_SCRIPT));
        return done(
          [
            `URL: ${value.url}`,
            `Title: ${value.title}`,
            "",
            value.text,
            "",
            "Interactive elements:",
            ...value.elements.map(
              (element) =>
                `[${element.ref}] ${element.tag}${element.type ? `(${element.type})` : ""} ${element.label}${element.state ? ` {${element.state}}` : ""}${element.href ? ` → ${element.href}` : ""}`,
            ),
          ].join("\n"),
          { url: value.url, title: value.title },
        );
      };
      try {
        if (action === "navigate") {
          let url;
          try {
            url = new URL(requiredText(params.url, "url"));
          } catch {
            throw fail("DESKTOP_INVALID_ARGUMENT", "url must be absolute.");
          }
          if (!["http:", "https:"].includes(url.protocol))
            throw fail(
              "DESKTOP_INVALID_ARGUMENT",
              "Only http(s) URLs are allowed.",
            );
          const result = await page.send("Page.navigate", { url: url.href });
          if (result.errorText)
            throw fail("DESKTOP_NAVIGATION_FAILED", result.errorText);
          await waitForLoad(page, signal);
          return await snapshot();
        }
        if (action === "snapshot") return await snapshot();
        if (action === "screenshot")
          return {
            content: [await screenshot(page)],
            details: { action },
          };
        if (action === "click") {
          if (params.button !== undefined && !BUTTONS.includes(params.button))
            throw fail("DESKTOP_INVALID_ARGUMENT", "Unsupported button.");
          await click(page, await point(page, params), {
            button: params.button,
            clicks: params.clicks === 2 ? 2 : 1,
          });
          await settle(page, signal);
          return await outcome();
        }
        if (action === "hover") {
          const { x, y } = await point(page, params);
          await page.send("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x,
            y,
          });
          await delay(300, signal);
          return await outcome();
        }
        if (action === "drag") {
          const from = await point(page, params);
          await drag(page, from, await point(page, params, "to_"));
          await settle(page, signal);
          return await outcome();
        }
        if (action === "type") {
          if (params.ref !== undefined) {
            await elementCenter(page, params.ref);
            await evaluate(
              page,
              `(() => { const el = ${elementExpression(params.ref)}; el.focus(); if ('select' in el && typeof el.select === 'function') el.select(); else if (el.isContentEditable) document.execCommand('selectAll'); })()`,
            );
          }
          await page.send("Input.insertText", {
            text: requiredText(params.text, "text"),
          });
          if (params.submit) {
            await pressKey(page, "Enter");
            await settle(page, signal);
          }
          return await outcome();
        }
        if (action === "select") {
          const selected = await selectOption(page, params.ref, params.value);
          await settle(page, signal);
          return await outcome(`Selected ${JSON.stringify(selected)}.`);
        }
        if (action === "upload") {
          const files = await uploadFiles(params.paths, env.cwd);
          await upload(page, params.ref, files);
          await settle(page, signal);
          return await outcome(`Attached ${files.length} file(s).`);
        }
        if (action === "press") {
          await pressKey(page, params.key);
          await settle(page, signal);
          return await outcome();
        }
        if (action === "scroll") {
          const amount = Math.min(Math.max(Number(params.amount) || 1, 1), 20);
          const sign = params.direction === "up" ? -1 : 1;
          await evaluate(
            page,
            `window.scrollBy(0, ${sign * amount} * Math.round(window.innerHeight * 0.8))`,
          );
          return await outcome();
        }
        if (action === "wait") {
          if (typeof params.text === "string" && params.text) {
            const until =
              Date.now() +
              Math.min((Number(params.seconds) || 10) * 1_000, MAX_WAIT_MS);
            const needle = JSON.stringify(params.text);
            while (
              !(await evaluate(
                page,
                `(document.body?.innerText || '').includes(${needle})`,
              ))
            ) {
              if (Date.now() >= until || signal?.aborted)
                return await outcome(`Text ${needle} did not appear in time.`);
              await delay(500, signal);
            }
            return await outcome(`Text ${needle} appeared.`);
          }
          await delay(
            Math.min((Number(params.seconds) || 1) * 1_000, MAX_WAIT_MS),
            signal,
          );
          return await outcome();
        }
        if (action === "back" || action === "forward") {
          await evaluate(page, `history.${action}()`);
          await settle(page, signal);
          return await outcome();
        }
        if (action === "reload") {
          await page.send("Page.reload");
          await settle(page, signal);
          return await outcome();
        }
        throw fail("DESKTOP_INVALID_ARGUMENT", "Unknown action.");
      } catch (error) {
        // The page raised a dialog mid-action: that is the action's result.
        if (error?.code === "DESKTOP_DIALOG_OPEN" && page.dialog)
          return await outcome();
        throw error;
      }
    },
  };
}

// ---- takeover: blocking native UI dialog -----------------------------------

function createTakeoverTool(requestTakeover) {
  return {
    name: "desktop_request_takeover",
    label: "Request takeover",
    description: `Hand the desktop to the user for a step only a human can do (${TAKEOVER_REASONS.join(", ")}), then wait until they finish or decline. Never ask for passwords, codes or secrets in chat; leave the page ready, call this tool, and verify the result with a fresh snapshot afterwards.`,
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string", enum: TAKEOVER_REASONS },
        message: {
          type: "string",
          minLength: 1,
          maxLength: 500,
          description:
            "What the user should do on the screen, in the user's language.",
        },
      },
      required: ["reason", "message"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params, signal) {
      if (!TAKEOVER_REASONS.includes(params?.reason))
        throw fail("DESKTOP_INVALID_ARGUMENT", "Unsupported takeover reason.");
      const message = requiredText(params.message, "message").slice(0, 500);
      const outcome = await requestTakeover({
        reason: params.reason,
        message,
        signal,
      });
      // The user's answer is the hand-back; the viewer drops its lease right after.
      if (outcome === "completed") await rm(LEASE_PATH, { force: true });
      const content = {
        completed:
          "The user finished the step and handed the desktop back. Take a fresh snapshot before continuing.",
        declined:
          "The user declined the takeover. Do not retry the blocked step automatically; explain what is needed in your reply.",
        unavailable:
          "Takeover is not available in this conversation entry. Explain in your reply what the user must do on the desktop.",
      }[outcome];
      return { content: [text(content)], details: { outcome } };
    },
  };
}

export function createDesktopTools({
  requestTakeover,
  cwd = process.cwd(),
  env = process.env,
} = {}) {
  const display = env.TOOLPLANE_DESKTOP_DISPLAY;
  if (!display || !/^:\d{1,3}$/.test(display)) return [];
  const cdpPort = Number(env.TOOLPLANE_DESKTOP_CDP_PORT || 9222);
  if (!Number.isInteger(cdpPort) || cdpPort < 1 || cdpPort > 65535) return [];
  return [
    createBrowserTool({ cdpPort, cwd }),
    createTakeoverTool(requestTakeover),
  ];
}
