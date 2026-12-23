// @vitest-environment node
import { Task } from "@a2a-js/sdk";
import { describe, expect, it } from "vitest";
import {
  describeRuntimeFailure,
  parseRuntimeFailure,
  sessionToolServerFailure,
  taskRuntimeFailure,
  type RuntimeFailureTranslator,
} from "@/lib/agents/runtime-failure";
import {
  formatWorkFailure,
  parseWorkFailure,
  workFailureText,
} from "@/lib/work/failures";

describe("runtime failure boundaries", () => {
  it.each(["PI_UNREGISTERED", "MCP_UNREGISTERED", "OMP_UNREGISTERED"])(
    "rejects unregistered tokens (%s)",
    (code) => {
      expect(parseRuntimeFailure(`${code}: PROVIDER_ERROR`)).toBeUndefined();
    },
  );

  it("only retains allowlisted reason details", () => {
    expect(
      parseRuntimeFailure(
        "PI_SDK_MODEL_FAILED: HTTP_429 RETRIED_2. Diagnostic",
      ),
    ).toEqual({
      code: "PI_SDK_MODEL_FAILED",
      reason: "HTTP_429 RETRIED_2",
    });
    expect(
      parseRuntimeFailure(
        "PI_MCP_TOOLS_UNAVAILABLE: MCP_UNREGISTERED private detail",
      ),
    ).toEqual({
      code: "PI_MCP_TOOLS_UNAVAILABLE",
    });
  });

  it("does not blame the Agent's MCP settings for servers ToolPlane attached", () => {
    const codeFor = (server: { deploymentId: string; sandboxId?: string }) =>
      parseRuntimeFailure(sessionToolServerFailure(server, "MCP_UNREACHABLE"))
        ?.code;

    expect(codeFor({ deploymentId: "toolplane-runtime" })).toBe(
      "PI_RUNTIME_TOOLS_UNAVAILABLE",
    );
    expect(codeFor({ deploymentId: "dep-1", sandboxId: "sandbox-1" })).toBe(
      "PI_SANDBOX_TOOLS_UNAVAILABLE",
    );
    expect(codeFor({ deploymentId: "dep-1" })).toBe("PI_MCP_TOOLS_UNAVAILABLE");
  });

  it("reads retired OMP ledger entries without admitting them as new failures", () => {
    const message = "OMP_MODEL_FAILED: TIMEOUT";
    expect(parseRuntimeFailure(message)).toBeUndefined();
    expect(
      taskRuntimeFailure(
        Task.fromJSON({
          status: {
            state: "TASK_STATE_FAILED",
            message: { parts: [{ text: message }] },
          },
        }),
      ),
    ).toEqual({ code: "OMP_MODEL_FAILED", reason: "TIMEOUT" });
  });

  it("extracts allowlisted MCP reasons even when followed by sentence punctuation", () => {
    const keys = new Set([
      "PI_MCP_TOOLS_UNAVAILABLE",
      "mcpUnavailableReasons.MCP_AGENT_SANDBOX_UNSUPPORTED",
      "mcpUnavailableReasons.MCP_CREDENTIAL_REQUIRED",
      "mcpUnavailableReasons.MCP_UNREACHABLE",
    ]);
    const t: RuntimeFailureTranslator = Object.assign(
      (key: string, values?: Record<string, string | number>) =>
        values ? `${key}:${JSON.stringify(values)}` : key,
      { has: (key: string) => keys.has(key) },
    );

    expect(
      describeRuntimeFailure(
        t,
        "PI_MCP_TOOLS_UNAVAILABLE: MCP_AGENT_SANDBOX_UNSUPPORTED. Agent task execution failed. No automatic replay was performed.",
      ),
    ).toEqual({
      code: "PI_MCP_TOOLS_UNAVAILABLE",
      text: 'PI_MCP_TOOLS_UNAVAILABLE:{"reason":"mcpUnavailableReasons.MCP_AGENT_SANDBOX_UNSUPPORTED"}',
    });

    expect(
      describeRuntimeFailure(
        t,
        "PI_MCP_TOOLS_UNAVAILABLE: MCP_CREDENTIAL_REQUIRED TAPD",
      ),
    ).toEqual({
      code: "PI_MCP_TOOLS_UNAVAILABLE",
      text: 'PI_MCP_TOOLS_UNAVAILABLE:{"reason":"mcpUnavailableReasons.MCP_CREDENTIAL_REQUIRED"}',
    });

    expect(
      describeRuntimeFailure(
        t,
        "PI_MCP_TOOLS_UNAVAILABLE: MCP_UNREGISTERED. Agent task execution failed.",
      ),
    ).toEqual({
      code: "PI_MCP_TOOLS_UNAVAILABLE",
      text: 'PI_MCP_TOOLS_UNAVAILABLE:{"reason":"mcpUnavailableReasons.MCP_UNREACHABLE"}',
    });
  });

  it("parses, formats, and projects Work failures with allowlisted reasons", () => {
    expect(parseWorkFailure("PI_MCP_TOOLS_UNAVAILABLE")).toEqual({
      code: "PI_MCP_TOOLS_UNAVAILABLE",
    });
    expect(
      parseWorkFailure(
        "PI_MCP_TOOLS_UNAVAILABLE: MCP_AGENT_SANDBOX_UNSUPPORTED",
      ),
    ).toEqual({
      code: "PI_MCP_TOOLS_UNAVAILABLE",
      reason: "MCP_AGENT_SANDBOX_UNSUPPORTED",
    });
    expect(
      parseWorkFailure("PI_MCP_TOOLS_UNAVAILABLE: MCP_UNREGISTERED detail"),
    ).toBeNull();
    expect(
      formatWorkFailure({
        code: "PI_MCP_TOOLS_UNAVAILABLE",
        reason: "MCP_AGENT_SANDBOX_UNSUPPORTED",
      }),
    ).toBe("PI_MCP_TOOLS_UNAVAILABLE: MCP_AGENT_SANDBOX_UNSUPPORTED");
    expect(
      workFailureText(
        "PI_MCP_TOOLS_UNAVAILABLE: MCP_AGENT_SANDBOX_UNSUPPORTED",
      ),
    ).toBe("PI_MCP_TOOLS_UNAVAILABLE: MCP_AGENT_SANDBOX_UNSUPPORTED");
    expect(workFailureText("PI_MCP_TOOLS_UNAVAILABLE")).toBe(
      "A required MCP server is unavailable. Check the Agent's MCP settings.",
    );
    expect(workFailureText("untrusted free text")).toBe(
      "Work execution failed. Review the transcript, then resume it.",
    );
  });
});
