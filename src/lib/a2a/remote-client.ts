import "server-only";
import { getTransportSettings } from "@/lib/admin/transport-settings";
import {
  AgentCard,
  type Message,
  Part,
  type Task,
  TaskState,
  type SendMessageResult,
} from "@a2a-js/sdk";
import { ClientFactory, JsonRpcTransportFactory } from "@a2a-js/sdk/client";
import type { A2ALogBinding } from "@/lib/observability/a2a-log";
import {
  RemoteA2AError,
  fetchRemoteJson,
  remotePair,
  remoteUrl,
  remoteRpcFetch,
} from "./remote-network";
import { validateCardWire } from "./remote-wire";
import { a2aFailures } from "./errors";
import { A2A_LIMITS, textArtifact } from "./model";

function decodeRemoteCard(raw: unknown): AgentCard {
  if (
    !raw ||
    typeof raw !== "object" ||
    Buffer.byteLength(JSON.stringify(raw)) > 65_536
  )
    throw new RemoteA2AError("INVALID_CARD_SIZE");
  try {
    validateCardWire(raw);
  } catch {
    throw new RemoteA2AError("INVALID_CARD_STRUCTURE");
  }
  return AgentCard.fromJSON(raw);
}
/** Reject unsupported peer profiles explicitly; never silently select another URL or the v0.3 layer. */
export function validateRemoteCard(
  raw: unknown,
  rpcUrl: string,
  hasCredential: boolean,
): AgentCard {
  const card = decodeRemoteCard(raw);
  if (
    !card.name.trim() ||
    card.name.length > 200 ||
    !card.version ||
    !card.skills.length ||
    card.skills.length > 100 ||
    !card.defaultInputModes.length ||
    !card.defaultOutputModes.length ||
    [...card.defaultInputModes, ...card.defaultOutputModes].some(
      (mode) =>
        !/^(?:\*|[a-z0-9!#$&^_.+-]+)\/(?:\*|[a-z0-9!#$&^_.+-]+)$/i.test(mode),
    )
  )
    throw new RemoteA2AError("CARD_MIME_REQUIRED");
  const selected = card.supportedInterfaces.filter(
    (item) =>
      item.url === rpcUrl &&
      item.protocolBinding === "JSONRPC" &&
      item.protocolVersion === "1.0",
  );
  if (
    selected.length !== 1 ||
    (selected[0].tenant && selected[0].tenant.length > 200)
  )
    throw new RemoteA2AError("CARD_RPC_ADDRESS_REQUIRED");
  if (card.capabilities?.extensions.some((extension) => extension.required))
    throw new RemoteA2AError("CARD_EXTENSION_UNSUPPORTED");
  const alternatives = card.securityRequirements;
  if (
    alternatives.length &&
    !alternatives.some((requirement) => {
      const names = Object.keys(requirement.schemes);
      if (!names.length) return true;
      const scheme = card.securitySchemes[names[0]]?.scheme;
      return (
        hasCredential &&
        names.length === 1 &&
        requirement.schemes[names[0]].list.length === 0 &&
        scheme?.$case === "httpAuthSecurityScheme" &&
        scheme.value.scheme.toLowerCase() === "bearer"
      );
    })
  )
    throw new RemoteA2AError("CARD_AUTH_UNSUPPORTED");
  // A local transport selection, not a signed-card verification or republication of the peer's identity.
  return { ...card, supportedInterfaces: selected };
}
export async function discoverRemoteConnection(
  cardUrl: string,
  token?: string,
  signal?: AbortSignal,
  explicitRpcUrl?: string,
): Promise<{ card: AgentCard; cardUrl: string; rpcUrl: string }> {
  const policy = await getTransportSettings();
  const approvedCardUrl = remoteUrl(cardUrl, policy).href;
  const explicitPair =
    explicitRpcUrl === undefined
      ? undefined
      : remotePair(approvedCardUrl, explicitRpcUrl, policy);
  const response = await fetchRemoteJson(
    approvedCardUrl,
    "GET",
    undefined,
    token,
    signal,
    policy,
  );
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw new RemoteA2AError("INVALID_CARD_JSON");
  }
  let pair = explicitPair;
  if (!pair) {
    const candidates = decodeRemoteCard(raw).supportedInterfaces.filter(
      (item) => {
        if (
          item.protocolBinding !== "JSONRPC" ||
          item.protocolVersion !== "1.0"
        )
          return false;
        try {
          remotePair(approvedCardUrl, item.url, policy);
          return true;
        } catch (error) {
          if (error instanceof RemoteA2AError) return false;
          throw error;
        }
      },
    );
    if (candidates.length !== 1)
      throw new RemoteA2AError(
        candidates.length ? "CARD_RPC_AMBIGUOUS" : "CARD_RPC_UNAVAILABLE",
      );
    pair = remotePair(approvedCardUrl, candidates[0].url, policy);
  }
  return {
    ...pair,
    card: validateRemoteCard(raw, pair.rpcUrl, Boolean(token)),
  };
}
export function createRemoteClient(
  card: AgentCard,
  rpcUrl: string,
  token: string | undefined,
  binding: A2ALogBinding,
) {
  return new ClientFactory({
    transports: [
      new JsonRpcTransportFactory({
        fetchImpl: remoteRpcFetch(rpcUrl, token, binding),
      }),
    ],
    preferredTransports: ["JSONRPC"],
    clientConfig: { acceptedOutputModes: ["*/*"] },
  }).createFromAgentCard(
    validateRemoteCard(AgentCard.toJSON(card), rpcUrl, Boolean(token)),
  );
}
export function remoteText(parts: Message["parts"]) {
  if (
    parts.length > 32 ||
    parts.some(
      (part) =>
        !part.content || !["text", "raw", "url"].includes(part.content.$case),
    )
  )
    throw new RemoteA2AError("REMOTE_PART_UNSUPPORTED");
  const text = parts
    .filter((part) => part.content?.$case === "text")
    .map((part) => part.content?.value ?? "")
    .join("\n");
  if (text.length > A2A_LIMITS.outputCharacters)
    throw new RemoteA2AError("REMOTE_OUTPUT_LIMIT");
  return text;
}
/** Remote task IDs remain private execution bindings; local tasks retain their own identity and history. */
export function remoteResult(result: SendMessageResult | Task) {
  if (!("id" in result)) {
    const message = result as Message;
    if (
      message.role !== 2 ||
      !message.messageId ||
      message.contextId.length > 200
    )
      throw new RemoteA2AError("INVALID_REMOTE_MESSAGE");
    return {
      state: TaskState.TASK_STATE_COMPLETED,
      text: remoteText(message.parts),
      // Message-only peers keep conversation continuity through contextId alone.
      contextId: message.contextId || undefined,
      artifacts: [
        {
          artifactId: `message-${message.messageId}`,
          name: "result",
          parts: message.parts,
        },
      ],
      message: undefined,
    };
  }
  const task = result as Task;
  if (
    !task.id ||
    task.id.length > 200 ||
    !task.contextId ||
    task.contextId.length > 200 ||
    !task.status ||
    ![1, 2, 3, 4, 5, 6, 7, 8].includes(task.status.state) ||
    task.artifacts.length > 16
  )
    throw new RemoteA2AError("INVALID_REMOTE_TASK");
  const text = task.artifacts
    .map((artifact) => remoteText(artifact.parts))
    .join("\n\n");
  const reason =
    task.status.state === TaskState.TASK_STATE_FAILED
      ? "REMOTE_TASK_FAILED"
      : task.status.state === TaskState.TASK_STATE_REJECTED
        ? "REMOTE_TASK_REJECTED"
        : undefined;
  const message = task.status.message;
  const detail = reason
    ? a2aFailures.text(reason)
    : message
      ? remoteText(message.parts)
      : "";
  if (text.length + detail.length > A2A_LIMITS.outputCharacters)
    throw new RemoteA2AError("REMOTE_OUTPUT_LIMIT");
  return {
    state: task.status.state,
    text,
    detail: detail.slice(0, 4096),
    taskId: task.id,
    contextId: task.contextId,
    artifacts: task.artifacts,
    message:
      reason && message
        ? { ...message, parts: [Part.fromJSON({ text: detail })] }
        : message,
  };
}
export { textArtifact };
