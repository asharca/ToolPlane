// @vitest-environment node
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { isReadOnlyToolCandidate } from "@/lib/auth/scoped-token";
import {
  compileDeploymentGovernancePolicy,
  evaluateAdapterToolGovernance,
} from "@/lib/execution/shared-tool-adapter";
import { isValidApprovalWebhookUrl } from "@/lib/external-apps/approval-webhook";
import {
  compileGovernancePolicy,
  isSafeGovernancePattern,
} from "@/lib/governance/contract";
import {
  assistantTextStreamRules,
  matchGovernanceToolName,
} from "@/lib/governance/evaluate";

describe("security & governance pure-logic regressions", () => {
  it("rejects unparenthesized adjacent quantifiers in isSafeGovernancePattern", () => {
    expect(isSafeGovernancePattern("\\w+\\w+\\w+\\w+\\w+\\w+\\w+\\w+!")).toBe(
      false,
    );
    expect(
      isSafeGovernancePattern("[a-z]+[a-z]+[a-z]+[a-z]+[a-z]+[a-z]+[a-z]+!"),
    ).toBe(false);
  });

  it("matches wildcard tool names in linear time without ReDoS", () => {
    const t0 = performance.now();
    const matched = matchGovernanceToolName(
      "*a*a*a*a*a*a*a*a*a*a*a*a*b",
      `${"a".repeat(25)}c`,
    );
    const elapsedMs = performance.now() - t0;
    expect(matched).toBe(false);
    expect(elapsedMs).toBeLessThan(50);
  });

  it("aligns shared-tool-adapter governance with evaluateToolGovernance and fails closed", () => {
    const globPolicy = compileGovernancePolicy({
      governancePolicy: {
        defaultAction: "allow",
        rules: [
          {
            id: "glob-delete",
            name: "Block delete globs",
            target: "tool_call",
            toolName: "*delete*",
            action: "block",
            message: "blocked delete",
          },
        ],
      },
    });
    expect(
      evaluateAdapterToolGovernance(globPolicy, {
        toolName: "github_delete_repo",
        deploymentId: "dep_1",
        argumentsObj: {},
      }).action,
    ).toBe("block");

    const protoPolicy = compileGovernancePolicy({
      governancePolicy: {
        defaultAction: "allow",
        rules: [
          {
            id: "proto-check",
            name: "Block proto object",
            target: "tool_call",
            argPath: "__proto__",
            pattern: "^\\{\\}$",
            action: "block",
            message: "blocked proto",
          },
        ],
      },
    });
    expect(
      evaluateAdapterToolGovernance(protoPolicy, {
        toolName: "read_item",
        deploymentId: "dep_1",
        argumentsObj: {},
      }).action,
    ).toBe("allow");

    const arrayPolicy = compileGovernancePolicy({
      governancePolicy: {
        defaultAction: "allow",
        rules: [
          {
            id: "array-target",
            name: "Block prod array element",
            target: "tool_call",
            toolName: "batch",
            argPath: "targets.1",
            pattern: "^prod$",
            action: "block",
            message: "blocked prod",
          },
        ],
      },
    });
    expect(
      evaluateAdapterToolGovernance(arrayPolicy, {
        toolName: "batch",
        deploymentId: "dep_1",
        argumentsObj: { targets: ["dev", "prod"] },
      }).action,
    ).toBe("block");

    const presencePolicy = compileGovernancePolicy({
      governancePolicy: {
        defaultAction: "allow",
        rules: [
          {
            id: "arg-presence",
            name: "Block when adminToken is present",
            target: "tool_call",
            toolName: "query",
            argPath: "adminToken",
            action: "block",
            message: "blocked adminToken",
          },
        ],
      },
    });
    expect(
      evaluateAdapterToolGovernance(presencePolicy, {
        toolName: "query",
        deploymentId: "dep_1",
        argumentsObj: { sql: "SELECT 1" },
      }).action,
    ).toBe("allow");

    const malformed = compileDeploymentGovernancePolicy({
      defaultAction: "invalid_mode",
    });
    expect(malformed?.defaultAction).toBe("block");
  });

  it("rejects mutating and execution verb variants in readonly tool classification", () => {
    for (const toolName of [
      "get_and_execute",
      "read_execute_sql",
      "query_execute",
      "list_creates_user",
      "search_modify_config",
      "check_invoke_webhook",
      "fetch_upsert_record",
      "get_and_rm",
    ]) {
      expect(isReadOnlyToolCandidate({ name: toolName })).toBe(false);
    }
  });

  it("blocks non-public IPv4/IPv6 approval webhook URLs when allowPrivate is false", () => {
    for (const url of [
      "https://[::127.0.0.1]/hook",
      "https://[::ffff:0:127.0.0.1]/hook",
      "https://[2002:7f00:1::]/hook",
      "https://[2001::1]/hook",
      "https://[fe00::1]/hook",
      "https://192.88.99.1/hook",
    ]) {
      expect(isValidApprovalWebhookUrl(url, { allowPrivate: false })).toBe(
        false,
      );
    }
  });

  it("does not coerce assistant_text allow rules into remind triggers", () => {
    const rules = assistantTextStreamRules({
      governanceRules: [
        {
          id: "allow-todo",
          name: "Allow TODO",
          target: "assistant_text",
          pattern: "TODO",
          action: "allow",
        },
      ],
    });
    expect(rules).toEqual([]);
  });
});
