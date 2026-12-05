// A response normally stops when the model emits no tool calls. This cap is a
// runaway backstop for responses that keep requesting another tool round.
export const AGENT_STEP_BOUNDS = { min: 1, max: 1000, default: 100 } as const;
// Per-Agent total task deadline (queueing, preparation and execution), in seconds.
// Like OMP, long runs are bounded by step limits rather than a tight clock; the
// ceiling is the 7-day A2A context retention that bounds every task anyway.
export const AGENT_TASK_TIMEOUT_BOUNDS = { min: 300, max: 604_800 } as const;
// Per tools/call wait, in seconds: an Agent-wide default plus optional per-MCP
// overrides, both pinned in the revision.
export const AGENT_MCP_TOOL_TIMEOUT_BOUNDS = {
  min: 1,
  max: 300,
  default: 30,
} as const;

/** Concrete levels, lowest first. */
export const REASONING_LEVELS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

/** Applied when neither the turn nor the Agent/Assistant sets a level. */
export const DEFAULT_REASONING_LEVEL: ReasoningLevel = "medium";

/** "default" defers to the Agent/Assistant default, then the provider's own. */
export const REASONING_EFFORTS = ["default", ...REASONING_LEVELS] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/** `console.agents` message keys for each effort. */
export const REASONING_EFFORT_LABELS = {
  default: "reasoningEffortDefault",
  minimal: "reasoningEffortMinimal",
  low: "reasoningEffortLow",
  medium: "reasoningEffortMedium",
  high: "reasoningEffortHigh",
  xhigh: "reasoningEffortXHigh",
  max: "reasoningEffortMax",
} as const satisfies Record<ReasoningEffort, string>;

export function normalizeReasoningEffort(
  value: unknown,
): ReasoningEffort | null {
  return typeof value === "string" &&
    (REASONING_EFFORTS as readonly string[]).includes(value)
    ? (value as ReasoningEffort)
    : null;
}

export function normalizeReasoningLevel(value: unknown): ReasoningLevel | null {
  return typeof value === "string" &&
    (REASONING_LEVELS as readonly string[]).includes(value)
    ? (value as ReasoningLevel)
    : null;
}

/** Client-safe check against server-computed `reasoningModels` per provider. */
export function selectionSupportsReasoning(
  providers: ReadonlyArray<{ id: string; reasoningModels?: readonly string[] }>,
  selection: { providerId: string; model: string } | null | undefined,
): boolean {
  if (!selection) return false;
  return (
    providers
      .find((provider) => provider.id === selection.providerId)
      ?.reasoningModels?.includes(selection.model) ?? false
  );
}

export function resolveMaxSteps(maxSteps: number): number {
  const steps = Math.trunc(maxSteps);
  if (!Number.isFinite(steps) || steps < AGENT_STEP_BOUNDS.min)
    return AGENT_STEP_BOUNDS.default;
  return Math.min(AGENT_STEP_BOUNDS.max, steps);
}

// How deep an agent → sub-agent → sub-sub-agent delegation chain may nest. A
// runtime guard refuses calls past this depth (alongside a cycle guard) so a
// misconfigured graph can't loop or run away in cost.
export const AGENT_MAX_DEPTH = 3;
