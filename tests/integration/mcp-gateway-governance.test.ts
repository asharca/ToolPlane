// @vitest-environment node
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const supervisorMocks = vi.hoisted(() => ({
  port: 0,
  redactionValues: [] as string[],
  runtimeToken: null as null | {
    workspaceId: string;
    agentId: string;
    agentRevisionId: string;
    sandboxId: string;
    conversationId: string;
    providerId: string;
    deploymentIds: string[];
    exp: number;
    a2aTaskId?: string;
    a2aLeaseToken?: string;
  },
  sessionTools: [] as Array<{
    name: string;
    description?: string;
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  }>,
  sessionCalls: [] as Array<{ name: string; args: unknown }>,
}));

vi.mock("@/lib/process/supervisor", () => ({
  livePort: () => supervisorMocks.port,
  liveRedactionValues: () => supervisorMocks.redactionValues,
}));
vi.mock("@/lib/agents/runtime-access", async (original) => {
  const mod = await original<typeof import("@/lib/agents/runtime-access")>();
  return {
    ...mod,
    agentRuntimeTokenFromRequest: async () => supervisorMocks.runtimeToken,
  };
});
vi.mock("@/lib/agents/runtime-grant", () => ({
  resolveAgentRuntimeGrant: async () =>
    supervisorMocks.runtimeToken ? { ok: true } : null,
}));
vi.mock("@/lib/process/session-mcp", async (original) => {
  const mod = await original<typeof import("@/lib/process/session-mcp")>();
  return {
    ...mod,
    listSessionMcpTools: async () => supervisorMocks.sessionTools,
    callSessionMcpTool: async (
      _ctx: unknown,
      _depId: string,
      name: string,
      args: unknown,
    ) => {
      supervisorMocks.sessionCalls.push({ name, args });
      return { content: [{ type: "text", text: `session-ok:${name}` }] };
    },
  };
});

import { db } from "@/lib/db";
import {
  createApiToken,
  createScopedApiToken,
  hashToken,
  revokeWorkspaceApiToken,
} from "@/lib/auth/tokens";
import { POST as agentChatPost } from "@/app/api/v1/agents/[agentId]/chat/route";
import { POST as runtimeMcpPost } from "@/app/api/v1/agent-runtime/mcp/[deploymentId]/rpc/route";
import { POST as rpcPost } from "@/app/api/v1/mcp/[deploymentId]/rpc/route";
import { POST as decideApprovalPost } from "@/app/api/v1/workspaces/[slug]/approvals/[approvalId]/decide/route";
import {
  GET as controlGet,
  POST as controlPost,
} from "@/app/api/v1/workspaces/[slug]/control/route";
import { POST as toolkitMcpPost } from "@/app/api/v1/workspaces/[slug]/toolkits/[toolkitSlug]/mcp/route";
import {
  POST as createTokensPost,
  GET as listTokensGet,
} from "@/app/api/v1/workspaces/[slug]/tokens/route";
import { DELETE as revokeTokenDelete } from "@/app/api/v1/workspaces/[slug]/tokens/[tokenId]/route";
import { POST as workCreatePost } from "@/app/api/v1/work-sessions/route";
import { POST as workCancelPost } from "@/app/api/v1/work-sessions/[workSessionId]/cancel/route";
import { POST as workInputPost } from "@/app/api/v1/work-sessions/[workSessionId]/input/route";
import { POST as workResumePost } from "@/app/api/v1/work-sessions/[workSessionId]/resume/route";
import { POST as workSandboxPost } from "@/app/api/v1/work-sessions/[workSessionId]/sandbox/[[...path]]/route";
import { POST as workPrewarmPost } from "@/app/api/v1/work-sessions/prewarm/route";

const suffix = randomUUID();
const createdUsers: string[] = [];
const createdWorkspaces: string[] = [];
const toolCalls: Array<{ name: string; args: unknown }> = [];

const catalogTools = [
  { name: "get_status", description: "Read status" },
  {
    name: "delete_record",
    description: "Delete record",
    annotations: { destructiveHint: true },
  },
  { name: "write_note", description: "Write note" },
];

const mcpUpstream = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
    id?: string | number | null;
    method: string;
    params?: { name?: string; arguments?: unknown };
  };

  let result: unknown = {};
  if (body.method === "tools/list") {
    result = { tools: catalogTools };
  } else if (body.method === "tools/call") {
    const name = body.params?.name ?? "";
    toolCalls.push({ name, args: body.params?.arguments });
    result = { content: [{ type: "text", text: `ok:${name}` }] };
  }

  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result }));
});

function rpcReq(
  deploymentId: string,
  bearer: string,
  body: unknown,
  extraHeaders: Record<string, string> = {},
) {
  return new Request(`http://localhost/api/v1/mcp/${deploymentId}/rpc`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${bearer}`,
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

describe("MCP gateway scoped tokens & governance integration", () => {
  let userId: string;
  let otherUserId: string;
  let workspaceId: string;
  let workspaceSlug: string;
  let otherWorkspaceId: string;
  let deploymentId: string;
  let otherDeploymentId: string;
  let personalToken: string;
  let otherPersonalToken: string;

  beforeAll(async () => {
    mcpUpstream.listen(0, "127.0.0.1");
    await once(mcpUpstream, "listening");
    supervisorMocks.port = (mcpUpstream.address() as AddressInfo).port;

    const owner = await db.user.create({
      data: {
        email: `gov-owner-${suffix}@example.test`,
        passwordHash: "fixture",
      },
    });
    const other = await db.user.create({
      data: {
        email: `gov-other-${suffix}@example.test`,
        passwordHash: "fixture",
      },
    });
    userId = owner.id;
    otherUserId = other.id;
    createdUsers.push(owner.id, other.id);

    const ws1 = await db.workspace.create({
      data: {
        ownerId: userId,
        slug: `gov-ws1-${suffix}`,
        name: "Gov WS 1",
      },
    });
    const ws2 = await db.workspace.create({
      data: {
        ownerId: userId,
        slug: `gov-ws2-${suffix}`,
        name: "Gov WS 2",
      },
    });
    workspaceId = ws1.id;
    workspaceSlug = ws1.slug;
    otherWorkspaceId = ws2.id;
    createdWorkspaces.push(ws1.id, ws2.id);

    const dep1 = await db.deployment.create({
      data: {
        workspaceId,
        source: "remote",
        status: "running",
        installCfg: { toolCatalog: catalogTools },
        governancePolicy: {
          version: 1,
          defaultAction: "allow",
          rules: [
            {
              id: "rule-block-prod",
              name: "Block delete in prod",
              target: "tool_call",
              toolName: "delete_record",
              argPath: "env",
              pattern: "^prod$",
              action: "block",
              message: "Production deletes are blocked.",
            },
            {
              id: "rule-ask-staging",
              name: "Ask delete in staging",
              target: "tool_call",
              toolName: "delete_record",
              argPath: "env",
              pattern: "^staging$",
              action: "ask",
              message: "Confirm staging deletion.",
            },
            {
              id: "rule-remind-write",
              name: "Remind on writes",
              target: "tool_call",
              toolName: "write_note",
              action: "remind",
              message: "Notes are logged for audit.",
            },
          ],
        },
      },
    });
    const dep2 = await db.deployment.create({
      data: {
        workspaceId,
        source: "remote",
        status: "running",
        installCfg: { toolCatalog: catalogTools },
      },
    });
    deploymentId = dep1.id;
    otherDeploymentId = dep2.id;

    personalToken = (await createApiToken(userId, "owner-personal")).token;
    otherPersonalToken = (await createApiToken(otherUserId, "other-personal"))
      .token;
  });

  beforeEach(() => {
    toolCalls.length = 0;
    supervisorMocks.sessionCalls.length = 0;
    supervisorMocks.sessionTools = catalogTools;
    supervisorMocks.runtimeToken = null;
  });

  afterAll(async () => {
    mcpUpstream.closeAllConnections();
    await new Promise<void>((resolve) => mcpUpstream.close(() => resolve()));
    await db.workspace.deleteMany({ where: { id: { in: createdWorkspaces } } });
    await db.user.deleteMany({ where: { id: { in: createdUsers } } });
  });

  it("enforces workspace/deployment bounds, readonly/allowlist tool clipping, and RPM 429 + sanitized logs", async () => {
    const readonlyToken = await createScopedApiToken({
      userId,
      workspaceId,
      name: "readonly-dep1",
      deploymentIds: [deploymentId],
      toolMode: "readonly",
      rpmLimit: 2,
    });

    // Cross-deployment denied
    const crossDep = await rpcPost(
      rpcReq(otherDeploymentId, readonlyToken.token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      }),
      { params: Promise.resolve({ deploymentId: otherDeploymentId }) },
    );
    expect(crossDep.status).toBe(403);
    expect(await crossDep.json()).toMatchObject({
      errorCode: "TOKEN_DEPLOYMENT_FORBIDDEN",
    });

    // tools/list clipped to readonly (only get_status)
    const listRes = await rpcPost(
      rpcReq(deploymentId, readonlyToken.token, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      }),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(listJson.result.tools.map((t) => t.name)).toEqual(["get_status"]);

    // Non-readonly tool blocked (consumes 2nd RPM slot)
    const writeBlocked = await rpcPost(
      rpcReq(deploymentId, readonlyToken.token, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "write_note", arguments: { text: "hi" } },
      }),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(writeBlocked.status).toBe(200);
    await expect(writeBlocked.json()).resolves.toMatchObject({
      error: {
        code: -32602,
        data: { reason: "MCP_TOOL_FORBIDDEN" },
      },
    });
    expect(toolCalls).toHaveLength(0);

    // 3rd request within 60s hits RPM limit 429 with Retry-After: 60
    const rateLimited = await rpcPost(
      rpcReq(deploymentId, readonlyToken.token, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/list",
      }),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.headers.get("retry-after")).toBe("60");
    expect(await rateLimited.json()).toMatchObject({
      errorCode: "TOKEN_RATE_LIMITED",
    });

    // Verify LogEvent does not contain raw bearer token secret
    const logs = await db.logEvent.findMany({
      where: { workspaceId, deploymentId },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: { message: true, attributes: true },
    });
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain(readonlyToken.token);

    // Revoking immediately rejects further calls
    await revokeWorkspaceApiToken({
      workspaceId,
      actorUserId: userId,
      tokenId: readonlyToken.record.id,
    });
    const afterRevoke = await rpcPost(
      rpcReq(deploymentId, readonlyToken.token, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/list",
      }),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(afterRevoke.status).toBe(401);

    // Revoking invalidates tokenHash so older binaries ignoring revokedAt cannot accept it,
    // while retaining the row for includeRevoked audit/listing.
    const byOldHash = await db.apiToken.findUnique({
      where: { tokenHash: hashToken(readonlyToken.token) },
    });
    expect(byOldHash).toBeNull();
    const byId = await db.apiToken.findUnique({
      where: { id: readonlyToken.record.id },
      select: { revokedAt: true },
    });
    expect(byId?.revokedAt).not.toBeNull();
  });

  it("enforces block, remind, and non-SSE ask (-32005) + atomic single-use approval replay/mismatch protection", async () => {
    const fullScoped = await createScopedApiToken({
      userId,
      workspaceId,
      name: "full-dep1",
      deploymentIds: [deploymentId],
      toolMode: "all",
    });

    // block rule denies with -32602 TOOL_GOVERNANCE_BLOCKED
    const blockedRes = await rpcPost(
      rpcReq(deploymentId, fullScoped.token, {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "delete_record", arguments: { env: "prod" } },
      }),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(blockedRes.status).toBe(403);
    const blockedJson = (await blockedRes.json()) as {
      error: { code: number; data: { reason: string } };
    };
    expect(blockedJson.error.code).toBe(-32602);
    expect(blockedJson.error.data.reason).toBe("TOOL_GOVERNANCE_BLOCKED");

    // remind rule executes and attaches reminder header
    const remindRes = await rpcPost(
      rpcReq(deploymentId, fullScoped.token, {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "write_note", arguments: { body: "hello" } },
      }),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(remindRes.status).toBe(200);
    expect(remindRes.headers.get("x-toolplane-governance-reminder")).toContain(
      "Notes are logged for audit.",
    );
    expect(toolCalls).toHaveLength(1);

    // ask rule in non-SSE mode returns -32005 TOOL_APPROVAL_REQUIRED
    const askRes = await rpcPost(
      rpcReq(deploymentId, fullScoped.token, {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "delete_record",
          arguments: { env: "staging", id: "rec_1" },
        },
      }),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(askRes.status).toBe(200);
    const askJson = (await askRes.json()) as {
      error: {
        code: number;
        data: { reason: string; approvalId: string; shortCode: string };
      };
    };
    expect(askJson.error.code).toBe(-32005);
    expect(askJson.error.data.reason).toBe("TOOL_APPROVAL_REQUIRED");
    const approvalId = askJson.error.data.approvalId;

    // Scoped tokens cannot approve tool calls
    const scopedApproveAttempt = await decideApprovalPost(
      new Request(
        `http://localhost/api/v1/workspaces/${workspaceSlug}/approvals/${approvalId}/decide`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${fullScoped.token}`,
          },
          body: JSON.stringify({ decision: "approve", kind: "gateway" }),
        },
      ),
      { params: Promise.resolve({ slug: workspaceSlug, approvalId }) },
    );
    expect(scopedApproveAttempt.status).toBe(401);

    // Unrelated user cannot approve
    const otherApproveAttempt = await decideApprovalPost(
      new Request(
        `http://localhost/api/v1/workspaces/${workspaceSlug}/approvals/${approvalId}/decide`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${otherPersonalToken}`,
          },
          body: JSON.stringify({ decision: "approve", kind: "gateway" }),
        },
      ),
      { params: Promise.resolve({ slug: workspaceSlug, approvalId }) },
    );
    expect(otherApproveAttempt.status).toBe(404);

    // The same owner submits from two devices. Only one decision commits.
    const ownerApprove = () =>
      decideApprovalPost(
        new Request(
          `http://localhost/api/v1/workspaces/${workspaceSlug}/approvals/${approvalId}/decide`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${personalToken}`,
            },
            body: JSON.stringify({ decision: "approve", kind: "gateway" }),
          },
        ),
        { params: Promise.resolve({ slug: workspaceSlug, approvalId }) },
      );
    const decisions = await Promise.all([ownerApprove(), ownerApprove()]);
    expect(decisions.map((r) => r.status).sort()).toEqual([200, 409]);

    // Argument mismatch with approved id is rejected (and does not consume approval!)
    const mismatchRes = await rpcPost(
      rpcReq(
        deploymentId,
        fullScoped.token,
        {
          jsonrpc: "2.0",
          id: 13,
          method: "tools/call",
          params: {
            name: "delete_record",
            arguments: { env: "staging", id: "rec_DIFFERENT" },
          },
        },
        { "x-toolplane-approval-id": approvalId },
      ),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(mismatchRes.status).toBe(403);

    // Exact matching retry succeeds and consumes approval
    const approvedRetry = await rpcPost(
      rpcReq(
        deploymentId,
        fullScoped.token,
        {
          jsonrpc: "2.0",
          id: 14,
          method: "tools/call",
          params: {
            name: "delete_record",
            arguments: { env: "staging", id: "rec_1" },
          },
        },
        { "x-toolplane-approval-id": approvalId },
      ),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(approvedRetry.status).toBe(200);
    expect(toolCalls.some((c) => c.name === "delete_record")).toBe(true);

    // Replay with the same consumed approvalId fails
    const replayRes = await rpcPost(
      rpcReq(
        deploymentId,
        fullScoped.token,
        {
          jsonrpc: "2.0",
          id: 15,
          method: "tools/call",
          params: {
            name: "delete_record",
            arguments: { env: "staging", id: "rec_1" },
          },
        },
        { "x-toolplane-approval-id": approvalId },
      ),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(replayRes.status).toBe(403);
  });

  it("supports workspace token management API (create, list, revoke) with personal token only", async () => {
    const createRes = await createTokensPost(
      new Request(
        `http://localhost/api/v1/workspaces/${workspaceSlug}/tokens`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${personalToken}`,
          },
          body: JSON.stringify({
            name: "cli-readonly",
            scopeKind: "scoped",
            deploymentIds: [deploymentId],
            toolMode: "readonly",
            rpmLimit: 30,
            expiresInDays: 7,
          }),
        },
      ),
      { params: Promise.resolve({ slug: workspaceSlug }) },
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      token: string;
      record: { id: string; scopeKind: string; toolMode: string };
    };
    expect(created.token.startsWith("sk_tp_")).toBe(true);
    expect(created.record.scopeKind).toBe("scoped");
    expect(created.record.toolMode).toBe("readonly");

    // Scoped token cannot mint or list workspace tokens
    const scopedAttempt = await listTokensGet(
      new Request(
        `http://localhost/api/v1/workspaces/${workspaceSlug}/tokens`,
        {
          headers: { authorization: `Bearer ${created.token}` },
        },
      ),
      { params: Promise.resolve({ slug: workspaceSlug }) },
    );
    expect(scopedAttempt.status).toBe(401);

    // Cross-workspace deploymentId rejected on creation
    const crossWsCreate = await createTokensPost(
      new Request(
        `http://localhost/api/v1/workspaces/gov-ws2-${suffix}/tokens`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${personalToken}`,
          },
          body: JSON.stringify({
            name: "bad-scope",
            scopeKind: "scoped",
            deploymentIds: [deploymentId],
          }),
        },
      ),
      { params: Promise.resolve({ slug: `gov-ws2-${suffix}` }) },
    );
    expect(crossWsCreate.status).toBe(400);

    // Revoke via DELETE endpoint
    const delRes = await revokeTokenDelete(
      new Request(
        `http://localhost/api/v1/workspaces/${workspaceSlug}/tokens/${created.record.id}`,
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${personalToken}` },
        },
      ),
      {
        params: Promise.resolve({
          slug: workspaceSlug,
          tokenId: created.record.id,
        }),
      },
    );
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toMatchObject({
      ok: true,
      id: created.record.id,
      revoked: true,
    });
    void otherWorkspaceId;
  });

  it("enforces domain permissions on approvals/tokens, scoped bounds on /control, and Deployment.governancePolicy on /agent-runtime/mcp", async () => {
    const member = await db.user.create({
      data: {
        email: `gov-member-${suffix}@example.test`,
        passwordHash: "fixture",
      },
    });
    createdUsers.push(member.id);
    await db.membership.create({
      data: {
        workspaceId,
        userId: member.id,
        role: "member",
      },
    });
    const memberToken = (await createApiToken(member.id, "member-personal"))
      .token;

    // Ordinary member without resources/agents permission cannot mint scoped tokens
    const memberScopedMint = await createTokensPost(
      new Request(
        `http://localhost/api/v1/workspaces/${workspaceSlug}/tokens`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${memberToken}`,
          },
          body: JSON.stringify({
            name: "member-blocked",
            scopeKind: "scoped",
          }),
        },
      ),
      { params: Promise.resolve({ slug: workspaceSlug }) },
    );
    expect(memberScopedMint.status).toBe(403);

    // Owner triggers a gateway approval, ordinary member cannot decide it (403)
    const ownerApprovalReq = await rpcPost(
      rpcReq(deploymentId, personalToken, {
        jsonrpc: "2.0",
        id: 50,
        method: "tools/call",
        params: { name: "delete_record", arguments: { env: "staging" } },
      }),
      { params: Promise.resolve({ deploymentId }) },
    );
    const ownerApprovalJson = (await ownerApprovalReq.json()) as {
      error: { data: { approvalId: string } };
    };
    const gwApprovalId = ownerApprovalJson.error.data.approvalId;

    const memberDecide = await decideApprovalPost(
      new Request(
        `http://localhost/api/v1/workspaces/${workspaceSlug}/approvals/${gwApprovalId}/decide`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${memberToken}`,
          },
          body: JSON.stringify({ decision: "approve", kind: "gateway" }),
        },
      ),
      {
        params: Promise.resolve({
          slug: workspaceSlug,
          approvalId: gwApprovalId,
        }),
      },
    );
    expect(memberDecide.status).toBe(403);

    // /control scoped checks: plural deploymentIds[], agents.clone, mcp.call_tool, logs filtering
    const agent = await db.agent.create({
      data: {
        workspaceId,
        name: `Gov Agent ${suffix}`,
        slug: `gov-agent-${suffix}`,
        runtimeKind: "pi-sdk",
      },
    });
    const scopedForControl = await createScopedApiToken({
      userId,
      workspaceId,
      name: "control-scoped",
      agentIds: [agent.id],
      deploymentIds: [deploymentId],
      toolMode: "readonly",
    });

    const pluralDepBlocked = await controlPost(
      new Request(
        `http://localhost/api/v1/workspaces/${workspaceSlug}/control`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${scopedForControl.token}`,
          },
          body: JSON.stringify({
            action: "agents.update",
            input: { agentId: agent.id, deploymentIds: [otherDeploymentId] },
          }),
        },
      ),
      { params: Promise.resolve({ slug: workspaceSlug }) },
    );
    expect(pluralDepBlocked.status).toBe(403);

    const cloneBlocked = await controlPost(
      new Request(
        `http://localhost/api/v1/workspaces/${workspaceSlug}/control`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${scopedForControl.token}`,
          },
          body: JSON.stringify({
            action: "agents.clone",
            input: { agentId: agent.id, name: "Cloned" },
          }),
        },
      ),
      { params: Promise.resolve({ slug: workspaceSlug }) },
    );
    expect(cloneBlocked.status).toBe(403);

    const fullControlScoped = await createScopedApiToken({
      userId,
      workspaceId,
      name: "control-full-scoped",
      agentIds: [agent.id],
      deploymentIds: [deploymentId],
      toolMode: "allowlist",
      allowedTools: ["delete_record", "get_status"],
    });

    // mcp.call_tool respects Deployment.governancePolicy block (403) even when token allows tool
    const controlGovBlock = await controlPost(
      new Request(
        `http://localhost/api/v1/workspaces/${workspaceSlug}/control`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${fullControlScoped.token}`,
          },
          body: JSON.stringify({
            action: "mcp.call_tool",
            input: {
              deploymentId,
              toolName: "delete_record",
              arguments: { env: "prod" },
            },
          }),
        },
      ),
      { params: Promise.resolve({ slug: workspaceSlug }) },
    );
    expect(controlGovBlock.status).toBe(403);

    // logs.mcp_calls rejects ungranted deploymentId
    const logsDenied = await controlPost(
      new Request(
        `http://localhost/api/v1/workspaces/${workspaceSlug}/control`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${fullControlScoped.token}`,
          },
          body: JSON.stringify({
            action: "logs.mcp_calls",
            input: { deploymentId: otherDeploymentId },
          }),
        },
      ),
      { params: Promise.resolve({ slug: workspaceSlug }) },
    );
    expect(logsDenied.status).toBe(403);

    // /agent-runtime/mcp/[deploymentId]/rpc enforces Deployment.governancePolicy remind, ask, block
    supervisorMocks.runtimeToken = {
      workspaceId,
      agentId: agent.id,
      agentRevisionId: "rev-1",
      sandboxId: "sb-1",
      conversationId: "conv-1",
      providerId: "prov-1",
      deploymentIds: [deploymentId],
      exp: Math.floor(Date.now() / 1000) + 300,
    };

    const rtRemind = await runtimeMcpPost(
      new Request(
        `http://localhost/api/v1/agent-runtime/mcp/${deploymentId}/rpc`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 60,
            method: "tools/call",
            params: { name: "write_note", arguments: { body: "rt" } },
          }),
        },
      ),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(rtRemind.status).toBe(200);
    expect(rtRemind.headers.get("x-toolplane-governance-reminder")).toContain(
      "Notes are logged for audit.",
    );

    const rtAsk = await runtimeMcpPost(
      new Request(
        `http://localhost/api/v1/agent-runtime/mcp/${deploymentId}/rpc`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 61,
            method: "tools/call",
            params: { name: "delete_record", arguments: { env: "staging" } },
          }),
        },
      ),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(rtAsk.status).toBe(200);
    const rtAskJson = (await rtAsk.json()) as {
      error: { code: number; data: { reason: string; approvalId: string } };
    };
    expect(rtAskJson.error.code).toBe(-32005);
    expect(rtAskJson.error.data.reason).toBe("TOOL_APPROVAL_REQUIRED");

    const rtBlock = await runtimeMcpPost(
      new Request(
        `http://localhost/api/v1/agent-runtime/mcp/${deploymentId}/rpc`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 62,
            method: "tools/call",
            params: { name: "delete_record", arguments: { env: "prod" } },
          }),
        },
      ),
      { params: Promise.resolve({ deploymentId }) },
    );
    expect(rtBlock.status).toBe(403);
    const rtBlockJson = (await rtBlock.json()) as {
      error: { code: number; data: { reason: string } };
    };
    expect(rtBlockJson.error.code).toBe(-32602);
    expect(rtBlockJson.error.data.reason).toBe("TOOL_GOVERNANCE_BLOCKED");
  });

  it("rejects scoped tokens on toolkit MCP, enforces tool mode on sandbox/work routes, and restricts /control to an explicit allowlist", async () => {
    // 1. Toolkit MCP must reject even toolMode: "all" scoped tokens.
    const toolkit = await db.toolkit.create({
      data: {
        workspaceId,
        name: "Gov Toolkit",
        slug: `gov-tk-${suffix.slice(0, 8)}`,
        enabled: true,
        servers: { create: { deploymentId } },
      },
    });
    const allScoped = await createScopedApiToken({
      userId,
      workspaceId,
      name: "all-scoped-boundaries",
      toolMode: "all",
    });

    const tkListRes = await toolkitMcpPost(
      new Request(
        `http://localhost/api/v1/workspaces/${workspaceSlug}/toolkits/${toolkit.slug}/mcp`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${allScoped.token}`,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        },
      ),
      {
        params: Promise.resolve({
          slug: workspaceSlug,
          toolkitSlug: toolkit.slug,
        }),
      },
    );
    expect(tkListRes.status).toBe(401);

    const tkCallRes = await toolkitMcpPost(
      new Request(
        `http://localhost/api/v1/workspaces/${workspaceSlug}/toolkits/${toolkit.slug}/mcp`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${allScoped.token}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: `${deploymentId}__get_status`, arguments: {} },
          }),
        },
      ),
      {
        params: Promise.resolve({
          slug: workspaceSlug,
          toolkitSlug: toolkit.slug,
        }),
      },
    );
    expect(tkCallRes.status).toBe(401);
    expect(toolCalls).toHaveLength(0);

    // 2. /control denies administrative actions by default for scoped tokens.
    const adminActions = [
      {
        action: "workspace.members.invite",
        input: { email: "attacker@example.test", role: "admin" },
      },
      { action: "workspace.update", input: { name: "Hijacked" } },
      {
        action: "providers.create",
        input: {
          name: "Rogue",
          format: "openai",
          baseUrl: "https://example.test/v1",
          apiKey: "sk-rogue",
          models: ["gpt-4o-mini"],
        },
      },
      { action: "agents.delete", input: { agentId: "missing" } },
      {
        action: "mcp.set_env",
        input: { deploymentId, env: { FOO: "bar" } },
      },
    ];
    for (const attempt of adminActions) {
      const res = await controlPost(
        new Request(
          `http://localhost/api/v1/workspaces/${workspaceSlug}/control`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${allScoped.token}`,
            },
            body: JSON.stringify(attempt),
          },
        ),
        { params: Promise.resolve({ slug: workspaceSlug }) },
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        error: "TOKEN_ACTION_FORBIDDEN",
      });
    }

    const catalogRes = await controlGet(
      new Request(
        `http://localhost/api/v1/workspaces/${workspaceSlug}/control`,
        {
          headers: { authorization: `Bearer ${allScoped.token}` },
        },
      ),
      { params: Promise.resolve({ slug: workspaceSlug }) },
    );
    expect(catalogRes.status).toBe(200);
    const catalogJson = (await catalogRes.json()) as {
      actions: Array<{ name: string }>;
    };
    const names = catalogJson.actions.map((a) => a.name);
    expect(names).toContain("workspace.get");
    expect(names).not.toContain("workspace.members.invite");
    expect(names).not.toContain("providers.create");
    expect(names).not.toContain("mcp.set_env");

    const wsGetRes = await controlPost(
      new Request(
        `http://localhost/api/v1/workspaces/${workspaceSlug}/control`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${allScoped.token}`,
          },
          body: JSON.stringify({ action: "workspace.get", input: {} }),
        },
      ),
      { params: Promise.resolve({ slug: workspaceSlug }) },
    );
    expect(wsGetRes.status).toBe(200);

    // 3. Sandbox & work-session mutation routes enforce readonly and allowlist tool modes.
    const workAgent = await db.agent.create({
      data: {
        workspaceId,
        name: `Sandbox Scope Agent ${suffix.slice(0, 6)}`,
        slug: `sbx-scope-agent-${suffix.slice(0, 8)}`,
        runtimeKind: "pi-sdk",
      },
    });
    const conv = await db.conversation.create({
      data: { agentId: workAgent.id, title: "sbx-scope" },
    });
    const workSession = await db.workSession.create({
      data: {
        workspaceId,
        agentId: workAgent.id,
        conversationId: conv.id,
        runtimeKind: "pi-sdk",
        status: "idle",
        legacyRevisionUnresolved: true,
      },
    });
    const readonlyToken = await createScopedApiToken({
      userId,
      workspaceId,
      name: "readonly-sandbox",
      agentIds: [workAgent.id],
      toolMode: "readonly",
    });
    const allowlistToken = await createScopedApiToken({
      userId,
      workspaceId,
      name: "allowlist-read-only-file",
      agentIds: [workAgent.id],
      toolMode: "allowlist",
      allowedTools: ["read_file"],
    });

    for (const [token, path, body] of [
      [
        readonlyToken.token,
        ["rpc"],
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "shell_exec", arguments: { command: "id" } },
        },
      ],
      [
        readonlyToken.token,
        ["rpc"],
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "write_file",
            arguments: { path: "a", content: "b" },
          },
        },
      ],
      [
        readonlyToken.token,
        ["rpc"],
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "delete_file", arguments: { path: "a" } },
        },
      ],
      [readonlyToken.token, ["terminal"], {}],
      [readonlyToken.token, ["wake"], {}],
      [
        allowlistToken.token,
        ["rpc"],
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "shell_exec", arguments: { command: "id" } },
        },
      ],
      [allowlistToken.token, ["terminal"], {}],
    ] as const) {
      const res = await workSandboxPost(
        new Request(
          `http://localhost/api/v1/work-sessions/${workSession.id}/sandbox/${path.join("/")}`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(body),
          },
        ),
        {
          params: Promise.resolve({
            workSessionId: workSession.id,
            path: [...path],
          }),
        },
      );
      expect(res.status).toBe(403);
    }

    const prewarmDenied = await workPrewarmPost(
      new Request("http://localhost/api/v1/work-sessions/prewarm", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${readonlyToken.token}`,
        },
        body: JSON.stringify({ agentId: workAgent.id }),
      }),
    );
    expect(prewarmDenied.status).toBe(403);
    expect(await prewarmDenied.json()).toMatchObject({
      errorCode: "TOKEN_READONLY_FORBIDDEN",
    });

    const prewarmAllowlistDenied = await workPrewarmPost(
      new Request("http://localhost/api/v1/work-sessions/prewarm", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${allowlistToken.token}`,
        },
        body: JSON.stringify({ agentId: workAgent.id }),
      }),
    );
    expect(prewarmAllowlistDenied.status).toBe(403);
    expect(await prewarmAllowlistDenied.json()).toMatchObject({
      errorCode: "TOKEN_TOOL_FORBIDDEN",
    });

    // Both readonly and allowlist scoped tokens must be rejected on Agent chat and Work execution routes.
    for (const [token, expectedCode] of [
      [readonlyToken.token, "TOKEN_READONLY_FORBIDDEN"],
      [allowlistToken.token, "TOKEN_TOOL_FORBIDDEN"],
    ] as const) {
      const chatRes = await agentChatPost(
        new Request(`http://localhost/api/v1/agents/${workAgent.id}/chat`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            conversationId: conv.id,
            messages: [
              {
                id: "m1",
                role: "user",
                parts: [{ type: "text", text: "run shell" }],
              },
            ],
          }),
        }),
        { params: Promise.resolve({ agentId: workAgent.id }) },
      );
      expect(chatRes.status).toBe(403);
      expect(await chatRes.json()).toMatchObject({ errorCode: expectedCode });

      const createWorkRes = await workCreatePost(
        new Request("http://localhost/api/v1/work-sessions", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ agentId: workAgent.id, task: "run shell" }),
        }),
      );
      expect(createWorkRes.status).toBe(403);
      expect(await createWorkRes.json()).toMatchObject({
        errorCode: expectedCode,
      });

      const inputWorkRes = await workInputPost(
        new Request(
          `http://localhost/api/v1/work-sessions/${workSession.id}/input`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ input: "run shell" }),
          },
        ),
        { params: Promise.resolve({ workSessionId: workSession.id }) },
      );
      expect(inputWorkRes.status).toBe(403);
      expect(await inputWorkRes.json()).toMatchObject({
        errorCode: expectedCode,
      });

      const resumeWorkRes = await workResumePost(
        new Request(
          `http://localhost/api/v1/work-sessions/${workSession.id}/resume`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
            },
          },
        ),
        { params: Promise.resolve({ workSessionId: workSession.id }) },
      );
      expect(resumeWorkRes.status).toBe(403);
      expect(await resumeWorkRes.json()).toMatchObject({
        errorCode: expectedCode,
      });
    }

    const cancelDenied = await workCancelPost(
      new Request(
        `http://localhost/api/v1/work-sessions/${workSession.id}/cancel`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${readonlyToken.token}`,
          },
        },
      ),
      { params: Promise.resolve({ workSessionId: workSession.id }) },
    );
    expect(cancelDenied.status).toBe(403);
  });
});
