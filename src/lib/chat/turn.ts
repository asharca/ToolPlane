import "server-only";
import type { WorkspaceScope } from "@/lib/workspace/scope";
import { workspaceScopeWhere } from "@/lib/workspace/scope";
import { enrichLogContext } from "@/lib/observability/context";
import { createUIMessageStream, type UIMessage } from "ai";
import { buildChatToolSet } from "@/lib/chat/tools";
import { wrapChatTools } from "@/lib/chat/durable-tools";
import { marketReleaseChecksum } from "@/lib/pi-packages/artifact";
import { runNativeAgent, uiMessagesToPi } from "@/lib/agents/native";
import { db } from "@/lib/db";
import { modelReasoningSupported } from "@/lib/agents/model";
import { DEFAULT_REASONING_LEVEL } from "@/lib/agents/constants";
import { createNativeUiStreamBridge } from "@/lib/agents/ui-stream";
import { hydrateWorkspaceAttachmentMessages } from "@/lib/attachments/messages";
import {
  parseChatAssistantModelParameters,
  type CreateChatTurnInput,
} from "@/lib/chat/schemas";
import type { ContextUsageSnapshot } from "@/lib/context-usage";
import type { AgentUIMessage } from "@/lib/agents/message-segments";
import type { EndUserCredentials } from "@/lib/external-apps/mcp-identity";
import { ChatServiceError } from "@/lib/chat/shared";
import {
  beginChatTurn,
  getChatThreadForExecution,
  getChatTurnReplay,
  resolveChatTurnModel,
} from "@/lib/chat/admission";
import {
  completeChatTurn,
  finishChatTurn,
  getChatHistoryForExecution,
} from "@/lib/chat/history";
import { buildKeylessWebSearchToolSet } from "@/lib/chat/keyless-web-search";
import {
  startChatRun,
  appendChatExecutionStage,
  chatExecutionFailureCode,
  chatRunErrorText,
  recoverStaleChatRuns,
  subscribeChatRun,
  type ChatRunOutput,
} from "@/lib/chat/run-control";
import { chatRunFailures } from "@/lib/chat/run-failures";
import type { ChatExecutionStage } from "@/lib/chat/execution-stage";
import { assertRuntimeOwner } from "@/lib/runtime/ownership-state";

/** The end user of an external app; their credentials live only as long as the run. */
export type ExternalChatUser = {
  appId: string;
  credentials: EndUserCredentials;
};

function configurationError(error: unknown) {
  return error instanceof ChatServiceError
    ? error
    : new ChatServiceError(500, "Chat configuration is unavailable");
}

/**
 * Admits one Assistant turn and starts its server-owned run, or resubscribes to
 * the run an identical request already started. Null means that run left nothing
 * to observe. Closing the returned stream never stops the run.
 */
export async function runChatTurn(
  scope: WorkspaceScope,
  threadId: string,
  input: CreateChatTurnInput,
  external?: ExternalChatUser,
): Promise<ChatRunOutput | null> {
  const last = input.messages.at(-1);
  if (!last) throw new ChatServiceError(400, "Invalid chat turn");
  const requestHash = marketReleaseChecksum({
    message: last,
    trigger: input.trigger,
    messageId: input.messageId ?? null,
    webSearchEnabled: input.webSearchEnabled ?? null,
    reasoningEffort: input.reasoningEffort ?? null,
    modelOverride: input.modelOverride ?? null,
  });
  try {
    await recoverStaleChatRuns(threadId);
    const replay = await getChatTurnReplay(
      scope.actorUserId,
      threadId,
      input.idempotencyKey,
      requestHash,
    );
    if (replay)
      return await subscribeChatRun(threadId, null, {
        workspace: scope,
        runId: replay.runId,
      });
  } catch (error) {
    throw configurationError(error);
  }
  const thread = await getChatThreadForExecution(
    scope.actorUserId,
    threadId,
    external?.appId,
  ).catch((error: unknown) => {
    throw configurationError(error);
  });
  if (!thread) throw new ChatServiceError(404, "Chat thread not found");
  enrichLogContext({
    workspaceId: thread.workspaceId,
    conversationId: threadId,
  });
  const { assistant } = thread;
  const effectiveWebSearchEnabled =
    input.webSearchEnabled ?? Boolean(assistant.webSearchEnabled);
  let provider = assistant.modelProvider;
  let modelId = assistant.model;
  if (input.modelOverride) {
    try {
      const historyParts = [
        ...thread.messages.flatMap((message) =>
          Array.isArray(message.parts) ? message.parts : [],
        ),
        ...last.parts,
      ];
      const modalities = new Set<string>();
      for (const part of historyParts) {
        if (
          !part ||
          typeof part !== "object" ||
          !("mediaType" in part) ||
          typeof part.mediaType !== "string"
        )
          continue;
        const modality = part.mediaType.split("/")[0];
        if (
          modality === "image" ||
          modality === "audio" ||
          modality === "video"
        )
          modalities.add(modality);
      }
      ({ provider, modelId } = await resolveChatTurnModel(
        scope,
        input.modelOverride,
        {
          tools:
            effectiveWebSearchEnabled ||
            assistant.mcpGrants.some(
              (grant) => grant.allowedToolNames.length > 0,
            ),
          reasoning: Boolean(
            input.reasoningEffort && input.reasoningEffort !== "default",
          ),
          modalities: [...modalities],
        },
      ));
    } catch (error) {
      throw configurationError(error);
    }
  }
  if (!provider || !modelId) {
    throw new ChatServiceError(
      400,
      "This chat assistant has no model configured",
    );
  }
  const effectiveProvider = provider;
  const effectiveModel = modelId;
  const requestedReasoning =
    input.reasoningEffort && input.reasoningEffort !== "default"
      ? input.reasoningEffort
      : (assistant.reasoningEffort ?? DEFAULT_REASONING_LEVEL);
  const modelRecord = requestedReasoning
    ? await db.providerModel.findFirst({
        where: {
          providerId: effectiveProvider.id,
          modelId: effectiveModel,
          provider: { workspace: workspaceScopeWhere(scope) },
        },
        select: { capabilities: true },
      })
    : null;
  const reasoningEffort =
    requestedReasoning &&
    modelReasoningSupported(effectiveProvider, effectiveModel, modelRecord)
      ? requestedReasoning
      : undefined;

  const targetMessageId =
    input.trigger === "regenerate-message"
      ? (input.messageId ?? thread.branch.activeMessageId ?? undefined)
      : input.messageId;
  assertRuntimeOwner();
  const turn = await beginChatTurn(
    threadId,
    last.parts as unknown as Array<Record<string, unknown>>,
    scope,
    {
      trigger: input.trigger,
      messageId: targetMessageId,
      clientLastMessageId: last.id,
      modelId,
      modelProviderId: provider.id,
      expectedAssistantId: assistant.id,
      expectedAssistantRevisionId: thread.assistantRevisionId ?? undefined,
      idempotencyKey: input.idempotencyKey,
      requestHash,
    },
  );
  enrichLogContext({ runId: turn.id });

  let executionError: unknown;
  let succeeded = false;
  let finalParts: Array<Record<string, unknown>> = [];
  let finalCancelled = false;
  let output: ChatRunOutput;
  const runScope = {
    threadId,
    turnId: turn.id,
    assistantMessageId: turn.assistantMessageId,
    workspace: scope,
  };
  try {
    output = await startChatRun(
      runScope,
      (runSignal, fence) => {
        const unknownEffect = new AbortController();
        const signal = AbortSignal.any([runSignal, unknownEffect.signal]);
        let stage: ChatExecutionStage | undefined;
        const publishStage = async (next: ChatExecutionStage) => {
          if (stage === next) return;
          await appendChatExecutionStage(runScope, fence, next);
          stage = next;
        };
        return createUIMessageStream<AgentUIMessage>({
          generateId: () => turn.assistantMessageId,
          execute: async ({ writer }) => {
            writer.write({
              type: "start",
              messageId: turn.assistantMessageId,
            });
            writer.write({
              type: "data-model",
              data: {
                providerId: effectiveProvider.id,
                model: effectiveModel,
              },
            });
            const uiStream = createNativeUiStreamBridge(
              writer,
              `chat-${turn.id}`,
            );
            const contextUsage: { current: ContextUsageSnapshot | null } = {
              current: null,
            };
            try {
              await publishStage("preparing");
              // Drain both branches before finishing the turn, including on
              // failure: remote discovery may still own deployment lifecycle work.
              const [remoteToolsResult, historyResult] =
                await Promise.allSettled([
                  buildChatToolSet({
                    assistantId: assistant.id,
                    workspace: scope,
                    config: thread.revisionConfig,
                    signal,
                    endUser: external,
                  }),
                  (async () => {
                    const persistedHistory = await getChatHistoryForExecution(
                      scope.actorUserId,
                      threadId,
                      turn.historyLeafId,
                    );
                    const history = persistedHistory.map((message) => ({
                      id: message.id,
                      role: message.role,
                      parts: message.parts,
                    }));
                    return (await hydrateWorkspaceAttachmentMessages(
                      history as unknown as Array<{
                        role: string;
                        parts: Array<Record<string, unknown>>;
                      }>,
                      {
                        workspaceId: thread.workspaceId,
                        scope: { chatThreadId: threadId },
                        signal,
                      },
                    )) as UIMessage[];
                  })(),
                ]);
              // Keep the original preparation error precedence, not completion order.
              if (remoteToolsResult.status === "rejected")
                throw remoteToolsResult.reason;
              if (historyResult.status === "rejected")
                throw historyResult.reason;
              const hydratedHistory = historyResult.value;
              const tools = wrapChatTools(
                {
                  ...remoteToolsResult.value,
                  ...(effectiveWebSearchEnabled
                    ? buildKeylessWebSearchToolSet(signal)
                    : {}),
                },
                {
                  threadId,
                  turnId: turn.id,
                  assistantMessageId: turn.assistantMessageId,
                  workspace: scope,
                  fence,
                  signal,
                  onUnknownOutcome: (error) => unknownEffect.abort(error),
                },
              );
              signal.throwIfAborted();
              await runNativeAgent({
                provider: effectiveProvider,
                modelId: effectiveModel,
                systemPrompt: assistant.systemPrompt ?? "",
                messages: uiMessagesToPi(hydratedHistory),
                tools,
                maxSteps: assistant.maxSteps,
                modelParameters: parseChatAssistantModelParameters(
                  assistant.modelParameters,
                ),
                reasoningEffort,
                signal,
                onModelRequest: () => publishStage("waiting-model"),
                onEvent: async (event) => {
                  if (
                    ((event.type === "text_delta" ||
                      event.type === "thinking_delta" ||
                      event.type === "toolcall_delta") &&
                      event.delta.length > 0) ||
                    event.type === "toolcall_start" ||
                    event.type === "toolcall_end"
                  )
                    await publishStage("generating");
                  uiStream.onEvent(event);
                },
                onToolResult: uiStream.onToolResult,
                onContextUsage: (usage) => {
                  contextUsage.current = usage;
                },
              });
              signal.throwIfAborted();
              uiStream.finish();
              const usage = contextUsage.current;
              if (usage) {
                writer.write({
                  type: "message-metadata",
                  messageMetadata: {
                    usage: { totalTokens: usage.usedTokens },
                  },
                });
                writer.write({ type: "data-context-usage", data: usage });
              }
              succeeded = true;
              writer.write({ type: "finish" });
            } catch (error) {
              executionError = signal.aborted ? signal.reason : error;
              uiStream.finish();
              if (signal.aborted && signal.reason?.name === "AbortError") {
                writer.write({ type: "abort" });
              } else {
                throw executionError;
              }
            }
          },
          onError: chatRunErrorText,
          onFinish: async ({ responseMessage, isAborted, outcome }) => {
            finalParts = responseMessage.parts as unknown as Array<
              Record<string, unknown>
            >;
            finalCancelled = Boolean(
              signal.aborted && signal.reason?.name === "AbortError",
            );
            if (
              !succeeded ||
              isAborted ||
              signal.aborted ||
              outcome.status === "failed"
            ) {
              succeeded = false;
              executionError ??=
                outcome.status === "failed" ? outcome.error : signal.reason;
            }
          },
        });
      },
      async (fence) => {
        if (succeeded) {
          await completeChatTurn(
            threadId,
            turn.id,
            turn.assistantMessageId,
            finalParts,
            fence,
          );
          return { outcome: "success" as const };
        } else {
          await finishChatTurn(
            threadId,
            turn.id,
            finalCancelled ? "cancelled" : "failed",
            chatRunFailures.text(
              finalCancelled
                ? "CHAT_RUN_CANCELLED"
                : chatExecutionFailureCode(executionError),
            ),
            turn.assistantMessageId,
            finalParts,
            fence,
          );
          return {
            outcome: finalCancelled
              ? ("cancelled" as const)
              : ("error" as const),
            error: executionError,
          };
        }
      },
    );
  } catch (error) {
    await finishChatTurn(
      threadId,
      turn.id,
      "failed",
      error instanceof Error ? error.message : "Chat start failed",
      turn.assistantMessageId,
    );
    throw error;
  }
  return output;
}
