import "server-only";

export type SessionMcpContext = {
  workspaceId: string;
  agentId: string;
  agentRevisionId: string;
  conversationId?: string;
  a2aContextId?: string;
};

/**
 * Derive session MCP identity from a runtime token or turn options.
 * When both are present, `a2aContextId` takes precedence to match the MCP RPC
 * gateway so prewarming and execution target the same session-mcp process ID.
 */
export function sessionMcpContextFromIdentity(input: {
  workspaceId: string;
  agentId: string;
  agentRevisionId: string;
  conversationId?: string;
  a2aContextId?: string;
}): SessionMcpContext {
  return {
    workspaceId: input.workspaceId,
    agentId: input.agentId,
    agentRevisionId: input.agentRevisionId,
    ...(input.a2aContextId
      ? { a2aContextId: input.a2aContextId }
      : { conversationId: input.conversationId }),
  };
}
