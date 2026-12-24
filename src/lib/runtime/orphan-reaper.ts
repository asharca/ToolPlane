import "server-only";
import { spawn } from "node:child_process";
import { db } from "@/lib/db";
import { logSystemEvent } from "@/lib/observability/system";
import { listOrphanedSandboxContainers } from "@/lib/sandboxes/orphans";
import { reapOrphanedProcesses } from "@/lib/process/supervisor";
import { runtimeInstanceId } from "./instance";
import { sweepStaleRuntimeNodes } from "./nodes";
import { trackRuntimeOperation } from "./ownership-state";

export const DEFAULT_ORPHAN_CONTAINER_GRACE_MS = 10 * 60_000;

export type OrphanContainerCandidate = {
  containerId: string;
  sandboxId: string;
  running: boolean;
  createdAtMs: number;
};

export type OrphanReaperResult = {
  staleNodesMarkedOffline: number;
  orphanedProcessesReaped: boolean;
  orphanedSandboxesDetected: number;
  orphanedContainersReaped: number;
};

export type OrphanReaperDeps = {
  sweepStaleNodes: () => Promise<number>;
  reapProcesses: () => Promise<void>;
  listOrphanedSandboxes: () => Promise<
    Array<{ sandboxId: string; running: boolean }>
  >;
  listInstanceContainersForReap: (
    orphanSandboxIds: ReadonlySet<string>,
  ) => Promise<OrphanContainerCandidate[]>;
  removeContainer: (containerId: string) => Promise<void>;
  nowMs?: () => number;
};

function runDockerCommand(args: string[], timeoutMs = 15_000): Promise<string> {
  return trackRuntimeOperation(
    () =>
      new Promise((resolve, reject) => {
        const child = spawn("docker", args, {
          env: {
            NODE_ENV: process.env.NODE_ENV ?? "production",
            ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
            ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
            ...(process.env.DOCKER_HOST
              ? { DOCKER_HOST: process.env.DOCKER_HOST }
              : {}),
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        let settled = false;
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) reject(err);
          else resolve(stdout);
        };
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            /* best effort */
          }
          finish(new Error(`docker ${args[0]} timed out`));
        }, timeoutMs);
        child.stdout?.on("data", (chunk: Buffer) => {
          if (stdout.length < 128_000) stdout += chunk.toString();
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          if (stderr.length < 16_000) stderr += chunk.toString();
        });
        child.once("error", finish);
        child.once("close", (code) => {
          if (code === 0) finish();
          else finish(new Error(stderr.trim() || `docker exited ${code}`));
        });
      }),
    true,
  );
}

const defaultDeps: OrphanReaperDeps = {
  sweepStaleNodes: () => sweepStaleRuntimeNodes(),
  reapProcesses: () => reapOrphanedProcesses(),
  listOrphanedSandboxes: () => listOrphanedSandboxContainers(),
  listInstanceContainersForReap: async (orphanSandboxIds) => {
    if (orphanSandboxIds.size === 0) return [];
    const instanceId = await runtimeInstanceId();
    const out = await runDockerCommand([
      "ps",
      "-a",
      "--filter",
      `label=toolplane.instance=${instanceId}`,
      "--format",
      '{{.ID}}\t{{.Label "toolplane.sandbox"}}\t{{.State}}\t{{.CreatedAt}}',
    ]);
    const candidates: OrphanContainerCandidate[] = [];
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const [containerId, sandboxId, state, createdRaw] = trimmed.split("\t");
      if (!containerId || !sandboxId || !orphanSandboxIds.has(sandboxId))
        continue;
      // Double-check DB before considering any container an orphan.
      const exists = await db.sandbox.findUnique({
        where: { id: sandboxId },
        select: { id: true },
      });
      if (exists) continue;
      const createdAtMs = createdRaw ? Date.parse(createdRaw) : Number.NaN;
      candidates.push({
        containerId,
        sandboxId,
        running: state === "running",
        createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : 0,
      });
    }
    return candidates;
  },
  removeContainer: async (containerId) => {
    await runDockerCommand(["rm", "-f", containerId]);
  },
};

export function shouldReapOrphanContainers(): boolean {
  const val = process.env.TOOLPLANE_REAP_ORPHAN_CONTAINERS?.trim();
  return val === "1" || val === "true";
}

export function getOrphanContainerGraceMs(): number {
  const parsed = Number.parseInt(
    process.env.TOOLPLANE_ORPHAN_CONTAINER_GRACE_MS || "",
    10,
  );
  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : DEFAULT_ORPHAN_CONTAINER_GRACE_MS;
}

export async function runOrphanRecoveryPass(
  options: {
    reapContainers?: boolean;
    graceMs?: number;
    deps?: OrphanReaperDeps;
  } = {},
): Promise<OrphanReaperResult> {
  const deps = options.deps ?? defaultDeps;
  const now = (deps.nowMs ?? Date.now)();
  const reapContainers = options.reapContainers ?? shouldReapOrphanContainers();
  const graceMs = options.graceMs ?? getOrphanContainerGraceMs();

  let staleNodesMarkedOffline = 0;
  try {
    staleNodesMarkedOffline = await deps.sweepStaleNodes();
  } catch (error) {
    logSystemEvent("runtime.nodes.sweep_failed", {
      domain: "runtime",
      level: "warn",
      error,
    });
  }

  let orphanedProcessesReaped = false;
  try {
    await deps.reapProcesses();
    orphanedProcessesReaped = true;
  } catch (error) {
    logSystemEvent("runtime.orphan.process_reap_failed", {
      domain: "runtime",
      level: "warn",
      error,
    });
  }

  let orphanedSandboxesDetected = 0;
  let orphanedContainersReaped = 0;
  try {
    const orphans = await deps.listOrphanedSandboxes();
    orphanedSandboxesDetected = orphans.length;
    if (orphans.length > 0) {
      if (!reapContainers) {
        logSystemEvent("runtime.sandbox.orphan_containers", {
          domain: "runtime",
          level: "warn",
          attributes: {
            count: orphans.length,
            running: orphans.filter((o) => o.running).length,
            sandboxIds: orphans.slice(0, 50).map((o) => o.sandboxId),
          },
        });
      } else {
        const orphanIds = new Set(orphans.map((o) => o.sandboxId));
        const candidates = await deps.listInstanceContainersForReap(orphanIds);
        const reapedIds: string[] = [];
        for (const candidate of candidates) {
          // Only reap stopped containers, or containers older than the grace window.
          if (candidate.running) continue;
          if (
            candidate.createdAtMs > 0 &&
            now - candidate.createdAtMs < graceMs
          ) {
            continue;
          }
          try {
            await deps.removeContainer(candidate.containerId);
            orphanedContainersReaped += 1;
            reapedIds.push(candidate.sandboxId);
          } catch (error) {
            logSystemEvent("runtime.sandbox.orphan_reap_failed", {
              domain: "runtime",
              level: "warn",
              error,
              attributes: {
                containerId: candidate.containerId,
                sandboxId: candidate.sandboxId,
              },
            });
          }
        }
        if (orphanedContainersReaped > 0) {
          logSystemEvent("runtime.sandbox.orphan_containers_reaped", {
            domain: "runtime",
            level: "warn",
            attributes: {
              reaped: orphanedContainersReaped,
              sandboxIds: reapedIds.slice(0, 50),
            },
          });
        }
      }
    }
  } catch (error) {
    logSystemEvent("runtime.sandbox.orphan_scan_failed", {
      domain: "runtime",
      level: "warn",
      error,
    });
  }

  return {
    staleNodesMarkedOffline,
    orphanedProcessesReaped,
    orphanedSandboxesDetected,
    orphanedContainersReaped,
  };
}
