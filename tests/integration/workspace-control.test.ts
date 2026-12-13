// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { createApiToken } from "@/lib/auth/tokens";
import * as sandboxDockerRuntime from "@/lib/sandboxes/runtime";
import { isolateRevisionRuntime } from "./agent-revision-fixture";

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: () => undefined,
  }),
}));
import {
  AGENT_BUILTIN_FEATURES,
  AGENT_OPTIONAL_BUILTIN_TOOLS,
} from "@/lib/agents/runtime-kind";
import { piRuntimeCatalog } from "@/lib/agents/execution/runtime-tool-catalog";
import { optionalBuiltinPlatformHandlers } from "@/lib/agents/execution/runtime-tools";
import {
  executeControlOperation,
  listControlCatalog,
} from "@/lib/control/registry";
import {
  ControlError,
  resolveInternalAgentControlCaller,
} from "@/lib/control/types";
import { GET as listWorkspacesRoute } from "@/app/api/v1/workspaces/route";
import {
  GET as getControlCatalogRoute,
  POST as postControlRoute,
} from "@/app/api/v1/workspaces/[slug]/control/route";
import {
  GET as listAgentsRoute,
  POST as createAgentRoute,
} from "@/app/api/v1/workspaces/[slug]/agents/route";
import {
  PATCH as updateAgentRoute,
  DELETE as deleteAgentRoute,
} from "@/app/api/v1/workspaces/[slug]/agents/[agentId]/route";
import { POST as publishRevisionRoute } from "@/app/api/v1/workspaces/[slug]/agents/[agentId]/revisions/publish/route";

const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
let ownerId = "";
let memberId = "";
let outsiderId = "";
let workspaceId = "";
let workspaceSlug = "";
let foreignWorkspaceId = "";
let ownerToken = "";
let memberToken = "";
let outsiderToken = "";
let toolkitToken = "";
beforeAll(async () => {
  vi.spyOn(sandboxDockerRuntime, "resolveDockerImageDigest").mockResolvedValue(
    `fixture@sha256:${"a".repeat(64)}`,
  );
  isolateRevisionRuntime();
  const [owner, member, outsider] = await Promise.all([
    db.user.create({
      data: { email: `ws-ctrl-owner-${stamp}@test.dev`, passwordHash: "x" },
    }),
    db.user.create({
      data: { email: `ws-ctrl-member-${stamp}@test.dev`, passwordHash: "x" },
    }),
    db.user.create({
      data: { email: `ws-ctrl-outsider-${stamp}@test.dev`, passwordHash: "x" },
    }),
  ]);
  ownerId = owner.id;
  memberId = member.id;
  outsiderId = outsider.id;

  workspaceSlug = `ws-ctrl-${stamp}`;
  const workspace = await db.workspace.create({
    data: {
      slug: workspaceSlug,
      name: "Workspace Control Test",
      ownerId,
      members: {
        create: [
          { userId: ownerId, role: "owner" },
          { userId: memberId, role: "member" },
        ],
      },
    },
  });
  workspaceId = workspace.id;

  const foreignWorkspace = await db.workspace.create({
    data: {
      slug: `ws-ctrl-foreign-${stamp}`,
      name: "Foreign Workspace",
      ownerId: outsiderId,
      members: { create: { userId: outsiderId, role: "owner" } },
    },
  });
  foreignWorkspaceId = foreignWorkspace.id;

  const toolkit = await db.toolkit.create({
    data: {
      workspaceId,
      name: "Scoped Toolkit",
      slug: `scoped-tk-${stamp}`,
    },
  });

  const [tOwner, tMember, tOutsider, tToolkit] = await Promise.all([
    createApiToken(ownerId, "owner-cli"),
    createApiToken(memberId, "member-cli"),
    createApiToken(outsiderId, "outsider-cli"),
    createApiToken(ownerId, "toolkit-token", { toolkitId: toolkit.id }),
  ]);
  ownerToken = tOwner.token;
  memberToken = tMember.token;
  outsiderToken = tOutsider.token;
  toolkitToken = tToolkit.token;
});

afterAll(async () => {
  await db.workspace.deleteMany({
    where: { id: { in: [workspaceId, foreignWorkspaceId].filter(Boolean) } },
  });
  await db.user.deleteMany({
    where: { id: { in: [ownerId, memberId, outsiderId].filter(Boolean) } },
  });
});

function authHeaders(token: string) {
  return {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
}

describe("Workspace Control Plane & Runtime Proxy", () => {
  it("registers workspace_control as an opt-in platform builtin tool and feature", () => {
    expect(
      AGENT_OPTIONAL_BUILTIN_TOOLS.some(
        (t) =>
          t.name === "workspace_control" && t.implementation === "platform",
      ),
    ).toBe(true);
    expect(
      AGENT_BUILTIN_FEATURES.some(
        (f) =>
          f.id === "workspaceControl" && f.tools.includes("workspace_control"),
      ),
    ).toBe(true);
    expect(typeof optionalBuiltinPlatformHandlers.workspace_control).toBe(
      "function",
    );

    const disabledCatalog = piRuntimeCatalog(false, []);
    expect(disabledCatalog.some((t) => t.name === "workspace_control")).toBe(
      false,
    );
    const enabledCatalog = piRuntimeCatalog(false, ["workspace_control"]);
    expect(enabledCatalog.some((t) => t.name === "workspace_control")).toBe(
      true,
    );
  });

  it("enforces authentication, toolkit token rejection, workspace isolation, and RBAC", async () => {
    // Missing auth -> 401
    const unauth = await listWorkspacesRoute(
      new Request("http://localhost:3000/api/v1/workspaces"),
    );
    expect(unauth.status).toBe(401);

    // Toolkit token -> 401 on account-level control endpoints
    const tkRes = await getControlCatalogRoute(
      new Request(
        `http://localhost:3000/api/v1/workspaces/${workspaceSlug}/control`,
        { headers: authHeaders(toolkitToken) },
      ),
      { params: Promise.resolve({ slug: workspaceSlug }) },
    );
    expect(tkRes.status).toBe(401);

    // Outsider -> 404 on foreign workspace
    const outsiderRes = await getControlCatalogRoute(
      new Request(
        `http://localhost:3000/api/v1/workspaces/${workspaceSlug}/control`,
        { headers: authHeaders(outsiderToken) },
      ),
      { params: Promise.resolve({ slug: workspaceSlug }) },
    );
    expect(outsiderRes.status).toBe(404);

    // Ordinary member can read catalog/agents...
    const memberRead = await listAgentsRoute(
      new Request(
        `http://localhost:3000/api/v1/workspaces/${workspaceSlug}/agents`,
        { headers: authHeaders(memberToken) },
      ),
      { params: Promise.resolve({ slug: workspaceSlug }) },
    );
    expect(memberRead.status).toBe(200);

    // ...but cannot mutate agents without the `agents` capability -> 403
    const memberWrite = await createAgentRoute(
      new Request(
        `http://localhost:3000/api/v1/workspaces/${workspaceSlug}/agents`,
        {
          method: "POST",
          headers: authHeaders(memberToken),
          body: JSON.stringify({ name: "Unauthorized Agent" }),
        },
      ),
      { params: Promise.resolve({ slug: workspaceSlug }) },
    );
    expect(memberWrite.status).toBe(403);
  });

  it("creates providers without leaking api keys, creates/updates/publishes agents via REST and /control", async () => {
    // 1. Create provider via /control
    const providerRes = await postControlRoute(
      new Request(
        `http://localhost:3000/api/v1/workspaces/${workspaceSlug}/control`,
        {
          method: "POST",
          headers: authHeaders(ownerToken),
          body: JSON.stringify({
            action: "providers.create",
            input: {
              name: "Control OpenAI",
              format: "openai",
              baseUrl: "https://provider.invalid/v1",
              apiKey: "sk-super-secret-value-never-leak",
              models: ["gpt-test-1"],
            },
          }),
        },
      ),
      { params: Promise.resolve({ slug: workspaceSlug }) },
    );
    expect(providerRes.status).toBe(200);
    const providerJson = await providerRes.json();
    const providerId = providerJson.result.provider.id as string;
    expect(providerId).toBeTruthy();
    expect(JSON.stringify(providerJson)).not.toContain(
      "sk-super-secret-value-never-leak",
    );
    expect(providerJson.result.provider.hasApiKey).toBe(true);

    // 2. Create custom skill via /control
    const skillRes = await postControlRoute(
      new Request(
        `http://localhost:3000/api/v1/workspaces/${workspaceSlug}/control`,
        {
          method: "POST",
          headers: authHeaders(ownerToken),
          body: JSON.stringify({
            action: "skills.create",
            input: {
              name: "Deploy Checklist",
              description: "Verify before deploy",
              content: "# Deploy Checklist\nRun checks first.",
            },
          }),
        },
      ),
      { params: Promise.resolve({ slug: workspaceSlug }) },
    );
    expect(skillRes.status).toBe(200);
    const skillId = (await skillRes.json()).result.skill.id as string;

    // 3. Create Agent via REST endpoint with publish: true
    const createRes = await createAgentRoute(
      new Request(
        `http://localhost:3000/api/v1/workspaces/${workspaceSlug}/agents`,
        {
          method: "POST",
          headers: authHeaders(ownerToken),
          body: JSON.stringify({
            name: "Control Created Agent",
            systemPrompt: "You manage deployments.",
            providerId,
            model: "gpt-test-1",
            installedSkillIds: [skillId],
            optionalBuiltinTools: ["workspace_control"],
            publish: true,
          }),
        },
      ),
      { params: Promise.resolve({ slug: workspaceSlug }) },
    );
    expect(createRes.status).toBe(201);
    const createdBody = await createRes.json();
    expect(createdBody.created).toBe(true);
    expect(createdBody.published).toBe(true);
    expect(createdBody.revision.version).toBe(1);
    const agentId = createdBody.agent.id as string;

    // 4. Update agent draft and explicitly publish revision v2
    const patchRes = await updateAgentRoute(
      new Request(
        `http://localhost:3000/api/v1/workspaces/${workspaceSlug}/agents/${agentId}`,
        {
          method: "PATCH",
          headers: authHeaders(ownerToken),
          body: JSON.stringify({
            systemPrompt: "Updated system prompt v2",
            maxSteps: 18,
          }),
        },
      ),
      { params: Promise.resolve({ slug: workspaceSlug, agentId }) },
    );
    expect(patchRes.status).toBe(200);
    const patchBody = await patchRes.json();
    expect(patchBody.published).toBe(false);

    const pubRes = await publishRevisionRoute(
      new Request(
        `http://localhost:3000/api/v1/workspaces/${workspaceSlug}/agents/${agentId}/revisions/publish`,
        {
          method: "POST",
          headers: authHeaders(ownerToken),
          body: JSON.stringify({}),
        },
      ),
      { params: Promise.resolve({ slug: workspaceSlug, agentId }) },
    );
    expect(pubRes.status).toBe(200);
    const pubBody = await pubRes.json();
    expect(pubBody.published).toBe(true);
    expect(pubBody.version).toBe(2);

    // 5. Internal agent caller respects workspace isolation & safety guards
    const internalCaller = await resolveInternalAgentControlCaller({
      workspaceId,
      agentId,
      taskId: "task-test-1",
      conversationId: null,
    });
    expect(internalCaller).not.toBeNull();
    if (!internalCaller) {
      throw new Error("Expected internal caller to resolve");
    }

    const internalCatalog = listControlCatalog({ callerKind: "agent-runtime" });
    expect(
      internalCatalog.some((op) => op.name === "workspace.members.remove"),
    ).toBe(false);
    expect(internalCatalog.some((op) => op.name === "agents.create")).toBe(
      true,
    );

    // Internal agent cannot invoke disallowed member operations
    await expect(
      executeControlOperation(internalCaller, "workspace.members.list", {}),
    ).rejects.toThrow(ControlError);

    // Internal agent cannot delete itself while running
    await expect(
      executeControlOperation(internalCaller, "agents.delete", { agentId }),
    ).rejects.toMatchObject({ code: "forbidden", status: 403 });

    // Internal agent CAN create & publish another agent in the same workspace
    const subCreated = (await executeControlOperation(
      internalCaller,
      "agents.create",
      {
        name: "Agent Created By Internal Agent",
        providerId,
        model: "gpt-test-1",
        publish: true,
      },
    )) as { created: boolean; published: boolean; agent: { id: string } };
    expect(subCreated.created).toBe(true);
    expect(subCreated.published).toBe(true);

    // Cleanup via DELETE route
    const delRes = await deleteAgentRoute(
      new Request(
        `http://localhost:3000/api/v1/workspaces/${workspaceSlug}/agents/${subCreated.agent.id}`,
        { method: "DELETE", headers: authHeaders(ownerToken) },
      ),
      {
        params: Promise.resolve({
          slug: workspaceSlug,
          agentId: subCreated.agent.id,
        }),
      },
    );
    expect(delRes.status).toBe(200);
  });
});
