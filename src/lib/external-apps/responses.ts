import "server-only";
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { A2A_LIMITS } from "@/lib/a2a/model";
import { discardAttachments } from "@/lib/attachments/uploads";
import { db } from "@/lib/db";
import {
  agentTurnEvents,
  cancelAgentTurn,
  readAgentTurn,
  startAgentTurn,
} from "./agent-target";
import {
  assistantTurnEvents,
  cancelAssistantTurn,
  readAssistantTurn,
  startAssistantTurn,
} from "./assistant-target";
import { takeDailyTurn, type ExternalUserPrincipal } from "./auth";
import { externalAppMcp } from "./connections";
import {
  bindConversation,
  countActiveTurns,
  countActiveWidgetTurns,
  hasActiveTurn,
  onTarget,
  ownedConversation,
  removeConversation,
} from "./conversations";
import { ExternalAppError } from "./errors";
import type { ExternalToolCall, StartedTurn } from "./events";
import { storeTurnFiles } from "./files";
import {
  assertModel,
  readCredentials,
  readTurnInput,
  type CreateResponseInput,
  type InputMessage,
} from "./input";
import {
  internalId,
  isTerminal,
  replayedEvents,
  settledResponse,
  type ResponseHead,
  type WireStreamEvent,
} from "./protocol";
import {
  isRecorded,
  recordedEvents,
  recordRun,
  runningResponse,
} from "./run-log";

const MAX_ASSISTANT_CHARACTERS = 200_000;
/** An admission takes seconds; an older one without a turn was interrupted. */
const ADMISSION_MS = 60_000;

const responseInclude = { conversation: true } as const;
export type StoredResponse = Prisma.ExternalAppResponseGetPayload<{
  include: typeof responseInclude;
}>;

export function responseHead(row: StoredResponse): ResponseHead {
  return {
    id: row.id,
    conversationId: row.conversationId,
    previousResponseId: row.previousResponseId,
    background: row.background,
    metadata: row.metadata as Record<string, string>,
    createdAt: row.createdAt,
  };
}

/** The app and end user both match, as for conversations. */
export async function ownedResponse(
  principal: ExternalUserPrincipal,
  id: string,
): Promise<StoredResponse & { turnId: string }> {
  const row = await db.externalAppResponse.findFirst({
    where: {
      id: internalId("response", id) ?? "",
      appId: principal.appId,
      subjectHash: principal.subjectHash,
      turnId: { not: null },
    },
    include: responseInclude,
  });
  if (!row?.turnId) throw new ExternalAppError("response_not_found");
  return { ...row, turnId: row.turnId };
}

export async function currentResponse(
  row: StoredResponse & { turnId: string },
) {
  const result = await onTarget(row.conversation, {
    assistant: () => readAssistantTurn(row.turnId),
    agent: () => readAgentTurn(row.turnId),
  });
  return result
    ? settledResponse(
        responseHead(row),
        row.toolCalls as unknown as ExternalToolCall[],
        result,
      )
    : runningResponse(responseHead(row));
}

export async function cancelResponse(
  principal: ExternalUserPrincipal,
  row: StoredResponse & { turnId: string },
) {
  await onTarget(row.conversation, {
    assistant: (threadId) =>
      cancelAssistantTurn(principal, threadId, row.turnId),
    agent: () => cancelAgentTurn(row.turnId),
  });
}

/** The conversation to continue; undefined starts a new one. */
async function continuedConversation(
  principal: ExternalUserPrincipal,
  input: CreateResponseInput,
) {
  const { conversation, previous_response_id: previousId } = input;
  if (conversation && previousId)
    throw new ExternalAppError("invalid_request", {
      param: "previous_response_id",
    });
  if (conversation)
    return {
      binding: await ownedConversation(
        principal,
        typeof conversation === "string" ? conversation : conversation.id,
      ),
      previousId: null,
    };
  if (!previousId) return undefined;
  const previous = await ownedResponse(principal, previousId);
  const latest = await db.externalAppResponse.findFirst({
    where: { conversationId: previous.conversationId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true },
  });
  if (latest?.id !== previous.id)
    throw new ExternalAppError("previous_response_not_latest", {
      param: "previous_response_id",
    });
  return { binding: previous.conversation, previousId: previous.id };
}

/** Replaces references to earlier replies with their text. */
async function resolveReferences(
  principal: ExternalUserPrincipal,
  input: CreateResponseInput["input"],
): Promise<string | InputMessage[]> {
  if (typeof input === "string") return input;
  const messages: InputMessage[] = [];
  for (const item of input) {
    if (!("id" in item)) messages.push(item);
    else if (item.id.startsWith("msg_")) {
      const row = await ownedResponse(
        principal,
        `resp_${item.id.slice("msg_".length)}`,
      );
      const { output } = await currentResponse(row);
      const reply = output.find((entry) => entry.type === "message");
      messages.push({
        role: "assistant",
        content:
          reply?.content
            .map((part) => (part.type === "output_text" ? part.text : ""))
            .join("\n") ?? "",
      });
    }
    // A tool call carries nothing this API disclosed, so there is nothing to add.
  }
  return messages;
}

/** Everything that makes two requests the same; credentials may rotate. */
function requestHash(input: CreateResponseInput): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.input,
        input.conversation ?? null,
        input.previous_response_id ?? null,
        input.metadata ?? null,
      ]),
    )
    .digest("hex");
}

/** The response an earlier request with this key already started. */
async function repeatedResponse(
  principal: ExternalUserPrincipal,
  idempotencyKey: string,
  hash: string,
): Promise<(StoredResponse & { turnId: string }) | null> {
  const row = await db.externalAppResponse.findUnique({
    where: {
      appId_subjectHash_idempotencyKey: {
        appId: principal.appId,
        subjectHash: principal.subjectHash,
        idempotencyKey,
      },
    },
    include: responseInclude,
  });
  if (!row) return null;
  if (row.requestHash !== hash)
    throw new ExternalAppError("idempotency_conflict");
  if (row.turnId) return { ...row, turnId: row.turnId };
  if (Date.now() - row.createdAt.getTime() < ADMISSION_MS)
    throw new ExternalAppError("conversation_busy", {}, 1);
  await db.externalAppResponse.deleteMany({
    where: { id: row.id, turnId: null },
  });
  return null;
}

export async function createResponse(
  principal: ExternalUserPrincipal,
  input: CreateResponseInput,
  idempotencyKey: string | null,
): Promise<StoredResponse & { turnId: string }> {
  assertModel(input.model);
  const isWidget = principal.auth.kind === "widget";
  if (isWidget && input.tools?.length)
    throw new ExternalAppError("invalid_request", { param: "tools" });
  const hash = requestHash(input);
  if (idempotencyKey) {
    const repeated = await repeatedResponse(principal, idempotencyKey, hash);
    if (repeated) return repeated;
  }
  const mcp = await externalAppMcp(principal);
  const credentials = readCredentials(input.tools, mcp);
  if (principal.requireUserMcpTokens) {
    const missing = mcp.filter(
      ({ id, identity }) => identity === "user" && !credentials[id],
    );
    if (missing.length)
      throw new ExternalAppError("mcp_token_required", {
        param: "tools",
        mcp: missing.map(({ id, name }) => ({ id, name })),
      });
  }
  const continued = await continuedConversation(principal, input);
  const turn = readTurnInput(
    await resolveReferences(principal, input.input),
    Boolean(continued),
  );
  if (isWidget && turn.files.length > 0)
    throw new ExternalAppError("invalid_request", { param: "input" });
  if (
    turn.text.length >
    (principal.target.kind === "agent"
      ? A2A_LIMITS.inputCharacters
      : MAX_ASSISTANT_CHARACTERS)
  )
    throw new ExternalAppError("request_too_large", { param: "input" });
  if (continued && (await hasActiveTurn(continued.binding)))
    throw new ExternalAppError("conversation_busy", {}, 1);
  if (
    principal.auth.kind === "widget" &&
    (await countActiveWidgetTurns(principal.appId)) >=
      principal.auth.widgetMaxConcurrent
  )
    throw new ExternalAppError("concurrency_limited", {}, 5);
  if ((await countActiveTurns(principal.appId)) >= principal.maxConcurrent)
    throw new ExternalAppError("concurrency_limited", {}, 5);
  await takeDailyTurn(principal);

  const binding = continued?.binding ?? (await bindConversation(principal));
  let row: StoredResponse | undefined;
  let files: Awaited<ReturnType<typeof storeTurnFiles>> = [];
  let started: StartedTurn;
  try {
    row = await db.externalAppResponse.create({
      data: {
        appId: principal.appId,
        subjectHash: principal.subjectHash,
        conversationId: binding.id,
        idempotencyKey,
        requestHash: hash,
        background: isWidget ? false : (input.background ?? false),
        previousResponseId: continued?.previousId ?? null,
        metadata: input.metadata ?? {},
      },
      include: responseInclude,
    });
    files = await storeTurnFiles(
      principal,
      turn.files,
      binding.conversationId ?? undefined,
    );
    const target = { text: turn.text, files, key: row.id, credentials };
    started = await onTarget<Promise<StartedTurn>>(binding, {
      assistant: (threadId) => startAssistantTurn(principal, threadId, target),
      agent: (conversationId) =>
        startAgentTurn(principal, conversationId, target),
    });
  } catch (error) {
    if (row) await db.externalAppResponse.deleteMany({ where: { id: row.id } });
    await discardAttachments(
      principal.scope.id,
      principal.scope.actorUserId,
      files.map((file) => file.id),
    );
    if (!continued)
      await removeConversation(
        principal.scope.id,
        principal.scope.actorUserId,
        principal.target.id,
        binding,
      );
    // Another request with the same idempotency key was first.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    )
      throw new ExternalAppError("conversation_busy", {}, 1);
    if (
      error instanceof ExternalAppError &&
      error.code === "target_unavailable" &&
      continued &&
      (await hasActiveTurn(binding))
    )
      throw new ExternalAppError("conversation_busy", {}, 1);
    throw error;
  }
  recordRun(responseHead(row), started.events);
  await db.externalAppResponse.update({
    where: { id: row.id },
    data: { turnId: started.turnId },
  });
  await db.externalAppConversation.updateMany({
    where: { id: binding.id },
    data: { updatedAt: new Date() },
  });
  return { ...row, turnId: started.turnId };
}

/**
 * The response's events after one of them. A run this process no longer holds
 * is replayed from storage; a resumed one then gets only its final event, as
 * the earlier numbering is gone.
 */
export async function* responseEvents(
  principal: ExternalUserPrincipal,
  row: StoredResponse & { turnId: string },
  after: number,
  signal: AbortSignal,
): AsyncGenerator<WireStreamEvent> {
  if (isRecorded(row.id)) {
    yield* recordedEvents(row.id, after, signal);
    return;
  }
  const events = onTarget(row.conversation, {
    assistant: (threadId) =>
      assistantTurnEvents(principal, threadId, row.turnId),
    agent: () => agentTurnEvents(row.turnId),
  });
  const aborted = Promise.withResolvers<null>();
  signal.addEventListener("abort", () => aborted.resolve(null), { once: true });
  if (signal.aborted) return;
  try {
    while (true) {
      const next = await Promise.race([events.next(), aborted.promise]);
      if (!next || next.done) return;
      if (next.value.type !== "completed") continue;
      for (const event of replayedEvents(
        responseHead(row),
        row.toolCalls as unknown as ExternalToolCall[],
        next.value.result,
      ))
        if (after < 0) yield event;
        else if (isTerminal(event))
          yield { ...event, sequence_number: after + 1 };
      return;
    }
  } finally {
    void events.return(undefined).catch(() => undefined);
  }
}
