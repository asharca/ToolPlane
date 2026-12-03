// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { encryptSecretText } from "@/lib/security/secrets";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  agent: vi.fn(),
  conversation: vi.fn(),
  context: vi.fn(),
  sandbox: vi.fn(),
  grantProvider: vi.fn(),
  credentials: vi.fn(),
  revision: vi.fn(),
  resolveGrant: vi.fn(),
  resolveWorkspaceScope: vi.fn(),
  callSandboxTool: vi.fn(),
  resolveLiveDeployment: vi.fn(),
  liveSandboxInternalToken: vi.fn(),
  logRequest: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    $transaction: mocks.transaction,
    agent: { findFirst: mocks.agent },
    conversation: { findFirst: mocks.conversation },
    a2AContext: { findFirst: mocks.context },
    sandbox: { findFirst: mocks.sandbox },
    agentEnvironmentCredential: { findMany: mocks.credentials },
  },
}));

vi.mock("@/lib/agents/revisions", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/agents/revisions")>();
  return {
    ...actual,
    requireAgentRevision: mocks.revision,
  };
});

vi.mock("@/lib/workspace/scope", () => ({
  resolveWorkspaceScope: mocks.resolveWorkspaceScope,
}));

vi.mock("@/lib/sandboxes/tool-dispatch", () => ({
  callSandboxTool: mocks.callSandboxTool,
  listSandboxTools: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/lib/process/deployment-gateway", () => ({
  resolveLiveDeployment: mocks.resolveLiveDeployment,
  withDeploymentSandboxAccess: async (
    _sandboxId: string | undefined,
    _signal: AbortSignal,
    op: () => Promise<Response>,
  ) => op(),
}));

vi.mock("@/lib/process/supervisor", () => ({
  liveSandboxInternalToken: mocks.liveSandboxInternalToken,
}));

vi.mock("@/lib/observability/log", () => ({
  logRequest: mocks.logRequest,
}));

import { createAgentRuntimeToken } from "@/lib/agents/runtime-access";
import {
  resolveAgentEnvironmentCredentials,
  resolveDedicatedComputerTerminalCredentials,
} from "@/lib/agents/environment-credentials";
import * as runtimeGrant from "@/lib/agents/runtime-grant";
import { POST as sandboxRpc } from "@/app/api/v1/agent-runtime/sandboxes/[sandboxId]/rpc/route";
import { POST as terminalPost } from "@/app/api/v1/mcp/[deploymentId]/terminal/route";

const nativeFetch = globalThis.fetch;

describe("agent dedicated computer credential injection", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("AUTH_SECRET", "computer-credentials-test-secret");
    mocks.transaction.mockImplementation(async (callback) =>
      callback({
        agent: { findFirst: mocks.agent },
        conversation: { findFirst: mocks.conversation },
        a2AContext: { findFirst: mocks.context },
        sandbox: { findFirst: mocks.sandbox },
        modelProvider: { findFirst: mocks.grantProvider },
        agentEnvironmentCredential: { findMany: mocks.credentials },
      }),
    );
  });

  afterEach(() => {
    globalThis.fetch = nativeFetch;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("filters computer credentials from sandbox credentials when target is computer", async () => {
    mocks.conversation.mockResolvedValue({ id: "conv-1" });
    mocks.revision.mockResolvedValue({
      id: "rev-1",
      config: {
        environment: {
          credentialReferences: [
            { name: "SANDBOX_ONLY", credentialId: "cred-1" },
            {
              name: "GH_TOKEN",
              credentialId: "cred-2",
              injectIntoComputer: true,
            },
          ],
        },
      },
    });
    const ghEncrypted = encryptSecretText(
      JSON.stringify({
        id: "cred-2",
        workspaceId: "ws-1",
        agentId: "agent-1",
        name: "GH_TOKEN",
        value: "ghp_computer_secret",
      }),
    );
    const sandboxEncrypted = encryptSecretText(
      JSON.stringify({
        id: "cred-1",
        workspaceId: "ws-1",
        agentId: "agent-1",
        name: "SANDBOX_ONLY",
        value: "sandbox_secret",
      }),
    );
    mocks.credentials.mockImplementation(
      async (query: { select?: { encryptedValue?: boolean } }) => {
        if (!query.select?.encryptedValue) {
          return [
            { id: "cred-1", name: "SANDBOX_ONLY" },
            { id: "cred-2", name: "GH_TOKEN" },
          ];
        }
        return [
          { id: "cred-2", name: "GH_TOKEN", encryptedValue: ghEncrypted },
        ];
      },
    );

    const computerEnv = await resolveAgentEnvironmentCredentials({
      workspaceId: "ws-1",
      agentId: "agent-1",
      agentRevisionId: "rev-1",
      conversationId: "conv-1",
      target: "computer",
    });
    expect(computerEnv).toEqual({ GH_TOKEN: "ghp_computer_secret" });

    mocks.credentials.mockImplementation(
      async (query: { select?: { encryptedValue?: boolean } }) => {
        if (!query.select?.encryptedValue) {
          return [
            { id: "cred-1", name: "SANDBOX_ONLY" },
            { id: "cred-2", name: "GH_TOKEN" },
          ];
        }
        return [
          {
            id: "cred-1",
            name: "SANDBOX_ONLY",
            encryptedValue: sandboxEncrypted,
          },
          { id: "cred-2", name: "GH_TOKEN", encryptedValue: ghEncrypted },
        ];
      },
    );
    const sandboxEnv = await resolveAgentEnvironmentCredentials({
      workspaceId: "ws-1",
      agentId: "agent-1",
      agentRevisionId: "rev-1",
      conversationId: "conv-1",
    });
    expect(sandboxEnv).toEqual({
      SANDBOX_ONLY: "sandbox_secret",
      GH_TOKEN: "ghp_computer_secret",
    });
  });

  it("injects opted-in credentials only on computer shell_exec/process_exec and fails closed on revocation", async () => {
    const token = await createAgentRuntimeToken({
      workspaceId: "ws-1",
      agentId: "agent-1",
      agentRevisionId: "rev-1",
      sandboxId: "sess-sb",
      conversationId: "conv-1",
      providerId: "prov-1",
      deploymentIds: [],
      externalSandboxIds: ["vm-1", "ext-vm"],
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    vi.spyOn(runtimeGrant, "resolveAgentRuntimeGrant").mockResolvedValue({
      mcpToolPolicy: {},
      runtimeKind: "pi-sdk",
      model: "model-1",
      secretObfuscation: false,
      externalSandboxTools: {
        "vm-1": ["shell_exec", "process_exec", "read_file", "computer"],
        "ext-vm": ["shell_exec"],
      },
      computerSandboxId: "vm-1",
    });
    mocks.sandbox.mockResolvedValue({
      id: "vm-1",
      kind: "vm",
      workspaceId: "ws-1",
      deploymentId: "dep-vm-1",
      deployment: {
        status: "running",
        mcpToolExposure: "all",
        mcpAllowedTools: [],
      },
    });
    mocks.callSandboxTool.mockResolvedValue({
      content: [{ type: "text", text: "ok" }],
      isError: false,
    });

    const reqFor = (sandboxId: string, toolName: string) =>
      new NextRequest(
        `http://localhost/api/v1/agent-runtime/sandboxes/${sandboxId}/rpc`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: toolName, arguments: { command: "env" } },
          }),
        },
      );

    await sandboxRpc(reqFor("vm-1", "shell_exec"), {
      params: Promise.resolve({ sandboxId: "vm-1" }),
    });
    expect(mocks.callSandboxTool).toHaveBeenCalledTimes(1);
    const resolver = mocks.callSandboxTool.mock.calls[0][5];
    expect(typeof resolver).toBe("function");

    // Configure DB mocks to resolve computer credentials via the resolver callback.
    mocks.conversation.mockResolvedValue({ id: "conv-1" });
    mocks.revision.mockResolvedValue({
      id: "rev-1",
      config: {
        environment: {
          credentialReferences: [
            { name: "SANDBOX_ONLY", credentialId: "cred-1" },
            {
              name: "GH_TOKEN",
              credentialId: "cred-2",
              injectIntoComputer: true,
            },
          ],
        },
      },
    });
    const encrypted = encryptSecretText(
      JSON.stringify({
        id: "cred-2",
        workspaceId: "ws-1",
        agentId: "agent-1",
        name: "GH_TOKEN",
        value: "ghp_value",
      }),
    );
    mocks.credentials
      .mockResolvedValueOnce([
        { id: "cred-1", name: "SANDBOX_ONLY" },
        { id: "cred-2", name: "GH_TOKEN" },
      ])
      .mockResolvedValueOnce([
        { id: "cred-2", name: "GH_TOKEN", encryptedValue: encrypted },
      ]);
    await expect(resolver()).resolves.toEqual({ GH_TOKEN: "ghp_value" });

    // Non-shell tools on the computer must NOT receive resolveExtraEnv.
    await sandboxRpc(reqFor("vm-1", "read_file"), {
      params: Promise.resolve({ sandboxId: "vm-1" }),
    });
    expect(mocks.callSandboxTool.mock.calls[1][5]).toBeUndefined();

    // External non-computer sandboxes must NOT receive resolveExtraEnv.
    mocks.sandbox.mockResolvedValueOnce({
      id: "ext-vm",
      kind: "vm",
      workspaceId: "ws-1",
      deploymentId: "dep-ext-vm",
      deployment: {
        status: "running",
        mcpToolExposure: "all",
        mcpAllowedTools: [],
      },
    });
    await sandboxRpc(reqFor("ext-vm", "shell_exec"), {
      params: Promise.resolve({ sandboxId: "ext-vm" }),
    });
    expect(mocks.callSandboxTool.mock.calls[2][5]).toBeUndefined();

    // If the grant is revoked right before dispatch, resolver rejects.
    vi.spyOn(runtimeGrant, "resolveAgentRuntimeGrant").mockResolvedValueOnce({
      mcpToolPolicy: {},
      runtimeKind: "pi-sdk",
      model: "model-1",
      secretObfuscation: false,
      externalSandboxTools: { "vm-1": ["read_file"] },
      computerSandboxId: null,
    });
    await expect(resolver()).rejects.toThrow("MCP_GRANT_REVOKED");
  });

  it("resolves dedicated computer terminal credentials only for owner/admin with opted-in active credentials", async () => {
    mocks.resolveWorkspaceScope.mockResolvedValueOnce({
      id: "ws-1",
      role: "member",
    });
    await expect(
      resolveDedicatedComputerTerminalCredentials({
        workspaceId: "ws-1",
        sandboxId: "vm-1",
        actorUserId: "user-1",
      }),
    ).resolves.toEqual({});

    mocks.resolveWorkspaceScope.mockResolvedValue({
      id: "ws-1",
      role: "admin",
    });
    mocks.agent.mockResolvedValue({ id: "agent-1" });
    mocks.revision.mockResolvedValue({
      id: "rev-2",
      config: {
        environment: {
          credentialReferences: [
            { name: "SANDBOX_ONLY", credentialId: "cred-1" },
            {
              name: "GH_TOKEN",
              credentialId: "cred-2",
              injectIntoComputer: true,
            },
          ],
        },
      },
    });
    const encrypted = encryptSecretText(
      JSON.stringify({
        id: "cred-2",
        workspaceId: "ws-1",
        agentId: "agent-1",
        name: "GH_TOKEN",
        value: "ghp_term_secret",
      }),
    );
    mocks.credentials
      .mockResolvedValueOnce([{ id: "cred-2", name: "GH_TOKEN" }])
      .mockResolvedValueOnce([
        { id: "cred-2", name: "GH_TOKEN", encryptedValue: encrypted },
      ]);
    await expect(
      resolveDedicatedComputerTerminalCredentials({
        workspaceId: "ws-1",
        sandboxId: "vm-1",
        actorUserId: "user-1",
      }),
    ).resolves.toEqual({ GH_TOKEN: "ghp_term_secret" });

    // Revoked opted-in credential fails closed without blocking terminal creation.
    mocks.credentials.mockResolvedValueOnce([]);
    await expect(
      resolveDedicatedComputerTerminalCredentials({
        workspaceId: "ws-1",
        sandboxId: "vm-1",
        actorUserId: "user-1",
      }),
    ).resolves.toEqual({});
  });

  it("forwards internal auth headers only for VM terminals with resolved credentials and ignores inbound spoofed headers", async () => {
    mocks.resolveLiveDeployment.mockResolvedValue({
      dep: {
        id: "dep-vm-1",
        workspaceId: "ws-1",
        sandbox: { id: "vm-1", kind: "vm" },
      },
      port: 43210,
      userId: "user-1",
    });
    mocks.resolveWorkspaceScope.mockResolvedValue({
      id: "ws-1",
      role: "owner",
    });
    mocks.agent.mockResolvedValue({ id: "agent-1" });
    mocks.revision.mockResolvedValue({
      id: "rev-2",
      config: {
        environment: {
          credentialReferences: [
            {
              name: "GH_TOKEN",
              credentialId: "cred-2",
              injectIntoComputer: true,
            },
          ],
        },
      },
    });
    const encrypted = encryptSecretText(
      JSON.stringify({
        id: "cred-2",
        workspaceId: "ws-1",
        agentId: "agent-1",
        name: "GH_TOKEN",
        value: "ghp_term_secret",
      }),
    );
    mocks.credentials
      .mockResolvedValueOnce([{ id: "cred-2", name: "GH_TOKEN" }])
      .mockResolvedValueOnce([
        { id: "cred-2", name: "GH_TOKEN", encryptedValue: encrypted },
      ]);
    mocks.liveSandboxInternalToken.mockReturnValue("internal-token-hex");
    mocks.fetch.mockResolvedValue(
      new Response(JSON.stringify({ id: "term-1" }), { status: 201 }),
    );
    globalThis.fetch = mocks.fetch;

    const req = new NextRequest(
      "http://localhost/api/v1/mcp/dep-vm-1/terminal",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-toolplane-internal-token": "spoof",
          "x-toolplane-sandbox-env": "eyJTT01FVEhJTkciOiJldmlsIn0=",
        },
        body: JSON.stringify({ cols: 80, rows: 24 }),
      },
    );
    const res = await terminalPost(req, {
      params: Promise.resolve({ deploymentId: "dep-vm-1" }),
    });
    expect(res.status).toBe(201);
    const forwardedHeaders = mocks.fetch.mock.calls[0][1].headers as Record<
      string,
      string
    >;
    expect(forwardedHeaders["x-toolplane-internal-token"]).toBe(
      "internal-token-hex",
    );
    expect(
      JSON.parse(
        Buffer.from(
          forwardedHeaders["x-toolplane-sandbox-env"],
          "base64",
        ).toString("utf8"),
      ),
    ).toEqual({ GH_TOKEN: "ghp_term_secret" });
  });
});
