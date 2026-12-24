import { z } from "zod";
import { isLegacySafeStreamPattern } from "@/lib/agents/stream-rules";

export const GOVERNANCE_ACTIONS = ["allow", "remind", "ask", "block"] as const;
export const GovernanceActionSchema = z.enum(GOVERNANCE_ACTIONS);
export type GovernanceAction = z.infer<typeof GovernanceActionSchema>;

export const GOVERNANCE_TARGETS = ["assistant_text", "tool_call"] as const;
export const GovernanceTargetSchema = z.enum(GOVERNANCE_TARGETS);
export type GovernanceTarget = z.infer<typeof GovernanceTargetSchema>;

export const GOVERNANCE_ACTION_PRECEDENCE: Record<GovernanceAction, number> = {
  allow: 0,
  remind: 1,
  ask: 2,
  block: 3,
};

// Conservative save-time heuristic: reject repeated groups containing
// repetition/alternation, backreferences, adjacent repeat-quantified atoms
// (including across optional atoms or unquantified group boundaries), and
// multiple unbounded wildcards.
export function isSafeGovernancePattern(pattern: string): boolean {
  try {
    new RegExp(pattern);
  } catch {
    return false;
  }

  type Quantifier = { len: number; repeat: boolean; optional: boolean };
  const consumeQuantifier = (idx: number): Quantifier => {
    const ch = pattern[idx];
    if (ch === "*") {
      return {
        len: pattern[idx + 1] === "?" ? 2 : 1,
        repeat: true,
        optional: true,
      };
    }
    if (ch === "+") {
      return {
        len: pattern[idx + 1] === "?" ? 2 : 1,
        repeat: true,
        optional: false,
      };
    }
    if (ch === "?") {
      return {
        len: pattern[idx + 1] === "?" ? 2 : 1,
        repeat: false,
        optional: true,
      };
    }
    if (ch === "{") {
      const m = /^\{(\d+)(?:,(\d*))?\}\??/.exec(pattern.slice(idx));
      if (m) {
        const min = Number(m[1]);
        const hasComma = m[2] !== undefined;
        const max = m[2] && m[2].length > 0 ? Number(m[2]) : undefined;
        const repeat = hasComma ? max === undefined || max > 1 : min > 1;
        return {
          len: m[0].length,
          repeat,
          optional: min === 0,
        };
      }
    }
    return { len: 0, repeat: false, optional: false };
  };

  type Frame = {
    repeated: boolean;
    alternate: boolean;
    entryPrevRepeat: boolean;
    prevRepeat: boolean;
    branchCanEndRepeat: boolean;
    branchCanBeEmpty: boolean;
    seenMandatoryInBranch: boolean;
  };
  const makeFrame = (entryPrevRepeat: boolean): Frame => ({
    repeated: false,
    alternate: false,
    entryPrevRepeat,
    prevRepeat: entryPrevRepeat,
    branchCanEndRepeat: false,
    branchCanBeEmpty: false,
    seenMandatoryInBranch: false,
  });

  const frames: Frame[] = [makeFrame(false)];
  const currentFrame = () => frames[frames.length - 1];
  const applyAtom = (q: Quantifier): boolean => {
    const frame = currentFrame();
    if (q.repeat) {
      if (frame.prevRepeat) return false;
      for (const f of frames) f.repeated = true;
      frame.prevRepeat = true;
      if (!q.optional) frame.seenMandatoryInBranch = true;
      return true;
    }
    if (q.optional) {
      return true;
    }
    frame.prevRepeat = false;
    frame.seenMandatoryInBranch = true;
    return true;
  };

  let inClass = false;
  let i = 0;
  while (i < pattern.length) {
    const char = pattern[i];
    if (inClass) {
      if (char === "\\") {
        i += 2;
        continue;
      }
      if (char === "]") {
        inClass = false;
        const q = consumeQuantifier(i + 1);
        if (!applyAtom(q)) return false;
        i += 1 + q.len;
        continue;
      }
      i++;
      continue;
    }

    if (char === "\\") {
      if (/[1-9]/.test(pattern[i + 1] ?? "")) return false;
      const nextCh = pattern[i + 1] ?? "";
      // Zero-width assertions (\b, \B) do not consume characters or reset adjacency.
      if (nextCh === "b" || nextCh === "B") {
        i += 2;
        continue;
      }
      const q = consumeQuantifier(i + 2);
      if (!applyAtom(q)) return false;
      i += 2 + q.len;
      continue;
    }

    if (char === "[") {
      inClass = true;
      i++;
      continue;
    }

    if (char === "(") {
      frames.push(makeFrame(currentFrame().prevRepeat));
      i++;
      if (pattern[i] === "?") {
        if (
          pattern.slice(i, i + 3) === "?<=" ||
          pattern.slice(i, i + 3) === "?<!"
        ) {
          i += 3;
        } else if (pattern[i + 1] === "<") {
          const endName = pattern.indexOf(">", i + 2);
          i = endName !== -1 ? endName + 1 : i + 2;
        } else if (
          pattern[i + 1] === ":" ||
          pattern[i + 1] === "=" ||
          pattern[i + 1] === "!"
        ) {
          i += 2;
        }
      }
      continue;
    }

    if (char === "|") {
      const frame = currentFrame();
      frame.alternate = true;
      frame.branchCanEndRepeat = frame.branchCanEndRepeat || frame.prevRepeat;
      frame.branchCanBeEmpty =
        frame.branchCanBeEmpty || !frame.seenMandatoryInBranch;
      frame.prevRepeat = frame.entryPrevRepeat;
      frame.seenMandatoryInBranch = false;
      i++;
      continue;
    }

    if (char === ")") {
      if (frames.length > 1) {
        const group = frames.pop();
        if (!group) {
          i++;
          continue;
        }
        const parent = currentFrame();
        const anyEndRepeat = group.branchCanEndRepeat || group.prevRepeat;
        const anyCanBeEmpty =
          group.branchCanBeEmpty || !group.seenMandatoryInBranch;
        const q = consumeQuantifier(i + 1);
        if (q.repeat) {
          if (group.repeated || group.alternate) return false;
          if (parent.prevRepeat) return false;
          for (const f of frames) f.repeated = true;
          parent.prevRepeat = true;
          if (!q.optional) parent.seenMandatoryInBranch = true;
        } else if (q.optional) {
          parent.prevRepeat = parent.prevRepeat || anyEndRepeat;
        } else {
          if (group.repeated) {
            for (const f of frames) f.repeated = true;
          }
          parent.prevRepeat = anyCanBeEmpty
            ? parent.prevRepeat || anyEndRepeat
            : anyEndRepeat;
          if (!anyCanBeEmpty) parent.seenMandatoryInBranch = true;
        }
        i += 1 + q.len;
        continue;
      }
      i++;
      continue;
    }

    if (char === "^" || char === "$") {
      currentFrame().prevRepeat = false;
      i++;
      continue;
    }

    const q = consumeQuantifier(i + 1);
    if (!applyAtom(q)) return false;
    i += 1 + q.len;
  }
  return !/(?:\.\*|\.\+)[\s\S]*(?:\.\*|\.\+)/.test(pattern);
}

const patternSchema = z
  .string()
  .min(1)
  .max(500)
  .superRefine((pattern, ctx) => {
    try {
      new RegExp(pattern);
    } catch {
      ctx.addIssue({
        code: "custom",
        message: "GOVERNANCE_RULE_PATTERN_INVALID",
      });
      return;
    }
    if (!isSafeGovernancePattern(pattern)) {
      ctx.addIssue({
        code: "custom",
        message: "GOVERNANCE_RULE_PATTERN_UNSAFE",
      });
    }
  });

export const GovernanceRuleSchema = z
  .object({
    id: z.string().trim().min(1).max(240),
    name: z.string().trim().min(1).max(240),
    target: GovernanceTargetSchema,
    toolName: z.string().trim().min(1).max(240).optional(),
    deploymentId: z.string().trim().min(1).max(240).optional(),
    pattern: patternSchema.optional(),
    argPath: z.string().trim().min(1).max(240).optional(),
    action: GovernanceActionSchema,
    message: z.string().min(1).max(2000).optional(),
    priority: z.number().int().min(0).max(1000).default(100),
  })
  .strict()
  .superRefine((rule, ctx) => {
    if (
      rule.target === "assistant_text" &&
      (rule.action === "block" ||
        rule.action === "ask" ||
        rule.toolName !== undefined ||
        rule.deploymentId !== undefined ||
        rule.argPath !== undefined ||
        rule.pattern === undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "GOVERNANCE_RULE_INVALID_TARGET",
        path: ["target"],
      });
    }
  });

export type GovernanceRuleInput = z.input<typeof GovernanceRuleSchema>;
export type GovernanceRule = z.output<typeof GovernanceRuleSchema>;

const legacyStreamPatternSchema = z
  .string()
  .min(1)
  .max(500)
  .superRefine((pattern, ctx) => {
    try {
      new RegExp(pattern);
    } catch {
      ctx.addIssue({
        code: "custom",
        message: "GOVERNANCE_RULE_PATTERN_INVALID",
      });
      return;
    }
    if (!isLegacySafeStreamPattern(pattern)) {
      ctx.addIssue({
        code: "custom",
        message: "GOVERNANCE_RULE_PATTERN_UNSAFE",
      });
    }
  });

const LegacyStreamGovernanceRuleSchema = z
  .object({
    id: z.string().trim().min(1).max(240),
    name: z.string().trim().min(1).max(240),
    target: GovernanceTargetSchema,
    toolName: z.string().trim().min(1).max(240).optional(),
    deploymentId: z.string().trim().min(1).max(240).optional(),
    pattern: legacyStreamPatternSchema.optional(),
    argPath: z.string().trim().min(1).max(240).optional(),
    action: GovernanceActionSchema,
    message: z.string().min(1).max(2000).optional(),
    priority: z.number().int().min(0).max(1000).default(100),
  })
  .strict()
  .superRefine((rule, ctx) => {
    if (
      rule.target === "assistant_text" &&
      (rule.action === "block" ||
        rule.action === "ask" ||
        rule.toolName !== undefined ||
        rule.deploymentId !== undefined ||
        rule.argPath !== undefined ||
        rule.pattern === undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "GOVERNANCE_RULE_INVALID_TARGET",
        path: ["target"],
      });
    }
  });

export const GovernanceRulesSchema = z
  .array(GovernanceRuleSchema)
  .max(200)
  .superRefine((rules, ctx) => {
    const ids = new Set<string>();
    for (const [index, rule] of rules.entries()) {
      if (ids.has(rule.id)) {
        ctx.addIssue({
          code: "custom",
          message: "GOVERNANCE_RULE_DUPLICATE_ID",
          path: [index, "id"],
        });
      }
      ids.add(rule.id);
    }
  });

export const GovernancePolicySchema = z
  .object({
    version: z.literal(1).optional(),
    defaultAction: GovernanceActionSchema.default("allow"),
    rules: GovernanceRulesSchema.default([]),
  })
  .strict();

export type GovernancePolicyInput = z.input<typeof GovernancePolicySchema>;
export type GovernancePolicy = z.output<typeof GovernancePolicySchema>;

export type LegacyStreamRuleInput = {
  id: string;
  name: string;
  target: GovernanceTarget;
  toolName?: string;
  pattern: string;
  action: "remind" | "block";
  message: string;
};

export type LegacyToolApprovalInput = {
  mode: "off" | "write" | "exec" | "all";
  overrides?: Record<string, "ask" | "allow" | "deny">;
};

export type CompiledGovernanceRule = GovernanceRule & {
  source: "governance_rule" | "stream_rule";
  sourceOrder: number;
};

export type CompiledGovernancePolicy = {
  defaultAction: GovernanceAction;
  rules: CompiledGovernanceRule[];
  legacyToolApproval: LegacyToolApprovalInput | null;
};

export type GovernanceCompileInput = {
  streamRules?: readonly LegacyStreamRuleInput[] | null;
  toolApproval?: LegacyToolApprovalInput | null;
  governanceRules?: readonly GovernanceRuleInput[] | null;
  governancePolicy?:
    | GovernancePolicyInput
    | readonly GovernanceRuleInput[]
    | null;
  defaultAction?: GovernanceAction;
};

export function compileGovernancePolicy(
  input: GovernanceCompileInput,
): CompiledGovernancePolicy {
  const rules: CompiledGovernanceRule[] = [];
  let sourceOrder = 0;

  let defaultAction: GovernanceAction = input.defaultAction ?? "allow";
  let policyRules: readonly GovernanceRuleInput[] = [];

  if (Array.isArray(input.governancePolicy)) {
    policyRules = input.governancePolicy;
  } else if (
    input.governancePolicy &&
    typeof input.governancePolicy === "object"
  ) {
    const parsedPolicy = GovernancePolicySchema.parse(input.governancePolicy);
    if (input.defaultAction === undefined) {
      defaultAction = parsedPolicy.defaultAction;
    }
    policyRules = parsedPolicy.rules;
  }

  for (const rawRule of [...(input.governanceRules ?? []), ...policyRules]) {
    const parsed = GovernanceRuleSchema.parse(rawRule);
    rules.push({
      ...parsed,
      source: "governance_rule",
      sourceOrder: sourceOrder++,
    });
  }

  for (const streamRule of input.streamRules ?? []) {
    const parsed = LegacyStreamGovernanceRuleSchema.parse({
      id: `stream:${streamRule.id}`,
      name: streamRule.name,
      target: streamRule.target,
      toolName: streamRule.toolName,
      pattern: streamRule.pattern,
      action: streamRule.action,
      message: streamRule.message,
      priority: 100,
    });
    rules.push({
      ...parsed,
      source: "stream_rule",
      sourceOrder: sourceOrder++,
    });
  }

  rules.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.sourceOrder - b.sourceOrder;
  });

  return {
    defaultAction,
    rules,
    legacyToolApproval: input.toolApproval ?? null,
  };
}

export type GovernanceEntryKind =
  | "chat"
  | "work"
  | "a2a"
  | "trigger"
  | "channel"
  | "external_app"
  | "mcp_gateway"
  | (string & {});

export type GovernanceEvaluationInput = {
  target?: GovernanceTarget;
  toolName?: string;
  deploymentId?: string | null;
  argumentsObj?: Record<string, unknown> | null;
  text?: string;
  entryKind?: GovernanceEntryKind;
};

export type GovernanceMatch = {
  ruleId: string;
  ruleName: string;
  action: GovernanceAction;
  target: GovernanceTarget;
  source: "governance_rule" | "stream_rule" | "tool_approval" | "builtin";
  priority: number;
  message?: string;
  matchedText?: string;
};

export type GovernanceEvaluationResult = {
  action: GovernanceAction;
  matchedRules: GovernanceMatch[];
  reason?: string;
  reminderMessage?: string;
};
