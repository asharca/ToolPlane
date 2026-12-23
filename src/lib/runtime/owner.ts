import "server-only";
import { Client } from "pg";
import { createHash, randomUUID } from "node:crypto";
import { ownership } from "./ownership-state";
import { logSystemEvent } from "@/lib/observability/system";

type OwnershipClient = Pick<Client, "connect" | "query" | "end" | "on">;
const OWNER_LOCK_NAMESPACE = 0x54504c4e;
export class RuntimeOwnerLease {
  private connected = false;
  private locked = false;
  private stopping = false;
  private lost = false;
  private heartbeat?: ReturnType<typeof setInterval>;
  private probing = false;
  readonly id = randomUUID();
  readonly markerKey: string;
  readonly domainKey: number;
  constructor(
    private readonly client: OwnershipClient,
    domain = "default",
    private readonly acknowledge?: string,
    private readonly onLost: () => void = () => ownership.lose(),
  ) {
    this.domainKey = createHash("sha256").update(domain).digest().readInt32BE();
    this.markerKey = `runtime.owner.${this.domainKey}`;
  }
  private lose(
    error: unknown = new Error("Runtime ownership connection ended."),
  ) {
    if (this.stopping || this.lost) return;
    this.lost = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    logSystemEvent("runtime.owner.lease_lost", {
      domain: "runtime",
      error,
      errorCode: "RUNTIME_OWNER_LEASE_LOST",
      attributes: { domainKey: this.domainKey },
    });
    this.onLost();
  }
  private async probe() {
    if (this.stopping || this.lost || this.probing) return;
    this.probing = true;
    try {
      await this.client.query("SELECT 1");
    } catch (error) {
      logSystemEvent("runtime.owner.probe_failed", {
        domain: "runtime",
        error,
        attributes: { domainKey: this.domainKey },
      });
      this.lose(error);
    } finally {
      this.probing = false;
    }
  }
  async acquire() {
    const started = Date.now();
    this.client.on("error", (error) => this.lose(error));
    this.client.on("end", () => {
      if (this.locked) this.lose();
    });
    await this.client.connect();
    this.connected = true;
    const lock = await this.client.query(
      "SELECT pg_try_advisory_lock($1, $2) AS locked",
      [OWNER_LOCK_NAMESPACE, this.domainKey],
    );
    if (!lock.rows[0]?.locked)
      throw new Error("Another ToolPlane process owns this runtime domain.");
    this.locked = true;
    const prior = await this.client.query(
      'SELECT value FROM "SystemSetting" WHERE key = $1',
      [this.markerKey],
    );
    const previousOwner = prior.rows[0]?.value;
    if (
      previousOwner &&
      (typeof previousOwner !== "string" ||
        !/^[0-9a-f-]{36}$/i.test(previousOwner))
    ) {
      throw new Error(
        "Invalid runtime owner recovery marker. Inspect the runtime domain before recovery.",
      );
    }
    if (previousOwner && previousOwner !== this.acknowledge) {
      throw new Error(
        `Unclean runtime shutdown. Stop the previous owner and confirm external operations have ended, then set TOOLPLANE_RUNTIME_RECOVERY_ACK=${previousOwner} for one restart.`,
      );
    }
    await this.client.query(
      'INSERT INTO "SystemSetting" (key, value, "updatedAt") VALUES ($1, $2, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, "updatedAt" = now()',
      [this.markerKey, this.id],
    );
    // A silent network partition may not emit an error immediately. Each probe
    // uses this dedicated connection's query_timeout; never queue probes.
    this.heartbeat = setInterval(() => {
      void this.probe();
    }, 5000);
    this.heartbeat.unref?.();
    logSystemEvent("runtime.owner.acquired", {
      domain: "runtime",
      durationMs: Date.now() - started,
      attributes: { domainKey: this.domainKey },
    });
  }
  async release(clean: boolean) {
    this.stopping = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.connected) {
      try {
        if (clean && this.locked)
          await this.client.query(
            'DELETE FROM "SystemSetting" WHERE key = $1 AND value = $2',
            [this.markerKey, this.id],
          );
        // The advisory lock is session-scoped and released only by this same dedicated connection.
      } finally {
        await this.client.end().catch((error) => {
          logSystemEvent("runtime.owner.connection_close_failed", {
            domain: "runtime",
            error,
          });
        });
        this.connected = false;
        this.locked = false;
      }
    }
  }
}
const g = globalThis as typeof globalThis & {
  __toolplaneOwnerLease?: RuntimeOwnerLease;
  __toolplaneShutdown?: () => Promise<boolean>;
  __toolplaneStopTimers?: () => void;
};
let shutdownPromise: Promise<boolean> | undefined;
export async function startRuntimeOwner(recover: () => Promise<void>) {
  if (g.__toolplaneOwnerLease) return;
  ownership.status = "acquiring";
  const started = Date.now();
  const lease = new RuntimeOwnerLease(
    new Client({
      connectionString: process.env.DATABASE_URL,
      connectionTimeoutMillis: 5000,
      query_timeout: 5000,
      application_name: "toolplane-runtime-owner",
    }),
    process.env.TOOLPLANE_RUNTIME_DOMAIN || "default",
    process.env.TOOLPLANE_RUNTIME_RECOVERY_ACK,
    () => {
      ownership.lose();
      g.__toolplaneStopTimers?.();
      void shutdownRuntimeOwner();
    },
  );
  g.__toolplaneOwnerLease = lease;
  g.__toolplaneShutdown = shutdownRuntimeOwner;
  try {
    await lease.acquire();
    if (ownership.status !== "acquiring")
      throw new Error("Runtime ownership connection was lost.");
    ownership.status = "recovering";
    await ownership.maintenance.run(true, recover);
    ownership.ready();
    try {
      const { registerRuntimeNode } = await import("./nodes");
      await registerRuntimeNode({ activeOperations: ownership.pending });
    } catch (error) {
      logSystemEvent("runtime.node.register_failed", {
        domain: "runtime",
        level: "warn",
        error,
      });
    }
    logSystemEvent("runtime.owner.recovered", {
      domain: "runtime",
      durationMs: Date.now() - started,
    });
  } catch (error) {
    if (!ownership.abort.signal.aborted) ownership.status = "blocked";
    g.__toolplaneStopTimers?.();
    // Never clear an unclean marker or pretend partial recovery succeeded.
    ownership.uncertain = true;
    await shutdownRuntimeOwner();
    ownership.status = "blocked";
    throw error;
  }
}
export function shutdownRuntimeOwner(): Promise<boolean> {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    const lost = ownership.status === "lost";
    if (!lost) ownership.status = "draining";
    try {
      const { setRuntimeNodeStatus, stopRuntimeNodeHeartbeat } = await import(
        "./nodes"
      );
      stopRuntimeNodeHeartbeat();
      await setRuntimeNodeStatus("draining", undefined, ownership.pending);
    } catch {
      /* best effort node draining marker */
    }
    g.__toolplaneStopTimers?.();
    const stop = async () => {
      const work = await import("@/lib/work/coordinator");
      work.stopWorkCoordinator();
      (await import("@/lib/agents/execution/worker")).stopAgentWorker();
      const channels = await import("@/lib/agents/channel-runtime");
      const connectors = await import("@/lib/sandboxes/connector-broker");
      const results = await Promise.allSettled([
        channels.shutdownAgentChannelRunners(),
        connectors.shutdownConnectorBroker(),
      ]);
      for (const result of results) {
        if (result.status !== "rejected") continue;
        ownership.uncertain = true;
        logSystemEvent("runtime.owner.shutdown_uncertain", {
          domain: "runtime",
          error: result.reason,
          errorCode: "RUNTIME_SHUTDOWN_FAILED",
        });
      }
      // Stops only children held by this process; no takeover of external container state.
      await (await import("@/lib/process/supervisor")).shutdownOwnedProcesses();
    };
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    try {
      stopped = await Promise.race([
        ownership.maintenance.run(true, stop).then(() => true),
        new Promise<false>((resolve) => {
          timeout = setTimeout(() => resolve(false), 40_000);
        }),
      ]);
    } catch (error) {
      ownership.uncertain = true;
      logSystemEvent("runtime.owner.shutdown_uncertain", {
        domain: "runtime",
        error,
        errorCode: "RUNTIME_SHUTDOWN_FAILED",
      });
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    if (!stopped) {
      ownership.uncertain = true;
      logSystemEvent("runtime.owner.shutdown_uncertain", {
        domain: "runtime",
        error: new Error("Runtime shutdown did not complete."),
        errorCode: "RUNTIME_SHUTDOWN_INCOMPLETE",
      });
      ownership.abort.abort();
    }
    const drained = await ownership.drain(5000);
    if (!drained)
      logSystemEvent("runtime.owner.shutdown_uncertain", {
        domain: "runtime",
        error: new Error("Runtime operations did not drain."),
        errorCode: "RUNTIME_DRAIN_INCOMPLETE",
        attributes: {
          pending: ownership.pending,
          reasons: [...ownership.uncertainReasons],
        },
      });
    const clean = !lost && stopped && drained;
    try {
      const { setRuntimeNodeStatus } = await import("./nodes");
      await setRuntimeNodeStatus("offline", undefined, 0, {
        gracefulShutdown: clean,
      });
    } catch {
      /* best effort node offline marker */
    }
    await g.__toolplaneOwnerLease?.release(clean);
    ownership.status = "stopped";
    return clean;
  })();
  return shutdownPromise;
}
