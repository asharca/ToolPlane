// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  CreateResponseSchema,
  normalizeMcpServerUrl,
  readCredentials,
} from "@/lib/external-apps/input";
import {
  isMcpAvailableForExternalTurn,
  mcpIdentity,
} from "@/lib/external-apps/mcp-identity";

describe("external app MCP URL matching", () => {
  it("normalizes HTTP(S) MCP URLs without blocking loopback or private hosts", () => {
    expect(normalizeMcpServerUrl(" https://MCP.Example.COM:443/v1/mcp/ ")).toBe(
      "https://mcp.example.com/v1/mcp",
    );
    expect(normalizeMcpServerUrl("http://127.0.0.1:8080/mcp/")).toBe(
      "http://127.0.0.1:8080/mcp",
    );
    expect(normalizeMcpServerUrl("http://localhost:80/")).toBe(
      "http://localhost/",
    );
    expect(
      normalizeMcpServerUrl("https://api.example.com/mcp/?version=2"),
    ).toBe("https://api.example.com/mcp?version=2");

    expect(normalizeMcpServerUrl("")).toBeNull();
    expect(normalizeMcpServerUrl("not a url")).toBeNull();
    expect(normalizeMcpServerUrl("ftp://example.com/mcp")).toBeNull();
    expect(
      normalizeMcpServerUrl("https://user:pass@example.com/mcp"),
    ).toBeNull();
    expect(normalizeMcpServerUrl("https://example.com/mcp#frag")).toBeNull();
  });

  it("matches bound MCPs by server_label, unique server_url, or both", () => {
    const bound = [
      { id: "dep_lib", name: "Library", url: "https://lib.example.com/mcp" },
      { id: "dep_crm", name: "CRM", url: "https://crm.example.com/mcp/" },
      { id: "dep_dup_a", name: "Dup A", url: "https://dup.example.com/mcp" },
      { id: "dep_dup_b", name: "Dup B", url: "https://dup.example.com/mcp/" },
      { id: "dep_local", name: "Local", url: null },
    ];

    // Legacy server_label = deployment.id
    expect(
      readCredentials(
        [{ type: "mcp", server_label: "dep_lib", authorization: "tok-1" }],
        bound,
      ),
    ).toEqual({ dep_lib: { authorization: "Bearer tok-1" } });

    // server_label + matching normalized server_url
    expect(
      readCredentials(
        [
          {
            type: "mcp",
            server_label: "dep_lib",
            server_url: "HTTPS://LIB.example.com:443/mcp/",
            authorization: "tok-2",
          },
        ],
        bound,
      ),
    ).toEqual({ dep_lib: { authorization: "Bearer tok-2" } });

    // server_label + mismatched server_url is rejected
    expect(() =>
      readCredentials(
        [
          {
            type: "mcp",
            server_label: "dep_lib",
            server_url: "https://other.example.com/mcp",
            authorization: "tok-2",
          },
        ],
        bound,
      ),
    ).toThrow(/match an MCP connection/);

    // Arbitrary display server_label + unique normalized server_url
    expect(
      readCredentials(
        [
          {
            type: "mcp",
            server_label: "my-crm",
            server_url: "https://CRM.example.com/mcp",
            headers: { "X-Api-Key": "k-1" },
          },
        ],
        bound,
      ),
    ).toEqual({ dep_crm: { "x-api-key": "k-1" } });

    // Omitted server_label + unique server_url
    expect(
      readCredentials(
        [
          {
            type: "mcp",
            server_url: "https://lib.example.com/mcp/",
            authorization: "tok-3",
          },
        ],
        bound,
      ),
    ).toEqual({ dep_lib: { authorization: "Bearer tok-3" } });

    // Unbound server_url is rejected
    expect(() =>
      readCredentials(
        [
          {
            type: "mcp",
            server_url: "https://unknown.example.com/mcp",
            authorization: "tok-3",
          },
        ],
        bound,
      ),
    ).toThrow(/match an MCP connection/);

    // Duplicate bound URLs return mcp_server_ambiguous with both entries
    let ambiguous: unknown;
    try {
      readCredentials(
        [
          {
            type: "mcp",
            server_url: "https://dup.example.com/mcp",
            authorization: "tok-dup",
          },
        ],
        bound,
      );
    } catch (error) {
      ambiguous = error;
    }
    expect(ambiguous).toMatchObject({
      status: 400,
      code: "mcp_server_ambiguous",
      details: {
        param: "tools",
        mcp: [
          { id: "dep_dup_a", name: "Dup A" },
          { id: "dep_dup_b", name: "Dup B" },
        ],
      },
    });

    // Duplicate tool entries resolving to the same server.id (by ID and by URL) are rejected
    expect(() =>
      readCredentials(
        [
          { type: "mcp", server_label: "dep_lib", authorization: "tok-a" },
          {
            type: "mcp",
            server_url: "https://lib.example.com/mcp/",
            authorization: "tok-b",
          },
        ],
        bound,
      ),
    ).toThrow(/invalid/i);
  });

  it("requires either server_label or server_url in CreateResponseSchema", () => {
    expect(
      CreateResponseSchema.safeParse({
        input: "hello",
        tools: [{ type: "mcp", server_url: "https://lib.example.com/mcp" }],
      }).success,
    ).toBe(true);
    expect(
      CreateResponseSchema.safeParse({
        input: "hello",
        tools: [{ type: "mcp", server_label: "dep_lib" }],
      }).success,
    ).toBe(true);
    expect(
      CreateResponseSchema.safeParse({
        input: "hello",
        tools: [{ type: "mcp", authorization: "tok" }],
      }).success,
    ).toBe(false);
  });
});

describe("external app MCP identity availability", () => {
  const remoteAuth = {
    id: "dep_user",
    source: "remote",
    installCfg: { authType: "bearer" },
  };
  const remoteAnon = {
    id: "dep_anon",
    source: "remote",
    installCfg: { authType: "none" },
  };
  const localNpm = {
    id: "dep_local",
    source: "npm",
    installCfg: {},
  };

  it("allows only anonymous, explicitly shared, or credentialed user MCPs", () => {
    expect(mcpIdentity(remoteAuth, [])).toBe("user");
    expect(mcpIdentity(remoteAuth, ["dep_user"])).toBe("shared");
    expect(mcpIdentity(remoteAnon, [])).toBe("anonymous");
    expect(mcpIdentity(localNpm, [])).toBe("refused");
    expect(mcpIdentity(localNpm, ["dep_local"])).toBe("shared");

    expect(isMcpAvailableForExternalTurn(remoteAnon, [], undefined)).toBe(true);
    expect(isMcpAvailableForExternalTurn(remoteAuth, [], undefined)).toBe(
      false,
    );
    expect(
      isMcpAvailableForExternalTurn(remoteAuth, [], {
        dep_user: { authorization: "Bearer u" },
      }),
    ).toBe(true);
    expect(
      isMcpAvailableForExternalTurn(remoteAuth, ["dep_user"], undefined),
    ).toBe(true);
    expect(isMcpAvailableForExternalTurn(localNpm, [], undefined)).toBe(false);
    expect(
      isMcpAvailableForExternalTurn(localNpm, [], {
        dep_local: { authorization: "Bearer u" },
      }),
    ).toBe(false);
    expect(
      isMcpAvailableForExternalTurn(localNpm, ["dep_local"], undefined),
    ).toBe(true);
  });
});
