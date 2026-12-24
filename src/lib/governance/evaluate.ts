import { isLegacySafeStreamPattern } from "@/lib/agents/stream-rules";
import {
  compileGovernancePolicy,
  GOVERNANCE_ACTION_PRECEDENCE,
  GovernancePolicySchema,
  GovernanceRulesSchema,
  isSafeGovernancePattern,
  type CompiledGovernancePolicy,
  type GovernanceAction,
  type GovernanceCompileInput,
  type GovernanceEvaluationInput,
  type GovernanceEvaluationResult,
  type GovernanceMatch,
  type LegacyStreamRuleInput,
  type LegacyToolApprovalInput,
} from "./contract";
import {
  isFeedbackToolName,
  toolApprovalDecision,
} from "@/lib/agents/tool-approval-policy";

export type ToolGovernanceEvaluationInput = GovernanceEvaluationInput & {
  originalToolName?: string;
};

export function matchGovernanceToolName(
  pattern: string,
  toolName: string,
): boolean {
  if (!pattern || !toolName) return false;
  if (!pattern.includes("*") && !pattern.includes("?")) {
    return pattern === toolName;
  }
  let pIdx = 0;
  let tIdx = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (tIdx < toolName.length) {
    if (
      pIdx < pattern.length &&
      (pattern[pIdx] === "?" || pattern[pIdx] === toolName[tIdx])
    ) {
      pIdx++;
      tIdx++;
    } else if (pIdx < pattern.length && pattern[pIdx] === "*") {
      starIdx = pIdx;
      matchIdx = tIdx;
      pIdx++;
    } else if (starIdx !== -1) {
      pIdx = starIdx + 1;
      matchIdx++;
      tIdx = matchIdx;
    } else {
      return false;
    }
  }
  while (pIdx < pattern.length && pattern[pIdx] === "*") {
    pIdx++;
  }
  return pIdx === pattern.length;
}

const FORBIDDEN_ARG_SEGMENTS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export function extractGovernanceArgPath(
  obj: unknown,
  argPath: string,
): { found: boolean; text: string | null } {
  if (!obj || typeof obj !== "object") {
    return { found: false, text: null };
  }
  const segments = argPath.split(".");
  if (
    segments.some(
      (segment) => segment.length === 0 || FORBIDDEN_ARG_SEGMENTS.has(segment),
    )
  ) {
    return { found: false, text: null };
  }
  let current: unknown = obj;
  for (const segment of segments) {
    if (
      current === null ||
      current === undefined ||
      typeof current !== "object"
    ) {
      return { found: false, text: null };
    }
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return { found: false, text: null };
      const index = Number(segment);
      if (index < 0 || index >= current.length) {
        return { found: false, text: null };
      }
      current = current[index];
    } else {
      const record = current as Record<string, unknown>;
      if (!Object.hasOwn(record, segment)) {
        return { found: false, text: null };
      }
      current = record[segment];
    }
  }
  if (current === undefined) {
    return { found: false, text: null };
  }
  if (typeof current === "string") {
    return { found: true, text: current };
  }
  try {
    return { found: true, text: JSON.stringify(current) ?? String(current) };
  } catch {
    return { found: true, text: String(current) };
  }
}

export function safeGovernanceRegexMatch(
  pattern: string,
  text: string,
  options?: { allowLegacyStreamPattern?: boolean },
): string | null {
  const safe = options?.allowLegacyStreamPattern
    ? isLegacySafeStreamPattern(pattern)
    : isSafeGovernancePattern(pattern);
  if (!safe) return null;
  try {
    const regex = new RegExp(pattern);
    const match = regex.exec(text);
    return match ? match[0] : null;
  } catch {
    return null;
  }
}

export type SafeGovernanceCompileInput = {
  streamRules?: GovernanceCompileInput["streamRules"];
  toolApproval?: GovernanceCompileInput["toolApproval"];
  governanceRules?: unknown;
  governancePolicy?: unknown;
  defaultAction?: GovernanceCompileInput["defaultAction"];
};

export function safeCompileGovernancePolicy(
  input: SafeGovernanceCompileInput,
): CompiledGovernancePolicy {
  const safeGovernanceRules = Array.isArray(input.governanceRules)
    ? GovernanceRulesSchema.safeParse(input.governanceRules)
    : null;
  const safePolicy =
    input.governancePolicy !== undefined && input.governancePolicy !== null
      ? Array.isArray(input.governancePolicy)
        ? GovernanceRulesSchema.safeParse(input.governancePolicy)
        : GovernancePolicySchema.safeParse(input.governancePolicy)
      : null;

  if (safePolicy && !safePolicy.success) {
    // Fail closed if an explicit deployment governance policy is malformed.
    return compileGovernancePolicy({
      defaultAction: "block",
    });
  }

  return compileGovernancePolicy({
    streamRules: input.streamRules,
    toolApproval: input.toolApproval,
    governanceRules: safeGovernanceRules?.success
      ? safeGovernanceRules.data
      : undefined,
    governancePolicy: safePolicy?.success ? safePolicy.data : undefined,
    defaultAction: input.defaultAction,
  });
}

export function evaluateToolGovernance(
  policy: CompiledGovernancePolicy,
  input: ToolGovernanceEvaluationInput,
): GovernanceEvaluationResult {
  const target = input.target ?? "tool_call";
  const toolName = input.toolName ?? "";
  const unattended = input.entryKind === "a2a" || input.entryKind === "trigger";
  const isGateway = input.entryKind === "mcp_gateway";
  const matchedRules: GovernanceMatch[] = [];

  if (
    target === "tool_call" &&
    !isGateway &&
    toolName &&
    isFeedbackToolName(toolName)
  ) {
    matchedRules.push({
      ruleId: "builtin:feedback",
      ruleName: "Feedback Approval",
      action: unattended ? "block" : "ask",
      target: "tool_call",
      source: "builtin",
      priority: -1,
      message: unattended
        ? "Feedback tool requires interactive user approval."
        : "User approval required before submitting feedback.",
    });
  }

  const serializedArgs =
    input.argumentsObj !== undefined && input.argumentsObj !== null
      ? (() => {
          try {
            return JSON.stringify(input.argumentsObj);
          } catch {
            return input.text ?? "";
          }
        })()
      : (input.text ?? "");

  for (const rule of policy.rules) {
    if (rule.target !== target) continue;

    const regexOptions =
      rule.source === "stream_rule"
        ? { allowLegacyStreamPattern: true }
        : undefined;

    if (target === "assistant_text") {
      if (!rule.pattern) continue;
      const matchedText = safeGovernanceRegexMatch(
        rule.pattern,
        input.text ?? "",
        regexOptions,
      );
      if (matchedText === null) continue;
      matchedRules.push({
        ruleId: rule.id,
        ruleName: rule.name,
        action: rule.action,
        target: rule.target,
        source: rule.source,
        priority: rule.priority,
        ...(rule.message ? { message: rule.message } : {}),
        matchedText,
      });
      continue;
    }

    // target === "tool_call"
    if (
      rule.deploymentId !== undefined &&
      rule.deploymentId !== input.deploymentId
    ) {
      continue;
    }
    if (rule.toolName !== undefined) {
      const matchedDirect = matchGovernanceToolName(rule.toolName, toolName);
      const matchedOriginal = input.originalToolName
        ? matchGovernanceToolName(rule.toolName, input.originalToolName)
        : false;
      if (!matchedDirect && !matchedOriginal) continue;
    }

    let matchedText: string | undefined;
    if (rule.argPath !== undefined) {
      if (input.argumentsObj && typeof input.argumentsObj === "object") {
        const extracted = extractGovernanceArgPath(
          input.argumentsObj,
          rule.argPath,
        );
        if (!extracted.found || extracted.text === null) continue;
        if (rule.pattern !== undefined) {
          const hit = safeGovernanceRegexMatch(
            rule.pattern,
            extracted.text,
            regexOptions,
          );
          if (hit === null) continue;
          matchedText = hit;
        }
      } else if (rule.pattern !== undefined && input.text !== undefined) {
        const hit = safeGovernanceRegexMatch(
          rule.pattern,
          input.text,
          regexOptions,
        );
        if (hit === null) continue;
        matchedText = hit;
      } else {
        continue;
      }
    } else if (rule.pattern !== undefined) {
      const hit = safeGovernanceRegexMatch(
        rule.pattern,
        serializedArgs,
        regexOptions,
      );
      if (hit === null) continue;
      matchedText = hit;
    }

    matchedRules.push({
      ruleId: rule.id,
      ruleName: rule.name,
      action: rule.action,
      target: rule.target,
      source: rule.source,
      priority: rule.priority,
      ...(rule.message ? { message: rule.message } : {}),
      ...(matchedText !== undefined ? { matchedText } : {}),
    });
  }

  if (
    target === "tool_call" &&
    policy.legacyToolApproval &&
    !unattended &&
    toolName &&
    (isGateway || !isFeedbackToolName(toolName))
  ) {
    const legacy = toolApprovalDecision(policy.legacyToolApproval, toolName);
    if (legacy !== "allow") {
      const mappedAction: GovernanceAction =
        legacy === "deny" ? "block" : "ask";
      const hasOverride =
        policy.legacyToolApproval.overrides &&
        Object.hasOwn(policy.legacyToolApproval.overrides, toolName);
      matchedRules.push({
        ruleId: hasOverride
          ? `tool_approval:override:${toolName}`
          : `tool_approval:mode:${policy.legacyToolApproval.mode}`,
        ruleName: "Tool Approval Policy",
        action: mappedAction,
        target: "tool_call",
        source: "tool_approval",
        priority: 100,
        message:
          mappedAction === "block"
            ? `Tool '${toolName}' is denied by tool approval policy.`
            : `Tool '${toolName}' requires approval.`,
      });
    }
  }

  if (matchedRules.length === 0) {
    return {
      action: policy.defaultAction,
      matchedRules: [],
      ...(policy.defaultAction === "block"
        ? { reason: "Blocked by default tool governance policy." }
        : policy.defaultAction === "ask"
          ? { reason: "Approval required by default tool governance policy." }
          : {}),
    };
  }

  let winner = matchedRules[0];
  for (const candidate of matchedRules.slice(1)) {
    const diff =
      GOVERNANCE_ACTION_PRECEDENCE[candidate.action] -
      GOVERNANCE_ACTION_PRECEDENCE[winner.action];
    if (diff > 0 || (diff === 0 && candidate.priority < winner.priority)) {
      winner = candidate;
    }
  }

  const reminderMessages =
    winner.action === "remind"
      ? [
          ...new Set(
            matchedRules
              .filter((m) => m.action === "remind" && m.message)
              .map((m) => m.message as string),
          ),
        ]
      : [];

  return {
    action: winner.action,
    matchedRules,
    ...(winner.action === "block"
      ? {
          reason:
            winner.message ??
            `Tool '${toolName}' blocked by governance rule '${winner.ruleName}'.`,
        }
      : {}),
    ...(winner.action === "ask"
      ? {
          reason:
            winner.message ??
            `Tool '${toolName}' requires approval (${winner.ruleName}).`,
        }
      : {}),
    ...(reminderMessages.length > 0
      ? { reminderMessage: reminderMessages.join("\n\n") }
      : {}),
  };
}

export function assistantTextStreamRules(input: {
  streamRules?: readonly LegacyStreamRuleInput[] | null;
  governanceRules?: unknown;
}): LegacyStreamRuleInput[] {
  const result: LegacyStreamRuleInput[] = [];
  const seen = new Set<string>();
  for (const rule of input.streamRules ?? []) {
    if (seen.has(rule.id)) continue;
    seen.add(rule.id);
    result.push(rule);
  }
  const parsed = Array.isArray(input.governanceRules)
    ? GovernanceRulesSchema.safeParse(input.governanceRules)
    : null;
  if (parsed?.success) {
    for (const rule of parsed.data) {
      if (
        rule.target !== "assistant_text" ||
        rule.action !== "remind" ||
        !rule.pattern
      ) {
        continue;
      }
      if (seen.has(rule.id)) continue;
      seen.add(rule.id);
      result.push({
        id: rule.id,
        name: rule.name,
        target: "assistant_text",
        pattern: rule.pattern,
        action: "remind",
        message: rule.message ?? rule.name,
      });
    }
  }
  return result;
}

export type {
  CompiledGovernancePolicy,
  GovernanceAction,
  GovernanceCompileInput,
  GovernanceEvaluationInput,
  GovernanceEvaluationResult,
  GovernanceMatch,
  LegacyStreamRuleInput,
  LegacyToolApprovalInput,
};
