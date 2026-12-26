import type { WorkInbox } from "./inbox";

export function inboxAlertKeys(items: WorkInbox["items"], agentId?: string) {
  return items
    .filter((i) => {
      if (agentId && i.agentId && i.agentId !== agentId) return false;
      // Channel-native prompts already have a dedicated sender-bound delivery path.
      return !(agentId && i.approval?.entryKind === "channel");
    })
    .map((i) => i.key);
}

/** Empty initial snapshots are a baseline too. Removed requests don't ring. */
export function newInboxAlerts(
  previous: readonly string[] | null,
  next: readonly string[],
) {
  if (!previous) return [];
  const seen = new Set(previous);
  return next.filter((key) => !seen.has(key));
}
