// @vitest-environment node
import { describe, expect, it } from "vitest";
import { isSafeGovernancePattern } from "@/lib/governance/contract";
import {
  assistantTextStreamRules,
  evaluateToolGovernance,
  extractGovernanceArgPath,
  matchGovernanceToolName,
  safeCompileGovernancePolicy,
  safeGovernanceRegexMatch,
} from "@/lib/governance/evaluate";

describe("governance pattern & arg matching", () => {
  it("matches exact and wildcard tool names", () => {
    expect(matchGovernanceToolName("bash", "bash")).toBe(true);
    expect(matchGovernanceToolName("bash", "bash_exec")).toBe(false);
    expect(matchGovernanceToolName("mcp__*", "mcp__github__create_issue")).toBe(
      true,
    );
    expect(matchGovernanceToolName("*delete*", "github_delete_repo")).toBe(
      true,
    );
    expect(matchGovernanceToolName("read_?", "read_a")).toBe(true);
    expect(matchGovernanceToolName("read_?", "read_ab")).toBe(false);
  });

  it("extracts nested argPath safely without prototype traversal", () => {
    const args = {
      command: "rm -rf /tmp/test",
      target: { env: "production", ports: [80, 443] },
    };

    expect(extractGovernanceArgPath(args, "command")).toEqual({
      found: true,
      text: "rm -rf /tmp/test",
    });
    expect(extractGovernanceArgPath(args, "target.env")).toEqual({
      found: true,
      text: "production",
    });
    expect(extractGovernanceArgPath(args, "target.ports.1")).toEqual({
      found: true,
      text: "443",
    });
    expect(extractGovernanceArgPath(args, "__proto__.polluted")).toEqual({
      found: false,
      text: null,
    });
    expect(extractGovernanceArgPath(args, "constructor.name")).toEqual({
      found: false,
      text: null,
    });
  });

  it("rejects unsafe or invalid regex patterns without throwing", () => {
    expect(isSafeGovernancePattern("(a+)+$")).toBe(false);
    expect(isSafeGovernancePattern("(\\w+)(\\w+)(\\w+)!")).toBe(false);
    expect(isSafeGovernancePattern("\\w+x?\\w+x?\\w+!")).toBe(false);
    expect(isSafeGovernancePattern("\\w+x{0,1}\\w+!")).toBe(false);
    expect(isSafeGovernancePattern("[invalid")).toBe(false);
    expect(safeGovernanceRegexMatch("(a+)+$", "aaaaaaaa!")).toBeNull();
    expect(safeGovernanceRegexMatch("[invalid", "anything")).toBeNull();
    expect(isSafeGovernancePattern("rm\\s+-rf\\s+/")).toBe(true);
    expect(isSafeGovernancePattern("https?://[a-z]+\\.[a-z]+")).toBe(true);
    expect(isSafeGovernancePattern("(\\w+)-(\\w+)")).toBe(true);
    expect(safeGovernanceRegexMatch("\\bproduction\\b", "env=production")).toBe(
      "production",
    );
  });
});

describe("safeCompileGovernancePolicy & evaluateToolGovernance", () => {
  it("fails closed when an explicit governancePolicy object is malformed", () => {
    const compiled = safeCompileGovernancePolicy({
      governancePolicy: { defaultAction: "not-a-valid-action" },
    });
    const res = evaluateToolGovernance(compiled, {
      target: "tool_call",
      toolName: "list_items",
      entryKind: "mcp_gateway",
    });
    expect(res.action).toBe("block");
  });

  it("applies precedence block > ask > remind > allow regardless of rule order", () => {
    const compiled = safeCompileGovernancePolicy({
      governanceRules: [
        {
          id: "r-remind",
          name: "Remind bash",
          target: "tool_call",
          toolName: "bash",
          action: "remind",
          message: "Double-check command.",
        },
        {
          id: "r-ask",
          name: "Ask rm",
          target: "tool_call",
          toolName: "bash",
          argPath: "command",
          pattern: "\\brm\\b",
          action: "ask",
          message: "Confirm delete.",
        },
        {
          id: "r-block",
          name: "Block root wipe",
          target: "tool_call",
          toolName: "bash",
          argPath: "command",
          pattern: "rm\\s+-rf\\s+/",
          action: "block",
          message: "Root deletion forbidden.",
        },
      ],
    });

    const blocked = evaluateToolGovernance(compiled, {
      target: "tool_call",
      toolName: "bash",
      argumentsObj: { command: "rm -rf /etc" },
      entryKind: "chat",
    });
    expect(blocked.action).toBe("block");
    expect(blocked.reason).toBe("Root deletion forbidden.");

    const asked = evaluateToolGovernance(compiled, {
      target: "tool_call",
      toolName: "bash",
      argumentsObj: { command: "rm old.log" },
      entryKind: "chat",
    });
    expect(asked.action).toBe("ask");

    const reminded = evaluateToolGovernance(compiled, {
      target: "tool_call",
      toolName: "bash",
      argumentsObj: { command: "ls -la" },
      entryKind: "chat",
    });
    expect(reminded.action).toBe("remind");
    expect(reminded.reminderMessage).toBe("Double-check command.");
  });

  it("scopes rules by deploymentId and matches originalToolName for MCP calls", () => {
    const compiled = safeCompileGovernancePolicy({
      governanceRules: [
        {
          id: "dep-1-block",
          name: "Block prod delete on dep-1",
          target: "tool_call",
          deploymentId: "dep_1",
          toolName: "*delete*",
          argPath: "env",
          pattern: "^prod$",
          action: "block",
          message: "Blocked on prod dep_1",
        },
      ],
    });

    const hit = evaluateToolGovernance(compiled, {
      target: "tool_call",
      toolName: "mcp__s0_t1__delete_record",
      originalToolName: "delete_record",
      deploymentId: "dep_1",
      argumentsObj: { env: "prod" },
      entryKind: "chat",
    });
    expect(hit.action).toBe("block");

    const differentDeployment = evaluateToolGovernance(compiled, {
      target: "tool_call",
      toolName: "mcp__s0_t1__delete_record",
      originalToolName: "delete_record",
      deploymentId: "dep_2",
      argumentsObj: { env: "prod" },
      entryKind: "chat",
    });
    expect(differentDeployment.action).toBe("allow");
  });

  it("blocks feedback tool in unattended contexts and asks interactively", () => {
    const compiled = safeCompileGovernancePolicy({});

    const interactive = evaluateToolGovernance(compiled, {
      target: "tool_call",
      toolName: "toolplane_feedback",
      entryKind: "chat",
    });
    expect(interactive.action).toBe("ask");

    const unattendedA2A = evaluateToolGovernance(compiled, {
      target: "tool_call",
      toolName: "toolplane_feedback",
      entryKind: "a2a",
    });
    expect(unattendedA2A.action).toBe("block");

    const unattendedTrigger = evaluateToolGovernance(compiled, {
      target: "tool_call",
      toolName: "toolplane_feedback",
      entryKind: "trigger",
    });
    expect(unattendedTrigger.action).toBe("block");
  });

  it("filters only assistant_text rules into pi-sdk streamRules without duplicating tool_call rules", () => {
    const streamRules = assistantTextStreamRules({
      streamRules: [
        {
          id: "legacy-1",
          name: "Legacy text",
          target: "assistant_text",
          pattern: "SECRET",
          action: "remind",
          message: "Do not leak secrets.",
        },
      ],
      governanceRules: [
        {
          id: "gov-tool",
          name: "Tool rule",
          target: "tool_call",
          toolName: "bash",
          action: "block",
          message: "No bash",
        },
        {
          id: "gov-text",
          name: "Text rule",
          target: "assistant_text",
          pattern: "TODO",
          action: "remind",
          message: "Finish TODOs",
        },
      ],
    });

    expect(streamRules.map((r) => r.id)).toEqual(["legacy-1", "gov-text"]);
    expect(streamRules.every((r) => r.target === "assistant_text")).toBe(true);
  });
});
