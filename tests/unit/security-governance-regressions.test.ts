// @vitest-environment node
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { PI_SDK_VERSION } from "@/lib/agents/pi-version";
import { AgentRevisionConfigSchema } from "@/lib/agents/revision-types";
import {
  StoredStreamRulesSchema,
  StreamRulesSchema,
} from "@/lib/agents/stream-rules";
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
  evaluateToolGovernance,
  matchGovernanceToolName,
} from "@/lib/governance/evaluate";
import { assertSafeDemoSeedEnvironment } from "../../scripts/demo-seed.mjs";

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

  it("keeps historical published streamRules readable and enforceable while keeping writes strict", () => {
    const legacyRules = [
      {
        id: "legacy-adj-1",
        name: "Legacy adjacent repeat",
        target: "tool_call" as const,
        toolName: "bash",
        pattern: "[a-z]+\\s+\\w+\\d+",
        action: "block" as const,
        message: "Legacy rule triggered.",
      },
      {
        id: "legacy-adj-2",
        name: "Legacy adjacent token",
        target: "assistant_text" as const,
        pattern: "\\w+\\d+",
        action: "remind" as const,
        message: "Legacy text reminder.",
      },
    ];

    // Strict write-time schema rejects patterns newly disallowed by isSafeGovernancePattern.
    expect(isSafeGovernancePattern(legacyRules[0].pattern)).toBe(false);
    expect(StreamRulesSchema.safeParse(legacyRules).success).toBe(false);

    // Stored schema accepts legacy valid patterns.
    expect(StoredStreamRulesSchema.safeParse(legacyRules).success).toBe(true);

    // Historical revision config still parses cleanly.
    const parsedRevision = AgentRevisionConfigSchema.safeParse({
      schemaVersion: 1,
      runtimeKind: "pi-sdk",
      systemPrompt: "sys",
      providerId: "prov_1",
      model: "gpt-4o-mini",
      modelProviderIds: ["prov_1"],
      maxSteps: 10,
      streamRules: legacyRules,
      disabledBuiltinTools: [],
      sandboxTemplateId: null,
      environment: {
        kind: "docker",
        image: `ghcr.io/example/sandbox@sha256:${"0".repeat(64)}`,
        network: "isolated",
        piVersion: PI_SDK_VERSION,
        initialSnapshot: null,
        credentialReferences: [],
      },
      externalSandboxes: [],
      skills: [],
      knowledgeBaseIds: [],
      packages: [],
      mcpGrants: [],
      a2a: {
        inboundEnabled: false,
        outboundEnabled: false,
        policy: { schemaVersion: 1, targets: [] },
      },
    });
    expect(parsedRevision.success).toBe(true);

    // Compiled policy evaluates legacy stream_rule entries instead of dropping them.
    const compiled = compileGovernancePolicy({ streamRules: legacyRules });
    expect(
      evaluateToolGovernance(compiled, {
        target: "tool_call",
        toolName: "bash",
        argumentsObj: { command: "rm temp123" },
        entryKind: "chat",
      }),
    ).toMatchObject({
      action: "block",
      reason: "Legacy rule triggered.",
    });
    expect(
      evaluateToolGovernance(compiled, {
        target: "assistant_text",
        text: "code123",
        entryKind: "chat",
      }),
    ).toMatchObject({
      action: "remind",
      reminderMessage: "Legacy text reminder.",
    });

    // Truly unsafe and invalid regexes remain rejected even by StoredStreamRulesSchema.
    for (const badPattern of ["(a+)+$", ".*foo.*", "\\1", "[invalid"]) {
      expect(
        StoredStreamRulesSchema.safeParse([
          {
            id: "bad",
            name: "Bad",
            target: "assistant_text",
            pattern: badPattern,
            action: "remind",
            message: "msg",
          },
        ]).success,
      ).toBe(false);
    }
  });

  it("refuses demo seed on production or non-local databases unless explicitly opted in", () => {
    expect(() =>
      assertSafeDemoSeedEnvironment({
        NODE_ENV: "production",
        DATABASE_URL: "postgresql://mcp:mcp@127.0.0.1:5432/toolplane",
      }),
    ).toThrow(/production/i);

    expect(() =>
      assertSafeDemoSeedEnvironment({
        NODE_ENV: "development",
        DATABASE_URL: "postgresql://mcp:mcp@db.internal.example:5432/toolplane",
      }),
    ).toThrow(/non-local/i);

    expect(() =>
      assertSafeDemoSeedEnvironment({
        NODE_ENV: "production",
        DATABASE_URL: "postgresql://mcp:mcp@db.internal.example:5432/toolplane",
        TOOLPLANE_ALLOW_NONLOCAL_DEMO_SEED: "1",
      }),
    ).toThrow(/production/i);

    for (const url of [
      "postgresql://mcp:mcp@localhost:5432/toolplane",
      "postgresql://mcp:mcp@127.0.0.1:5432/toolplane",
      "postgresql://mcp:mcp@[::1]:5432/toolplane",
    ]) {
      expect(() =>
        assertSafeDemoSeedEnvironment({
          NODE_ENV: "development",
          DATABASE_URL: url,
        }),
      ).not.toThrow();
    }

    expect(() =>
      assertSafeDemoSeedEnvironment({
        NODE_ENV: "development",
        DATABASE_URL: "postgresql://mcp:mcp@db.disposable.test:5432/toolplane",
        TOOLPLANE_ALLOW_NONLOCAL_DEMO_SEED: "1",
      }),
    ).not.toThrow();
  });
});
