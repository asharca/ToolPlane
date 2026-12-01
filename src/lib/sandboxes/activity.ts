import "server-only";
import { db } from "@/lib/db";
import { logSystemEvent } from "@/lib/observability/system";
import { livePort } from "@/lib/process/supervisor";
type Access = { active: number; usedAt: number; persistedAt?: number };
const root = globalThis as typeof globalThis & {
  __sandboxAccess?: Map<string, Access>;
  __sandboxFrozen?: Set<string>;
};
root.__sandboxAccess ??= new Map();
root.__sandboxFrozen ??= new Set();
export const sandboxAccesses = root.__sandboxAccess;
export const frozenSandboxes = root.__sandboxFrozen;
export async function recordSandboxActivity(sandboxId: string) {
  const now = Date.now();
  const entry = sandboxAccesses.get(sandboxId) ?? { active: 0, usedAt: now };
  entry.usedAt = now;
  sandboxAccesses.set(sandboxId, entry);
  if (entry.persistedAt && now - entry.persistedAt < 60_000) return;
  entry.persistedAt = now;
  try {
    await db.sandbox.updateMany({
      where: { id: sandboxId, lastActiveAt: { lt: new Date(now) } },
      data: { lastActiveAt: new Date(now) },
    });
  } catch (error) {
    entry.persistedAt = undefined;
    logSystemEvent("maintenance.sandboxes.activity_failed", {
      domain: "runtime",
      error,
    });
  }
}

export function beginAgentConversationSandboxAccess(
  sandboxId: string,
): () => void {
  if (frozenSandboxes.has(sandboxId))
    throw new Error("Sandbox lifecycle operation is in progress.");
  const entry = sandboxAccesses.get(sandboxId) ?? {
    active: 0,
    usedAt: Date.now(),
  };
  entry.active += 1;
  entry.usedAt = Date.now();
  sandboxAccesses.set(sandboxId, entry);
  void recordSandboxActivity(sandboxId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.active -= 1;
    void recordSandboxActivity(sandboxId);
  };
}
export async function sandboxTerminalIdle(deploymentId: string) {
  const port = livePort(deploymentId);
  if (!port) return false;
  const response = await fetch(`http://127.0.0.1:${port}/terminal/activity`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) return false;
  const value: unknown = await response.json();
  return (
    typeof value === "object" &&
    value !== null &&
    "active" in value &&
    value.active === 0
  );
}
