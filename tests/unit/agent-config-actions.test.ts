// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentConfigurationError } from "@/lib/agents/agent-mutation-guards";

const mocks = vi.hoisted(() => ({
  actionScope: vi.fn(),
  isManageableAgent: vi.fn(),
  getProvider: vi.fn(),
  createConfiguredAgent: vi.fn(),
  updateAgent: vi.fn(),
  setAgentTools: vi.fn(),
  updateAgentModelSelection: vi.fn(),
  revalidatePath: vi.fn(),
  redirect: vi.fn(),
}));

vi.mock("@/lib/workspace/action-scope", () => ({
  actionScope: mocks.actionScope,
}));
vi.mock("@/lib/agents/action-access", () => ({
  isManageableAgent: mocks.isManageableAgent,
}));
vi.mock("@/lib/agents/queries", () => ({
  getProvider: mocks.getProvider,
}));
vi.mock("@/lib/agents/mutations", () => ({
  createConfiguredAgent: mocks.createConfiguredAgent,
  cloneAgent: vi.fn(),
}));
vi.mock("@/lib/agents/agent-draft-mutations", () => ({
  updateAgent: mocks.updateAgent,
  setAgentTools: mocks.setAgentTools,
  updateAgentModelSelection: mocks.updateAgentModelSelection,
}));
vi.mock("@/lib/agents/agent-execution-gate", () => ({
  AgentExecutionBusyError: class extends Error {},
  withAgentDraftLease: async (_id: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));

import {
  createAgentAction,
  updateAgentAction,
  updateAgentModelAction,
} from "@/lib/agents/config-actions";

function form(entries: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(entries)) data.set(key, value);
  return data;
}

describe("agent config actions error codes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.actionScope.mockResolvedValue({
      user: { id: "user-1" },
      ws: { id: "ws-1" },
    });
    mocks.isManageableAgent.mockResolvedValue(true);
    mocks.setAgentTools.mockResolvedValue(undefined);
  });

  it("returns AGENT_MODEL_UNAVAILABLE when saving an agent with a dropped model", async () => {
    mocks.updateAgent.mockRejectedValueOnce(
      new AgentConfigurationError(
        "Unknown or unavailable model: MiniMax-M3",
        "AGENT_MODEL_UNAVAILABLE",
      ),
    );

    const result = await updateAgentAction(
      {},
      form({
        workspace: "team",
        agentId: "agent-1",
        name: "TAPD",
        providerId: "prov-1",
        model: "MiniMax-M3",
      }),
    );

    expect(result).toEqual({ error: "AGENT_MODEL_UNAVAILABLE" });
  });

  it("returns AGENT_ADVISOR_INVALID when advisor validation fails", async () => {
    mocks.updateAgent.mockRejectedValueOnce(
      new AgentConfigurationError("AGENT_ADVISOR_INVALID"),
    );

    const result = await updateAgentAction(
      {},
      form({
        workspace: "team",
        agentId: "agent-1",
        name: "TAPD",
      }),
    );

    expect(result).toEqual({ error: "AGENT_ADVISOR_INVALID" });
  });

  it("returns AGENT_MODEL_UNAVAILABLE when quick model switch targets a dropped model", async () => {
    mocks.updateAgentModelSelection.mockRejectedValueOnce(
      new AgentConfigurationError(
        "Unknown or unavailable model: MiniMax-M3",
        "AGENT_MODEL_UNAVAILABLE",
      ),
    );

    const result = await updateAgentModelAction(
      {},
      form({
        workspace: "team",
        agentId: "agent-1",
        providerId: "prov-1",
        model: "MiniMax-M3",
      }),
    );

    expect(result).toEqual({ error: "AGENT_MODEL_UNAVAILABLE" });
  });

  it("returns AGENT_MODEL_UNAVAILABLE when creating an agent with an unavailable model", async () => {
    mocks.getProvider.mockResolvedValueOnce({
      id: "prov-1",
      models: ["claude-sonnet-5"],
    });

    const result = await createAgentAction(
      {},
      form({
        workspace: "team",
        name: "TAPD",
        providerId: "prov-1",
        model: "MiniMax-M3",
      }),
    );

    expect(result).toEqual({ error: "AGENT_MODEL_UNAVAILABLE" });
    expect(mocks.createConfiguredAgent).not.toHaveBeenCalled();
  });
});
