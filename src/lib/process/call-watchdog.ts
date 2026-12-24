export type CallWatchdogTimeoutReason = "idle" | "max";

export type CallWatchdogOptions = {
  idleTimeoutMs: number;
  maxTimeoutMs: number;
  signal?: AbortSignal;
  label?: string;
  onTimeout?: (reason: CallWatchdogTimeoutReason) => void;
};

export type CallWatchdog = {
  readonly signal: AbortSignal;
  readonly timedOut: CallWatchdogTimeoutReason | null;
  readonly isDone: boolean;
  progress(): boolean;
  complete(): void;
  abort(reason?: unknown): void;
};

export class CallWatchdogTimeoutError extends Error {
  readonly kind: CallWatchdogTimeoutReason;
  constructor(kind: CallWatchdogTimeoutReason, ms: number, label = "call") {
    super(
      kind === "idle"
        ? `${label} idle timeout after ${ms}ms without progress`
        : `${label} maximum timeout after ${ms}ms`,
    );
    this.name = "CallWatchdogTimeoutError";
    this.kind = kind;
  }
}

export function createCallWatchdog(options: CallWatchdogOptions): CallWatchdog {
  const controller = new AbortController();
  const label = options.label ?? "MCP call";
  const hasIdle =
    Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs > 0;
  const hasMax =
    Number.isFinite(options.maxTimeoutMs) && options.maxTimeoutMs > 0;

  let done = false;
  let timedOut: CallWatchdogTimeoutReason | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;

  const cleanup = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (maxTimer) {
      clearTimeout(maxTimer);
      maxTimer = null;
    }
    options.signal?.removeEventListener("abort", onParentAbort);
  };

  const triggerTimeout = (kind: CallWatchdogTimeoutReason, ms: number) => {
    if (done) return;
    done = true;
    timedOut = kind;
    cleanup();
    const error = new CallWatchdogTimeoutError(kind, ms, label);
    controller.abort(error);
    options.onTimeout?.(kind);
  };

  const scheduleIdle = () => {
    if (done || !hasIdle) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      triggerTimeout("idle", options.idleTimeoutMs);
    }, options.idleTimeoutMs);
    idleTimer.unref?.();
  };

  const onParentAbort = () => {
    if (done) return;
    done = true;
    cleanup();
    controller.abort(options.signal?.reason);
  };

  if (options.signal) {
    if (options.signal.aborted) {
      done = true;
      controller.abort(options.signal.reason);
      return {
        signal: controller.signal,
        get timedOut() {
          return timedOut;
        },
        get isDone() {
          return done;
        },
        progress: () => false,
        complete: () => {},
        abort: () => {},
      };
    }
    options.signal.addEventListener("abort", onParentAbort, { once: true });
  }

  if (hasMax) {
    maxTimer = setTimeout(() => {
      triggerTimeout("max", options.maxTimeoutMs);
    }, options.maxTimeoutMs);
    maxTimer.unref?.();
  }
  scheduleIdle();

  return {
    signal: controller.signal,
    get timedOut() {
      return timedOut;
    },
    get isDone() {
      return done;
    },
    progress() {
      if (done) return false;
      scheduleIdle();
      return true;
    },
    complete() {
      if (done) return;
      done = true;
      cleanup();
    },
    abort(reason?: unknown) {
      if (done) return;
      done = true;
      cleanup();
      controller.abort(reason);
    },
  };
}

export type McpProgressParams = {
  progressToken?: string | number;
  progress?: number;
  total?: number;
  message?: string;
};

export function extractMcpProgressNotification(
  message: unknown,
): McpProgressParams | null {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return null;
  }
  const record = message as Record<string, unknown>;
  if (record.method !== "notifications/progress") return null;
  const params =
    record.params &&
    typeof record.params === "object" &&
    !Array.isArray(record.params)
      ? (record.params as Record<string, unknown>)
      : {};
  const progressToken =
    typeof params.progressToken === "string" ||
    typeof params.progressToken === "number"
      ? params.progressToken
      : undefined;
  const progress =
    typeof params.progress === "number" && Number.isFinite(params.progress)
      ? params.progress
      : undefined;
  const total =
    typeof params.total === "number" && Number.isFinite(params.total)
      ? params.total
      : undefined;
  const progressMessage =
    typeof params.message === "string" ? params.message : undefined;
  return {
    ...(progressToken !== undefined ? { progressToken } : {}),
    ...(progress !== undefined ? { progress } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(progressMessage !== undefined ? { message: progressMessage } : {}),
  };
}

export async function consumeMcpSseStream(
  body: ReadableStream<Uint8Array>,
  options: {
    maxBytes?: number;
    onBytes?: (bytes: number) => void;
    onMessage: (message: unknown) => void | Promise<void>;
    onTooLarge?: () => Error;
  },
): Promise<void> {
  const byteLimit = options.maxBytes ?? Number.POSITIVE_INFINITY;
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  let dataLines: string[] = [];
  let frameSize = 0;
  let received = 0;

  const flushFrame = async () => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join("\n");
    dataLines = [];
    frameSize = 0;
    if (!payload) return;
    const parsed = JSON.parse(payload) as unknown;
    await options.onMessage(parsed);
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > byteLimit) {
        await reader
          .cancel("MCP response byte limit exceeded")
          .catch(() => undefined);
        throw options.onTooLarge
          ? options.onTooLarge()
          : new Error("MCP response exceeded byte limit");
      }
      buffer += decoder.decode(value, { stream: true });
      let start = 0;
      for (
        let end = buffer.indexOf("\n");
        end >= 0;
        end = buffer.indexOf("\n", start)
      ) {
        const line = buffer.slice(
          start,
          end > start && buffer[end - 1] === "\r" ? end - 1 : end,
        );
        start = end + 1;
        frameSize += line.length;
        if (frameSize > 16_777_216) {
          throw options.onTooLarge
            ? options.onTooLarge()
            : new Error("MCP_FRAME_TOO_LARGE");
        }
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        } else if (line === "") {
          await flushFrame();
        }
      }
      buffer = buffer.slice(start);
      if (buffer.length + frameSize > 16_777_216) {
        throw options.onTooLarge
          ? options.onTooLarge()
          : new Error("MCP_FRAME_TOO_LARGE");
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const rawLine of buffer.split(/\r?\n/)) {
        if (rawLine.startsWith("data:")) {
          dataLines.push(rawLine.slice(5).trimStart());
        } else if (rawLine === "") {
          await flushFrame();
        }
      }
    }
    await flushFrame();
    options.onBytes?.(received);
  } finally {
    reader.releaseLock();
  }
}
