// Shared dual-clock (idle + max ceiling) watchdog for MCP bridges and transports.
// Progress notifications refresh the idle clock without extending the hard ceiling.

export function createDualClockWatchdog(
  idleTimeoutMs,
  maxTimeoutMs,
  options = {},
) {
  const label = options.label || "operation";
  const unrefTimers = options.unref === true;
  const createError =
    typeof options.createError === "function"
      ? options.createError
      : (kind, ms) =>
          Object.assign(
            new Error(
              kind === "idle"
                ? `${label} idle timeout after ${ms}ms without progress`
                : `${label} maximum timeout after ${ms}ms`,
            ),
            {
              code: kind === "idle" ? "MCP_IDLE_TIMEOUT" : "MCP_MAX_TIMEOUT",
            },
          );

  const controller = new AbortController();
  let done = false;
  let failure = null;
  let idleTimer = null;
  let maxTimer = null;
  const failureListeners = new Set();
  let rejectAborted;
  const aborted = new Promise((_resolve, reject) => {
    rejectAborted = reject;
  });
  // Keep rejected promise observed in case a timer fires between awaits.
  void aborted.catch(() => {});

  const hasIdle =
    typeof idleTimeoutMs === "number" &&
    Number.isFinite(idleTimeoutMs) &&
    idleTimeoutMs > 0;
  const hasMax =
    typeof maxTimeoutMs === "number" &&
    Number.isFinite(maxTimeoutMs) &&
    maxTimeoutMs > 0;

  const clearTimers = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (maxTimer) {
      clearTimeout(maxTimer);
      maxTimer = null;
    }
  };

  const fail = (error) => {
    if (done) return false;
    done = true;
    failure = error;
    clearTimers();
    if (!controller.signal.aborted) {
      controller.abort(error);
    }
    for (const listener of failureListeners) {
      try {
        listener(error);
      } catch {
        // Ignore listener errors during teardown.
      }
    }
    failureListeners.clear();
    if (typeof options.onTimeout === "function" && error?.isWatchdogTimeout) {
      try {
        options.onTimeout(error);
      } catch {
        // Ignore callback errors during teardown.
      }
    }
    rejectAborted(error);
    return true;
  };

  const scheduleIdle = () => {
    if (done || !hasIdle) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      const error = createError("idle", idleTimeoutMs, label);
      if (error && typeof error === "object") {
        error.isWatchdogTimeout = true;
        error.timeoutKind = "idle";
      }
      fail(error);
    }, idleTimeoutMs);
    if (unrefTimers) idleTimer.unref?.();
  };

  if (hasMax) {
    maxTimer = setTimeout(() => {
      const error = createError("max", maxTimeoutMs, label);
      if (error && typeof error === "object") {
        error.isWatchdogTimeout = true;
        error.timeoutKind = "max";
      }
      fail(error);
    }, maxTimeoutMs);
    if (unrefTimers) maxTimer.unref?.();
  }
  scheduleIdle();

  return {
    signal: controller.signal,
    get isDone() {
      return done;
    },
    progress() {
      if (done) return false;
      scheduleIdle();
      return true;
    },
    fail,
    abort(message) {
      return fail(new Error(message || `${label} cancelled`));
    },
    complete() {
      if (done) return;
      done = true;
      clearTimers();
      failureListeners.clear();
    },
    race(promise) {
      return Promise.race([promise, aborted]);
    },
    onFailure(listener) {
      if (failure) {
        queueMicrotask(() => listener(failure));
        return () => {};
      }
      failureListeners.add(listener);
      return () => failureListeners.delete(listener);
    },
  };
}
