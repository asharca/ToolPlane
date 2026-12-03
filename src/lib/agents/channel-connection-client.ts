import type { AgentChannelConnectionView } from "@/lib/agents/channel-connections";

export type AgentChannelConnectionClientView = Pick<
  AgentChannelConnectionView,
  | "id"
  | "agentId"
  | "platform"
  | "platformLabel"
  | "name"
  | "status"
  | "credentialNames"
  | "credentialValues"
  | "missingStartCredentialNames"
  | "pairing"
  | "access"
  | "sessions"
  | "revisions"
  | "operator"
  | "lastError"
>;

export function toAgentChannelConnectionClientView(
  connection: AgentChannelConnectionView,
): AgentChannelConnectionClientView {
  return {
    id: connection.id,
    agentId: connection.agentId,
    platform: connection.platform,
    platformLabel: connection.platformLabel,
    name: connection.name,
    status: connection.status,
    credentialNames: connection.credentialNames,
    credentialValues: connection.credentialValues,
    missingStartCredentialNames: connection.missingStartCredentialNames,
    pairing: connection.pairing,
    access: connection.access,
    sessions: connection.sessions,
    revisions: connection.revisions,
    operator: connection.operator,
    lastError: connection.lastError,
  };
}
