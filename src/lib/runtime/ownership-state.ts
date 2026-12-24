import { AsyncLocalStorage } from "node:async_hooks";
import { getProcessRole, isWebOnlyRole, type ProcessRole } from "./role";

export type OwnerStatus =
  | "idle"
  | "acquiring"
  | "recovering"
  | "ready"
  | "draining"
  | "blocked"
  | "lost"
  | "stopped";

export class RuntimeUnavailableError extends Error {
  constructor() {
    super("Runtime owner is not ready. Retry after recovery.");
  }
}

export class RuntimeOwnershipState {
  status: OwnerStatus = "idle";
  pending = 0;
  uncertain = false;
  readonly uncertainReasons = new Set<string>();
  readonly abort = new AbortController();
  readonly maintenance = new AsyncLocalStorage<boolean>();
  canOperate(stop = false) {
    return (
      this.status === "ready" ||
      (this.maintenance.getStore() === true &&
        (this.status === "recovering" || (stop && this.status === "draining")))
    );
  }
  assert(stop = false) {
    if (!this.canOperate(stop)) throw new RuntimeUnavailableError();
  }
  ready() {
    if (this.status !== "recovering") throw new RuntimeUnavailableError();
    this.status = "ready";
  }
  lose() {
    this.status = "lost";
    this.uncertain = true;
    this.abort.abort();
  }
  enter(stop = false): () => void {
    this.assert(stop);
    this.pending++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.pending--;
      }
    };
  }
  async run<T>(operation: () => Promise<T>, stop = false): Promise<T> {
    this.assert(stop);
    this.pending++;
    try {
      return await operation();
    } finally {
      this.pending--;
    }
  }
  async drain(timeoutMs: number): Promise<boolean> {
    const until = Date.now() + timeoutMs;
    while (this.pending && Date.now() < until)
      await new Promise((resolve) => setTimeout(resolve, 20));
    if (this.pending) {
      this.uncertain = true;
      this.abort.abort();
    }
    return this.pending === 0 && !this.uncertain;
  }
}

export type WebRuntimeAvailabilitySnapshot = {
  ready: boolean;
  checkedAt: number;
  nodeId?: string | null;
  endpointUrl?: string | null;
};

const WEB_RUNTIME_CACHE_TTL_MS = 2_000;

const globals = globalThis as typeof globalThis & {
  __toolplaneRuntimeOwnership?: RuntimeOwnershipState;
  __toolplaneWebRuntimeCache?: WebRuntimeAvailabilitySnapshot;
  __toolplaneWebRuntimeRefresh?: Promise<WebRuntimeAvailabilitySnapshot>;
  __toolplaneWebRuntimeProbe?: () => Promise<WebRuntimeAvailabilitySnapshot>;
  __toolplaneWebRuntimeWarmupStarted?: boolean;
};
globals.__toolplaneRuntimeOwnership ??= new RuntimeOwnershipState();
export const ownership = globals.__toolplaneRuntimeOwnership;

// Unit/integration fixtures do not boot Next. Ownership tests instantiate the
// state machine (or set TOOLPLANE_TEST_RUNTIME_OWNER=1) to exercise real gates.
function fixture() {
  return (
    process.env.NODE_ENV === "test" &&
    process.env.VITEST === "true" &&
    process.env.TOOLPLANE_TEST_RUNTIME_OWNER !== "1"
  );
}

if (
  isWebOnlyRole() &&
  !fixture() &&
  !globals.__toolplaneWebRuntimeWarmupStarted
) {
  globals.__toolplaneWebRuntimeWarmupStarted = true;
  // Warm the RuntimeNode cache on worker boot so early synchronous reads avoid cold-cache 503s.
  queueMicrotask(() => {
    void refreshRuntimeNodeAvailability().catch(() => undefined);
  });
}

async function probeRemoteRuntimeNode(): Promise<WebRuntimeAvailabilitySnapshot> {
  if (globals.__toolplaneWebRuntimeProbe) {
    return globals.__toolplaneWebRuntimeProbe();
  }
  const checkedAt = Date.now();
  try {
    const { selectActiveRuntimeNode } = await import("./nodes");
    const node = await selectActiveRuntimeNode();
    if (node) {
      return {
        ready: true,
        checkedAt,
        nodeId: node.nodeId,
        endpointUrl: node.endpointUrl,
      };
    }
  } catch {
    // Fall through to optional direct daemon URL probe.
  }
  const daemonUrl = process.env.TOOLPLANE_RUNTIME_DAEMON_URL?.trim();
  if (daemonUrl) {
    try {
      const { daemonReady } = await import("./daemon-client");
      const ready = await daemonReady(daemonUrl);
      if (ready) {
        return {
          ready: true,
          checkedAt,
          nodeId: null,
          endpointUrl: daemonUrl,
        };
      }
    } catch {
      // Ignore unreachable probe; fail closed below.
    }
  }
  return { ready: false, checkedAt, nodeId: null, endpointUrl: null };
}

export async function refreshRuntimeNodeAvailability(
  force = false,
): Promise<WebRuntimeAvailabilitySnapshot> {
  const cached = globals.__toolplaneWebRuntimeCache;
  if (
    !force &&
    cached &&
    Date.now() - cached.checkedAt < WEB_RUNTIME_CACHE_TTL_MS
  ) {
    return cached;
  }
  globals.__toolplaneWebRuntimeRefresh ??= probeRemoteRuntimeNode()
    .then((snapshot) => {
      globals.__toolplaneWebRuntimeCache = snapshot;
      return snapshot;
    })
    .finally(() => {
      globals.__toolplaneWebRuntimeRefresh = undefined;
    });
  return globals.__toolplaneWebRuntimeRefresh;
}

export function setWebRuntimeAvailabilityCache(
  snapshot: WebRuntimeAvailabilitySnapshot | null,
): void {
  globals.__toolplaneWebRuntimeCache = snapshot ?? undefined;
  globals.__toolplaneWebRuntimeRefresh = undefined;
}

export function setWebRuntimeProbeForTest(
  probe: (() => Promise<WebRuntimeAvailabilitySnapshot>) | null,
): void {
  globals.__toolplaneWebRuntimeProbe = probe ?? undefined;
  globals.__toolplaneWebRuntimeCache = undefined;
  globals.__toolplaneWebRuntimeRefresh = undefined;
}

function webRuntimeAvailable(): boolean {
  const cached = globals.__toolplaneWebRuntimeCache;
  if (!cached || Date.now() - cached.checkedAt >= WEB_RUNTIME_CACHE_TTL_MS) {
    void refreshRuntimeNodeAvailability().catch(() => undefined);
  }
  return cached?.ready === true;
}

/**
 * Strictly asserts that the local in-process runtime daemon owns the runtime
 * domain. Unlike `assertRuntimeOwner()`, this always fails on `"web"` nodes
 * so in-process runtime-only operations cannot run without a local owner.
 */
export function assertLocalRuntimeDaemon(stop = false): void {
  if (!fixture()) ownership.assert(stop);
}

/**
 * Asserts runtime admission for the current request/operation.
 * In `"all"` or `"runtime"` roles, checks the local in-process owner.
 * In `"web"` role, checks DB-backed `RuntimeNode` availability.
 */
export function assertRuntimeOwner(stop = false) {
  if (fixture()) return;
  if (isWebOnlyRole()) {
    if (!webRuntimeAvailable()) throw new RuntimeUnavailableError();
    return;
  }
  ownership.assert(stop);
}

export async function assertRuntimeOwnerAsync(stop = false): Promise<void> {
  if (fixture()) return;
  if (isWebOnlyRole()) {
    const snap = await refreshRuntimeNodeAvailability();
    if (!snap.ready) throw new RuntimeUnavailableError();
    return;
  }
  ownership.assert(stop);
}

export function runtimeIsReady() {
  if (fixture()) return true;
  if (isWebOnlyRole()) return webRuntimeAvailable();
  return ownership.status === "ready";
}

export function runtimeCanOperate(stop = false) {
  if (fixture()) return true;
  if (isWebOnlyRole()) return webRuntimeAvailable();
  return ownership.canOperate(stop);
}

export function runtimeAbortSignal(): AbortSignal | undefined {
  return fixture() || isWebOnlyRole() ? undefined : ownership.abort.signal;
}

export type RuntimeReadinessSnapshot = {
  ready: boolean;
  role: ProcessRole;
  runtime: OwnerStatus | "remote_ready" | "remote_unavailable";
  nodeId?: string | null;
};

export async function checkRuntimeReadiness(): Promise<RuntimeReadinessSnapshot> {
  const role = getProcessRole();
  if (fixture()) {
    return { ready: true, role, runtime: ownership.status };
  }
  if (role === "web") {
    const snap = await refreshRuntimeNodeAvailability();
    return {
      ready: snap.ready,
      role,
      runtime: snap.ready ? "remote_ready" : "remote_unavailable",
      ...(snap.nodeId ? { nodeId: snap.nodeId } : {}),
    };
  }
  return {
    ready: ownership.status === "ready",
    role,
    runtime: ownership.status,
  };
}

export type RuntimeUncertainReason =
  | "DOCKER_COMMAND_TIMEOUT"
  | "DOCKER_CLEANUP_TIMEOUT"
  | "DEPLOYMENT_CONTAINER_REMOVAL_TIMEOUT"
  | "SANDBOX_PROCESS_STOP_UNCONFIRMED"
  | "ATTACHMENT_HELPER_STOPPED"
  | "MCP_CAPTURE_CLEANUP_FAILED";

/** Latches until restart: the next owner needs a recovery acknowledgement. */
export function markRuntimeUncertain(reason: RuntimeUncertainReason) {
  if (fixture()) return;
  ownership.uncertain = true;
  ownership.uncertainReasons.add(reason);
  // The stack names the call site; the latch is otherwise only visible at shutdown.
  const error = new Error(`Runtime operation outcome unconfirmed: ${reason}`);
  void import("@/lib/observability/system")
    .then(({ logSystemEvent }) =>
      logSystemEvent("runtime.owner.uncertain", {
        domain: "runtime",
        level: "error",
        errorCode: reason,
        error,
      }),
    )
    .catch(() => undefined);
}

export function runtimeUncertain(): boolean {
  return !fixture() && ownership.uncertain;
}

export function trackRuntimeOperation<T>(
  operation: () => Promise<T>,
  stop = false,
) {
  return fixture() ? operation() : ownership.run(operation, stop);
}

function runsOnOwner(route: string): boolean {
  return (
    /\/(?:agents|agent-runtimes?|agent-endpoints|mcp|work-sessions|connectors|sandboxes|attachments)(?:\/|$)/.test(
      route,
    ) || route.startsWith("/api/openai/v1/")
  );
}

export function runtimeRequestUnavailable(
  route: string,
  method: string,
): boolean {
  if (fixture()) return false;
  if (isWebOnlyRole()) {
    if (webRuntimeAvailable()) return false;
    const execution = runsOnOwner(route);
    return (
      execution &&
      (method !== "GET" ||
        /\/(?:events|terminal|runtime|dashboard|stream)(?:\/|$)/.test(route))
    );
  }
  if (ownership.status === "ready") return false;
  // Existing signed runtime callbacks may be needed while startup recovers their owner.
  if (
    ownership.status === "recovering" &&
    /\/api\/v1\/agent-runtimes?\//.test(route)
  )
    return false;
  const execution = runsOnOwner(route);
  return (
    execution &&
    (method !== "GET" ||
      /\/(?:events|terminal|runtime|dashboard|stream)(?:\/|$)/.test(route))
  );
}

export function beginRuntimeOperation(stop = false): () => void {
  if (fixture() || isWebOnlyRole()) return () => undefined;
  return ownership.enter(stop);
}

export async function runtimeRequest<T>(
  route: string,
  method: string,
  operation: () => Promise<T>,
): Promise<T> {
  if (fixture()) return operation();
  if (isWebOnlyRole()) {
    if (runsOnOwner(route)) {
      await refreshRuntimeNodeAvailability();
    }
    return operation();
  }
  if (runtimeRequestUnavailable(route, method)) return operation();
  if (!runsOnOwner(route)) return operation();
  // The callback handler still authenticates its signed runtime grant before
  // any downstream work. This only allows its owner's startup callbacks.
  if (
    ownership.status === "recovering" &&
    /\/api\/v1\/agent-runtimes?\//.test(route)
  ) {
    return ownership.maintenance.run(true, () => ownership.run(operation));
  }
  if (ownership.status !== "ready") return operation(); // read-only metadata
  return ownership.run(operation);
}
