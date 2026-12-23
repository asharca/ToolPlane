// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  assertScopedTokenAccess,
  intersectScopedToolPolicy,
  isReadOnlyToolCandidate,
  ScopedTokenError,
  type ScopedTokenInfo,
} from "@/lib/auth/scoped-token";
import {
  generateScopedToken,
  generateToken,
  hashToken,
  isScopedTokenFormat,
  SCOPED_TOKEN_PREFIX,
  TOKEN_PREFIX,
  tokenPrefix,
} from "@/lib/auth/token-format";

function makeScopedToken(
  overrides: Partial<ScopedTokenInfo> = {},
): ScopedTokenInfo {
  return {
    id: "tok_1",
    scopeKind: "scoped",
    workspaceId: "ws_1",
    deploymentIds: [],
    agentIds: [],
    toolMode: "all",
    allowedTools: [],
    rpmLimit: null,
    expiresAt: null,
    ...overrides,
  };
}

describe("scoped token format", () => {
  it("generates sk_tp_ prefixed tokens distinct from personal sk_user_ tokens", () => {
    const scoped = generateScopedToken();
    const personal = generateToken();

    expect(scoped.startsWith(SCOPED_TOKEN_PREFIX)).toBe(true);
    expect(isScopedTokenFormat(scoped)).toBe(true);
    expect(personal.startsWith(TOKEN_PREFIX)).toBe(true);
    expect(isScopedTokenFormat(personal)).toBe(false);
    expect(tokenPrefix(scoped)).toBe(
      scoped.slice(0, SCOPED_TOKEN_PREFIX.length + 8),
    );
    expect(tokenPrefix(personal)).toBe(
      personal.slice(0, TOKEN_PREFIX.length + 8),
    );
    expect(hashToken(scoped)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken(scoped)).not.toBe(scoped);
  });
});

describe("assertScopedTokenAccess", () => {
  it("allows session and personal-token credentials without scoped restrictions", () => {
    expect(() =>
      assertScopedTokenAccess(
        { credential: "session", token: null },
        { workspaceId: "ws_any", deploymentId: "dep_any", agentId: "ag_any" },
      ),
    ).not.toThrow();

    expect(() =>
      assertScopedTokenAccess(
        { credential: "personal-token", token: null },
        { workspaceId: "ws_any", deploymentId: "dep_any", agentId: "ag_any" },
      ),
    ).not.toThrow();
  });

  it("rejects toolkit-token and cross-workspace scoped tokens", () => {
    expect(() =>
      assertScopedTokenAccess(
        { credential: "toolkit-token", token: null },
        { workspaceId: "ws_1" },
      ),
    ).toThrowError(new ScopedTokenError("TOOLKIT_TOKEN_FORBIDDEN", 403));

    const token = makeScopedToken({ workspaceId: "ws_1" });
    expect(() =>
      assertScopedTokenAccess(
        { credential: "scoped-token", token },
        { workspaceId: "ws_other" },
      ),
    ).toThrowError(new ScopedTokenError("TOKEN_WORKSPACE_FORBIDDEN", 403));
  });

  it("enforces deploymentIds and agentIds allowlists when non-empty", () => {
    const token = makeScopedToken({
      workspaceId: "ws_1",
      deploymentIds: ["dep_allowed"],
      agentIds: ["agent_allowed"],
    });

    expect(() =>
      assertScopedTokenAccess(
        { credential: "scoped-token", token },
        {
          workspaceId: "ws_1",
          deploymentId: "dep_allowed",
          agentId: "agent_allowed",
        },
      ),
    ).not.toThrow();

    expect(() =>
      assertScopedTokenAccess(
        { credential: "scoped-token", token },
        { workspaceId: "ws_1", deploymentId: "dep_blocked" },
      ),
    ).toThrowError(new ScopedTokenError("TOKEN_DEPLOYMENT_FORBIDDEN", 403));

    expect(() =>
      assertScopedTokenAccess(
        { credential: "scoped-token", token },
        { workspaceId: "ws_1", agentId: "agent_blocked" },
      ),
    ).toThrowError(new ScopedTokenError("TOKEN_AGENT_FORBIDDEN", 403));
  });
});

describe("isReadOnlyToolCandidate & intersectScopedToolPolicy", () => {
  it("classifies readOnlyHint, destructiveHint, and verb-based names accurately", () => {
    expect(isReadOnlyToolCandidate({ name: "get_user" })).toBe(true);
    expect(isReadOnlyToolCandidate({ name: "listFiles" })).toBe(true);
    expect(isReadOnlyToolCandidate({ name: "search_docs" })).toBe(true);
    expect(isReadOnlyToolCandidate({ name: "query_metrics" })).toBe(true);
    expect(isReadOnlyToolCandidate({ name: "check_status" })).toBe(true);
    expect(
      isReadOnlyToolCandidate({
        name: "custom_lookup",
        annotations: { readOnlyHint: true },
      }),
    ).toBe(true);

    // destructiveHint always rejects even when readOnlyHint or read-only prefix is present
    expect(
      isReadOnlyToolCandidate({
        name: "get_secret",
        annotations: { readOnlyHint: true, destructiveHint: true },
      }),
    ).toBe(false);

    // readOnlyHint === false rejects even with get_ prefix
    expect(
      isReadOnlyToolCandidate({
        name: "get_mutating_state",
        annotations: { readOnlyHint: false },
      }),
    ).toBe(false);

    // Mutation/write/exec verbs are rejected even with a read prefix
    for (const bad of [
      "get_and_delete",
      "list_write_targets",
      "read_create_token",
      "fetch_update_status",
      "inspect_put_blob",
      "query_post_webhook",
      "check_patch_diff",
      "get_exec_output",
      "read_run_command",
      "get_shell_history",
      "query_drop_index",
      "list_insert_rows",
      "describe_alter_table",
      "check_kill_process",
      "fetch_destroy_job",
      "inspect_apply_plan",
      "write_file",
      "run_sql",
    ]) {
      expect(isReadOnlyToolCandidate({ name: bad })).toBe(false);
    }
  });

  it("intersects allowlist and readonly scoped token modes against base policy", () => {
    const baseAll = { mode: "all" as const, allowedTools: [] as string[] };
    const baseAllowlist = {
      mode: "allowlist" as const,
      allowedTools: ["get_user", "delete_user", "list_repos"],
    };
    const catalog = [
      { name: "get_user" },
      { name: "delete_user", annotations: { destructiveHint: true } },
      { name: "list_repos" },
      { name: "write_file" },
      { name: "custom_view", annotations: { readOnlyHint: true } },
    ];

    expect(
      intersectScopedToolPolicy(
        baseAllowlist,
        makeScopedToken({ toolMode: "all" }),
        catalog,
      ),
    ).toEqual(baseAllowlist);

    expect(
      intersectScopedToolPolicy(
        baseAllowlist,
        makeScopedToken({
          toolMode: "allowlist",
          allowedTools: ["list_repos", "write_file"],
        }),
        catalog,
      ),
    ).toEqual({
      mode: "allowlist",
      allowedTools: ["list_repos"],
    });

    expect(
      intersectScopedToolPolicy(
        baseAll,
        makeScopedToken({ toolMode: "readonly" }),
        catalog,
      ),
    ).toEqual({
      mode: "allowlist",
      allowedTools: ["get_user", "list_repos", "custom_view"],
    });

    expect(
      intersectScopedToolPolicy(
        baseAllowlist,
        makeScopedToken({ toolMode: "readonly" }),
        catalog,
      ),
    ).toEqual({
      mode: "allowlist",
      allowedTools: ["get_user", "list_repos"],
    });
  });
});
