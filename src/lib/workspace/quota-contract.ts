/** Usage against a per-user limit; `limit` is null when the owner is a platform admin (unlimited). */
export type QuotaView = { used: number; limit: number | null };

/** Returned by Agent create/clone actions; control MCP uses `quota_exceeded`. */
export const AGENT_QUOTA_EXCEEDED = "AGENT_QUOTA_EXCEEDED";
