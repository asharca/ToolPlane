/** GET/PUT /api/v1/agents/{agentId}/desktop response. */
export type AgentDesktopState = {
  /** The Agent runs the ToolPlane sandbox or desktop image; custom images cannot switch. */
  available: boolean;
  /** The viewer may change this Agent's settings. */
  canManage: boolean;
  /** The Agent's current revision runs the desktop image. */
  enabled: boolean;
  /** The requested conversation's pinned revision runs the desktop image; null without one. */
  sessionEnabled: boolean | null;
};

/** Allowlisted failure codes of the desktop switch (`{ error: code }`). */
export const AGENT_DESKTOP_ERRORS = [
  "AGENT_DESKTOP_FORBIDDEN",
  "AGENT_DESKTOP_UNSUPPORTED",
  "AGENT_DESKTOP_BUSY",
  "AGENT_DESKTOP_FAILED",
] as const;

export type AgentDesktopErrorCode = (typeof AGENT_DESKTOP_ERRORS)[number];
