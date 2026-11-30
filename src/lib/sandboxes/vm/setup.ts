import "server-only";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { logSystemEvent } from "@/lib/observability/system";
import { runtimeAbortSignal } from "@/lib/runtime/ownership-state";
import { decryptSecretText } from "@/lib/security/secrets";
import { beginWorkspaceOperation } from "@/lib/workspace/operation-gate";
import { recordSandboxActivity } from "../activity";
import {
  SETUP_LIMITS,
  type ComputerSetupView,
  type SetupResultView,
  type SetupEntryView,
  type SetupRunStatus,
  type SetupTrigger,
} from "./computer-contract";
import { execInGuest, type GuestTarget } from "./guest-exec";
import { executeSetupPhase } from "./setup-guest";
import { setupTemplates } from "./setup-templates";

const entriesQuery = {
  orderBy: { position: "asc" },
  select: { id: true, name: true, setup: true, check: true },
} as const;

export async function getComputerSetupView(
  sandboxId: string,
  client: Prisma.TransactionClient = db,
  where?: Prisma.SandboxWhereUniqueInput,
): Promise<ComputerSetupView> {
  const { setupEntries, secrets, setupRuns } =
    await client.sandbox.findUniqueOrThrow({
      where: { ...where, id: sandboxId, kind: "vm" },
      select: {
        setupEntries: entriesQuery,
        secrets: {
          orderBy: { name: "asc" },
          select: { name: true, updatedAt: true },
        },
        setupRuns: { orderBy: { startedAt: "desc" }, take: 1 },
      },
    });
  const run = setupRuns[0];
  return {
    entries: setupEntries,
    secrets: secrets.map(({ name, updatedAt }) => ({
      name,
      updatedAt: updatedAt.toISOString(),
    })),
    templates: setupTemplates,
    latestRun: run
      ? {
          id: run.id,
          trigger: run.trigger as SetupTrigger,
          status: run.status as SetupRunStatus,
          blocking: run.blocking,
          startedAt: run.startedAt.toISOString(),
          finishedAt: run.finishedAt?.toISOString() ?? null,
          results: run.results as SetupResultView[],
        }
      : null,
  };
}

type Progress = {
  blocking: boolean;
  current: number;
  total: number;
  name: string;
};
type Active = {
  progress: Progress;
  abort: AbortController;
  done: Promise<void>;
};
const root = globalThis as typeof globalThis & {
  __computerSetupRuns?: Map<string, Active>;
};
root.__computerSetupRuns ??= new Map();
const active = root.__computerSetupRuns;
const processStarted = new Date(Date.now() - process.uptime() * 1000);
export function computerSetupProgress(sandboxId: string): Progress | null {
  return active.get(sandboxId)?.progress ?? null;
}
export function cancelComputerSetup(sandboxId: string) {
  const current = active.get(sandboxId);
  current?.abort.abort();
  return current?.done ?? Promise.resolve();
}

// Serialize reservations and entry/secret management against the same sandbox
// row. No database connection is held across an SSH or lifecycle operation.
export async function lockSetupSandbox(
  tx: Prisma.TransactionClient,
  target: GuestTarget,
) {
  await tx.$queryRaw`SELECT id FROM "Sandbox" WHERE id = ${target.id} AND "workspaceId" = ${target.workspaceId} AND kind = 'vm' FOR UPDATE`;
}

export class SetupBusyError extends Error {}

type StartOptions = {
  signal?: AbortSignal;
  authorize?: (tx: Prisma.TransactionClient) => Promise<void>;
  wake?: (signal: AbortSignal) => Promise<void>;
};

function finishIncomplete(
  results: SetupResultView[],
  status: "failed" | "cancelled",
) {
  for (const result of results) {
    if (result.status === "running" || result.status === "pending") {
      result.status = status;
      result.finishedAt = new Date().toISOString();
    }
  }
}

type ReservedRun = {
  id: string;
  entries: SetupEntryView[];
  results: SetupResultView[];
  interrupted: string[];
};

async function reserve(
  target: GuestTarget,
  trigger: SetupTrigger,
  blocking: boolean,
  authorize: StartOptions["authorize"],
) {
  return db.$transaction(async (tx) => {
    await lockSetupSandbox(tx, target);
    await authorize?.(tx);
    const sandbox = await tx.sandbox.findFirstOrThrow({
      where: {
        id: target.id,
        workspaceId: target.workspaceId,
        deploymentId: target.deploymentId,
        kind: "vm",
      },
      select: {
        setupEntries: entriesQuery,
        setupRuns: { where: { status: "running" } },
      },
    });
    // Runtime ownership is exclusive. Recover an interrupted prior owner, but
    // never supersede a run admitted by the live process or another caller.
    const interrupted: string[] = [];
    for (const previous of sandbox.setupRuns) {
      if (previous.startedAt >= processStarted) throw new SetupBusyError();
      const results = previous.results as SetupResultView[];
      for (const [i, result] of results.entries()) {
        if (
          result.status === "running" &&
          /^[0-9a-f-]{36}$/.test(previous.id)
        ) {
          interrupted.push(
            `${previous.id}-${i}-check`,
            `${previous.id}-${i}-setup`,
          );
        }
      }
      finishIncomplete(results, "cancelled");
      await tx.sandboxSetupRun.update({
        where: { id: previous.id },
        data: { results, status: "cancelled", finishedAt: new Date() },
      });
    }
    const entries = sandbox.setupEntries;
    const id = randomUUID();
    const results: SetupResultView[] = entries.map(({ id: entryId, name }) => ({
      entryId,
      name,
      status: "pending",
      exitCode: null,
      startedAt: null,
      finishedAt: null,
      output: "",
    }));
    await tx.sandboxSetupRun.create({
      data: {
        id,
        sandboxId: target.id,
        trigger,
        status: "running",
        blocking,
        results,
      },
    });
    const expired = await tx.sandboxSetupRun.findMany({
      where: { sandboxId: target.id },
      orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      skip: 20,
      select: { id: true },
    });
    if (expired.length)
      await tx.sandboxSetupRun.deleteMany({
        where: { sandboxId: target.id, id: { in: expired.map((r) => r.id) } },
      });
    return { entries, id, results, interrupted };
  });
}

async function runEntries(
  target: GuestTarget,
  run: ReservedRun,
  state: Active,
  signal: AbortSignal,
) {
  const { id, entries, results } = run;
  const save = () =>
    db.sandboxSetupRun.update({
      where: { id },
      data: { results },
      select: { id: true },
    });
  for (const phase of run.interrupted) {
    const dir = `/home/toolplane/.toolplane-setup/${phase}`;
    const cleanup = await execInGuest(target, {
      command: `if test -d ${dir}; then touch ${dir}/cancel; for i in $(seq 1 45); do test -f ${dir}/status && break; test -d ${dir} || exit 0; sleep 0.25; done; if test -f ${dir}/status || ! test -f ${dir}/pid || ! kill -0 "$(cat ${dir}/pid)" 2>/dev/null; then rm -rf -- ${dir}; else exit 1; fi; fi`,
      timeoutMs: 15_000,
      signal,
    });
    if (cleanup.exitCode !== 0)
      throw new Error("Interrupted setup is still active");
  }
  for (const [i, entry] of entries.entries()) {
    signal.throwIfAborted();
    const result = results[i];
    Object.assign(state.progress, {
      current: i + 1,
      total: entries.length,
      name: entry.name,
    });
    result.status = "running";
    result.startedAt = new Date().toISOString();
    await save();
    try {
      const rows = await db.sandboxSecret.findMany({
        where: { sandboxId: target.id },
        select: { name: true, encryptedValue: true },
      });
      const secrets = Object.fromEntries(
        rows.map(({ name, encryptedValue }) => [
          name,
          decryptSecretText(JSON.parse(encryptedValue)),
        ]),
      );
      const redact = Object.values(secrets)
        .filter((s) => s.length >= 4)
        .sort((a, b) => b.length - a.length);
      // A replacement containing a configured secret could disclose it again.
      // Pick a single visible character absent from every value, including at
      // boundaries between consecutive matches.
      let marker = "█";
      if (redact.some((value) => value.includes(marker))) {
        const used = new Set(redact.join(""));
        for (let code = 0xe000; used.has(marker); code++)
          marker = String.fromCodePoint(code);
      }
      const deadline = performance.now() + SETUP_LIMITS.entryTimeoutMs;
      let checkLog = "";
      const phase = (name: "check" | "setup", body: string, ms: number) =>
        executeSetupPhase(
          target,
          `${id}-${i}-${name}`,
          body,
          secrets,
          marker,
          ms,
          signal,
          async (tail) => {
            let combined = checkLog ? `${checkLog}\n${tail}` : tail;
            for (const value of redact)
              combined = combined.replaceAll(value, marker);
            const bytes = Buffer.from(combined);
            // Start on a UTF-8 boundary so the stored tail fits the byte limit.
            let start = Math.max(0, bytes.length - SETUP_LIMITS.outputBytes);
            while ((bytes[start] & 0xc0) === 0x80) start++;
            const output = bytes.toString("utf8", start);
            if (result.output !== output) {
              result.output = output;
              await save();
            }
          },
        );
      const check = entry.check && (await phase("check", entry.check, 120_000));
      if (check && check.status === "succeeded") {
        result.status = "skipped";
        result.exitCode = 0;
      } else {
        signal.throwIfAborted();
        checkLog = result.output;
        Object.assign(
          result,
          await phase("setup", entry.setup, deadline - performance.now()),
        );
      }
    } catch {
      result.status = signal.aborted ? "cancelled" : "failed";
      if (!result.output)
        result.output = signal.aborted ? "" : "Setup execution unavailable.";
    }
    result.finishedAt = new Date().toISOString();
    await save();
  }
}

function start(
  target: GuestTarget,
  trigger: SetupTrigger,
  options: StartOptions,
) {
  if (active.has(target.id)) throw new SetupBusyError();
  const release = beginWorkspaceOperation(target.workspaceId);
  if (!release) throw new Error("Workspace unavailable");
  const accepted = Promise.withResolvers<string>();
  const controller = new AbortController();
  const signals = [
    controller.signal,
    options.signal,
    runtimeAbortSignal(),
  ].filter((s): s is AbortSignal => !!s);
  const signal = AbortSignal.any(signals);
  const blocking = trigger === "first_boot" || trigger === "rebuild";
  const state: Active = {
    progress: { blocking, current: 0, total: 0, name: "" },
    abort: controller,
    done: Promise.resolve(),
  };
  active.set(target.id, state);
  state.done = (async () => {
    let heartbeat: NodeJS.Timeout | undefined;
    try {
      const run = await reserve(target, trigger, blocking, options.authorize);
      accepted.resolve(run.id);
      let status: SetupRunStatus = "succeeded";
      try {
        // Queue operations freeze new access and reject active connections
        // before the lifecycle's cancel hook. Refresh idle accounting without
        // taking an access lease that would prevent an explicit stop/rebuild.
        await recordSandboxActivity(target.id);
        heartbeat = setInterval(() => {
          void recordSandboxActivity(target.id);
        }, 30_000);
        signal.throwIfAborted();
        await options.wake?.(signal);
        await runEntries(target, run, state, signal);
        signal.throwIfAborted();
        if (
          run.results.some(
            (r) => r.status !== "succeeded" && r.status !== "skipped",
          )
        )
          status = "failed";
      } catch {
        status = signal.aborted ? "cancelled" : "failed";
        finishIncomplete(run.results, status);
      }
      await db.sandboxSetupRun.updateMany({
        where: { id: run.id, sandboxId: target.id, status: "running" },
        data: { results: run.results, status, finishedAt: new Date() },
      });
    } catch (error) {
      accepted.reject(error);
      if (!(error instanceof SetupBusyError))
        logSystemEvent("runtime.vm.setup_unavailable", {
          domain: "runtime",
          workspaceId: target.workspaceId,
          deploymentId: target.deploymentId,
          level: "warn",
        });
    } finally {
      clearInterval(heartbeat);
      if (heartbeat) await recordSandboxActivity(target.id);
      active.delete(target.id);
      release();
    }
  })();
  return { accepted: accepted.promise, done: state.done };
}

export async function runComputerSetup(
  target: GuestTarget,
  trigger: SetupTrigger,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  try {
    const run = start(target, trigger, options);
    await run.accepted;
    await run.done;
  } catch {
    // Lifecycle callers fire-and-forget. Setup must never fail the VM boot.
  }
}

export function startManualComputerSetup(
  target: GuestTarget,
  options: StartOptions,
) {
  return start(target, "manual", options).accepted;
}
