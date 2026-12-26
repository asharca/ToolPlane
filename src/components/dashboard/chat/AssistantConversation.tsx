"use client";

import { useAgentUiLabels } from "../agent-ui-labels";
import { apiRequest } from "@/lib/client/api";
import {
  lostConversationAccess,
  useSnapshotOrder,
} from "@/lib/hooks/use-snapshot-order";
import type {
  AssistantUIMessage,
  ChatMessageMetadata,
} from "@/lib/chat/message-outcome";
import { chatRunFailures } from "@/lib/chat/run-failures";
import {
  DisplayError,
  displayErrorText,
} from "@/components/dashboard/display-error";
import {
  ManageFilesButton,
  STORAGE_QUOTA_EXCEEDED,
} from "@/components/dashboard/ManageFilesButton";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import type { FileUIPart } from "ai";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  ArrowUp,
  Bot,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Database,
  Globe,
  GitBranch,
  Loader2,
  Paperclip,
  Pencil,
  RotateCcw,
  Square,
  ScrollText,
  SlidersHorizontal,
  type LucideIcon,
} from "lucide-react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/motion/button";
import {
  ConversationErrorCard,
  conversationErrorActionClassName,
} from "@/components/dashboard/ConversationErrorCard";
import {
  ConversationMessageShell,
  conversationUserBubbleClassName,
} from "@/components/dashboard/ConversationMessage";
import { ConversationContentBlocks } from "@/components/dashboard/ConversationContentBlocks";
import {
  projectContent,
  replyText,
} from "@/lib/conversation/content-projection";
import type {
  ContentStep,
  ContentToolOverride,
  ToolBlockStatus,
} from "@/lib/conversation/content-blocks";
import {
  ConversationContextUsage,
  ConversationFilePreview,
  conversationComposerDockClassName,
  conversationComposerSurfaceClassName,
} from "@/components/dashboard/ConversationComposer";
import { resolveContextUsage } from "@/lib/context-usage";
import {
  ComposerModelSelect,
  type ModelSelection,
  type ModelProviderOption,
} from "@/components/dashboard/ComposerModelSelect";
import {
  MessageBubble,
  MessageBubbleContent,
  MessageFooter,
} from "@/components/agents/message";
import { MessageScroller } from "@/components/agents/message-scroller";
import { CopyButton } from "@/components/dashboard/CopyButton";
import { cn } from "@/lib/utils";
import {
  CHAT_EXECUTION_LABELS,
  readChatExecutionProgress,
  type ChatExecutionProgress,
} from "@/lib/chat/execution-stage";
import {
  ComposerMenu,
  type ComposerMenuItem,
  useComposerMenu,
} from "@/components/dashboard/composer-menu";
import { useMcpComposerMenu } from "@/components/dashboard/composer-mcp-menu";
import {
  selectionSupportsReasoning,
  type ReasoningEffort,
  type ReasoningLevel,
} from "@/lib/agents/constants";
import { ComposerToolsButton } from "@/components/dashboard/ComposerToolsButton";
import { ComposerToolbarCustomizer } from "@/components/dashboard/ComposerToolbarCustomizer";
import {
  RevisionUpgradeNotice,
  McpToolsUpdatedNote,
} from "@/components/dashboard/RevisionUpgradeNotice";
import type { RevisionMcpToolChange } from "@/lib/revisions/upgrade-diff";
import type { ChatBranchNavigation } from "@/lib/chat/branches";
import {
  ComposerDropOverlay,
  ScrollToBottomButton,
  uploadWorkspaceAttachments,
  useComposerFileDrop,
} from "@/components/dashboard/ConversationUxPrimitives";

export type AssistantAutoSubmitPayload = {
  key: string;
  threadId: string;
  text: string;
  files: FileUIPart[];
  modelOverride?: ModelSelection;
  reasoningEffort?: ReasoningEffort;
  webSearchEnabled: boolean;
};

const CHAT_RUN_FAILURE_BY_TEXT = new Map(
  chatRunFailures.codes.map((code) => [chatRunFailures.text(code), code]),
);

const TOOLBAR_KEY = "toolplane.chat.composer.toolbar";
const TOOLBAR_EVENT = "toolplane:chat-composer-toolbar";
const DEFAULT_TOOLBAR_IDS = [
  "mcp-prompts",
  "resources",
  "web-search",
  "attachments",
];
const DEFAULT_TOOLBAR_VALUE = JSON.stringify(DEFAULT_TOOLBAR_IDS);

function subscribeToolbar(listener: () => void) {
  window.addEventListener("storage", listener);
  window.addEventListener(TOOLBAR_EVENT, listener);
  return () => {
    window.removeEventListener("storage", listener);
    window.removeEventListener(TOOLBAR_EVENT, listener);
  };
}

function readToolbar() {
  try {
    return localStorage.getItem(TOOLBAR_KEY) ?? DEFAULT_TOOLBAR_VALUE;
  } catch {
    return DEFAULT_TOOLBAR_VALUE;
  }
}

type ToolbarOption = { id: string; label: string; icon: LucideIcon };

type Confirmation = {
  id: string;
  toolCallId: string;
  toolName: string;
  input: unknown;
  status: string;
  error?: string | null;
  result?: unknown;
};
type Snapshot = {
  runId: string;
  cursor: number;
  status: string;
  phase: string;
  execution?: ChatExecutionProgress | null;
  stopRequested: boolean;
  error?: string | null;
  messages: Array<{
    id: string;
    role?: string;
    parts: AssistantUIMessage["parts"];
    metadata?: ChatMessageMetadata;
  }>;
  confirmations: Confirmation[];
};
type HistoryResponse = (Snapshot | { runId?: never }) & {
  history?: AssistantUIMessage[];
};
type Submission = {
  key: string;
  text: string;
  files: FileUIPart[];
  messageId: string;
  editMessageId?: string;
  regenerateId?: string;
  reasoningEffort?: ReasoningEffort;
  webSearchEnabled: boolean;
  modelOverride?: ModelSelection;
};

type SavedMessage = Snapshot["messages"][number];

// Merges are cached per input pair so a message both sides left unchanged keeps
// its identity across renders, and its memoized row skips streamed increments.
const mergedMessages = new WeakMap<
  AssistantUIMessage,
  WeakMap<SavedMessage, AssistantUIMessage>
>();
const savedOnlyMessages = new WeakMap<SavedMessage, AssistantUIMessage>();

export function reconcileAssistantMessages(
  messages: AssistantUIMessage[],
  savedMessages: Snapshot["messages"],
  optimisticUserId?: string,
  preferLiveAssistant = false,
): AssistantUIMessage[] {
  const saved = new Map(savedMessages.map((message) => [message.id, message]));
  const savedUser = savedMessages.find((message) => message.role === "user");
  const merged = new Map<string, AssistantUIMessage>();
  for (const message of messages) {
    const replacement =
      message.id === optimisticUserId ? savedUser : saved.get(message.id);
    let next = message;
    if (replacement && !(preferLiveAssistant && message.role === "assistant")) {
      let byReplacement = mergedMessages.get(message);
      if (!byReplacement) {
        byReplacement = new WeakMap();
        mergedMessages.set(message, byReplacement);
      }
      let cached = byReplacement.get(replacement);
      if (!cached) {
        cached = {
          ...message,
          ...replacement,
          role: replacement.role ?? message.role,
        } as AssistantUIMessage;
        byReplacement.set(replacement, cached);
      }
      next = cached;
    }
    merged.set(next.id, next);
  }
  for (const message of savedMessages) {
    if (merged.has(message.id)) continue;
    let cached = savedOnlyMessages.get(message);
    if (!cached) {
      cached = {
        ...message,
        role: message.role ?? "assistant",
      } as AssistantUIMessage;
      savedOnlyMessages.set(message, cached);
    }
    merged.set(message.id, cached);
  }
  return Array.from(merged.values());
}

type EditingMessage = {
  id: string;
  text: string;
  files: Array<{ key: string; part: FileUIPart }>;
};

const messageActionClassName =
  "size-7 rounded-lg border-0 bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-3.5";
const hoverActionClassName =
  "opacity-0 pointer-events-none transition-opacity group-hover/message:opacity-100 group-hover/message:pointer-events-auto group-focus-within/message:opacity-100 group-focus-within/message:pointer-events-auto [@media(hover:none)]:opacity-100 [@media(hover:none)]:pointer-events-auto motion-reduce:transition-none";

/**
 * One transcript message. Memoized so a streamed increment re-renders only the
 * live reply: the conversation keeps every prop of a finished message stable.
 */
const AssistantConversationMessage = memo(
  function AssistantConversationMessage({
    message,
    assistantName,
    showIdentity,
    last,
    streaming,
    failureShown,
    activeLabel,
    liveModelName,
    providers,
    branchNav,
    onSwitchBranch,
    onStartBranch,
    readOnly,
    observeOnly = false,
    running,
    branchBusy,
    canRegenerate,
    onRegenerate,
    toolOverride,
    extraSteps,
    editing,
    editBlocked,
    onEditingChange,
    onSubmitEdit,
    editTextareaRef,
  }: {
    message: AssistantUIMessage;
    assistantName: string;
    showIdentity: boolean;
    last: boolean;
    streaming: boolean;
    /** The conversation's error card already reports this reply's failure. */
    failureShown: boolean;
    activeLabel?: string;
    /** The model a streaming reply runs on before it records its own. */
    liveModelName?: string;
    providers: ModelProviderOption[];
    branchNav?: ChatBranchNavigation;
    onSwitchBranch?: (messageId: string) => void | Promise<void>;
    onStartBranch: (id: string) => void;
    readOnly: boolean;
    observeOnly?: boolean;
    running: boolean;
    branchBusy: boolean;
    canRegenerate: boolean;
    onRegenerate: (messageId: string) => Promise<void>;
    toolOverride?: (toolCallId: string) => ContentToolOverride | undefined;
    extraSteps?: ContentStep[];
    /** The draft, when this is the message being edited. */
    editing: EditingMessage | null;
    editBlocked: boolean;
    onEditingChange: Dispatch<SetStateAction<EditingMessage | null>>;
    /** Given only to the message being edited. */
    onSubmitEdit?: () => Promise<void>;
    editTextareaRef: RefObject<HTMLTextAreaElement | null>;
  }) {
    const t = useTranslations("console.chatAssistants");
    const composerT = useTranslations("console.agents");
    const common = useTranslations("common");
    const assistant = message.role === "assistant";
    const text = !assistant
      ? message.parts
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n\n")
      : streaming
        ? ""
        : replyText(message.parts);
    const failure = message.metadata?.failure;
    const outcome =
      !assistant || streaming
        ? null
        : failure
          ? failureShown
            ? null
            : t(
                `runFailures.${CHAT_RUN_FAILURE_BY_TEXT.get(failure) ?? "CHAT_RUN_FAILED"}`,
              )
          : !extraSteps &&
              !projectContent(message.id, message.parts, { streaming: false })
                .length
            ? t("emptyReply")
            : null;
    const actionVisibility = last || branchNav ? "" : hoverActionClassName;
    const inlineBranchPager =
      branchNav && onSwitchBranch ? (
        <fieldset
          aria-label={t("conversationBranches")}
          className="inline-flex items-center gap-0.5 text-xs text-muted-foreground"
        >
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className={messageActionClassName}
            disabled={readOnly || running || branchBusy}
            aria-label={common("previous")}
            onClick={() => void onSwitchBranch(branchNav.previousMessageId)}
          >
            <ChevronLeft className="size-3.5" />
          </Button>
          <span className="min-w-8 text-center tabular-nums">
            {branchNav.position}/{branchNav.total}
          </span>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className={messageActionClassName}
            disabled={readOnly || running || branchBusy}
            aria-label={common("next")}
            onClick={() => void onSwitchBranch(branchNav.nextMessageId)}
          >
            <ChevronRight className="size-3.5" />
          </Button>
        </fieldset>
      ) : null;
    const modelPart = message.parts.find((part) => part.type === "data-model");
    const model = (
      modelPart && "data" in modelPart ? modelPart.data : undefined
    ) as { providerId?: string; model?: string } | undefined;
    const modelName = model?.model ?? (streaming ? liveModelName : undefined);
    const providerName = providers.find(
      (provider) => provider.id === model?.providerId,
    )?.name;
    const replyMetadata =
      assistant && modelName ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-[11px] font-normal text-muted-foreground/80">
          <span
            data-ui="assistant-reply-model"
            className="truncate"
            title={[providerName, modelName].filter(Boolean).join(" · ")}
          >
            {modelName}
          </span>
        </div>
      ) : null;
    const messageBody = assistant ? (
      <ConversationContentBlocks
        messageId={message.id}
        parts={message.parts}
        streaming={streaming}
        activeLabel={activeLabel}
        toolOverride={toolOverride}
        extraSteps={extraSteps}
      />
    ) : (
      <>
        {message.parts.map((part, index) =>
          part.type === "file" ? (
            <ConversationFilePreview
              // biome-ignore lint/suspicious/noArrayIndexKey: Attachment slots are append-only and may contain duplicate URLs.
              key={`${message.id}-${index}`}
              name={part.filename ?? composerT("attachment")}
              url={part.url}
              mimeType={part.mediaType}
              display="inline"
            />
          ) : null,
        )}
        {text ? (
          <p className="whitespace-pre-wrap text-sm leading-6">{text}</p>
        ) : null}
      </>
    );
    const branchAction = (
      <Button
        type="button"
        size="icon"
        variant="ghost"
        aria-label={t("newBranch")}
        title={t("newBranch")}
        className={messageActionClassName}
        disabled={readOnly || running}
        onClick={() => onStartBranch(message.id)}
      >
        <GitBranch className="size-3.5" />
      </Button>
    );
    return (
      <ConversationMessageShell
        id={`chat-message-${message.id}`}
        from={assistant ? "assistant" : "user"}
        name={assistantName}
        showIdentity={showIdentity}
        metadata={replyMetadata}
        className="group/message mx-auto w-full max-w-3xl scroll-mt-6 break-words"
        aria-label={assistant ? assistantName : t("branchUser")}
        aria-busy={streaming || undefined}
      >
        {showIdentity ? null : replyMetadata}
        {assistant ? (
          <>
            {messageBody}
            {outcome ? (
              <p className="flex items-start gap-1.5 text-xs leading-5 text-muted-foreground">
                <CircleAlert
                  aria-hidden="true"
                  className="mt-0.5 size-3.5 shrink-0"
                />
                {outcome}
              </p>
            ) : null}
            {!streaming ? (
              <MessageFooter className={cn("gap-0.5", actionVisibility)}>
                {text ? (
                  <CopyButton
                    text={text}
                    label={common("copy")}
                    iconOnly
                    className={messageActionClassName}
                  />
                ) : null}
                {canRegenerate ? (
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label={composerT("retryResponse")}
                    title={composerT("retryResponse")}
                    className={messageActionClassName}
                    onClick={() => void onRegenerate(message.id)}
                  >
                    <RotateCcw className="size-3.5" />
                  </Button>
                ) : null}
                {inlineBranchPager}
                {!observeOnly ? branchAction : null}
              </MessageFooter>
            ) : null}
          </>
        ) : editing ? (
          <div className="w-full max-w-[85%] self-end rounded-2xl border border-primary/40 bg-card p-3 shadow-xs sm:max-w-[78%]">
            {editing.files.length ? (
              <div className="mb-2 flex flex-wrap gap-2">
                {editing.files.map((item) => (
                  <ConversationFilePreview
                    key={item.key}
                    display="chip"
                    name={item.part.filename ?? item.part.mediaType}
                    url={item.part.url}
                    mimeType={item.part.mediaType}
                    removeLabel={composerT("removeAttachment", {
                      name: item.part.filename ?? item.part.mediaType,
                    })}
                    onRemove={() =>
                      onEditingChange((current) =>
                        current
                          ? {
                              ...current,
                              files: current.files.filter(
                                (candidate) => candidate.key !== item.key,
                              ),
                            }
                          : null,
                      )
                    }
                  />
                ))}
              </div>
            ) : null}
            <textarea
              ref={editTextareaRef}
              rows={3}
              aria-label={common("edit")}
              value={editing.text}
              onChange={(event) => {
                const nextValue = event.target.value;
                onEditingChange((current) =>
                  current ? { ...current, text: nextValue } : null,
                );
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  onEditingChange(null);
                  return;
                }
                if (
                  event.key === "Enter" &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing &&
                  event.keyCode !== 229
                ) {
                  event.preventDefault();
                  void onSubmitEdit?.();
                }
              }}
              className="block max-h-[30vh] w-full resize-none bg-transparent text-sm leading-6 text-foreground outline-none"
            />
            <div className="mt-2 flex items-center justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => onEditingChange(null)}
              >
                {common("cancel")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={
                  editBlocked || (!editing.text.trim() && !editing.files.length)
                }
                onClick={() => void onSubmitEdit?.()}
              >
                {t("saveAndSend")}
              </Button>
            </div>
          </div>
        ) : (
          <>
            <MessageBubble
              variant="soft"
              className={conversationUserBubbleClassName}
            >
              <MessageBubbleContent>{messageBody}</MessageBubbleContent>
            </MessageBubble>
            <MessageFooter className={cn("gap-0.5", actionVisibility)}>
              {inlineBranchPager}
              {text ? (
                <CopyButton
                  text={text}
                  label={common("copy")}
                  iconOnly
                  className={messageActionClassName}
                />
              ) : null}
              {!observeOnly ? branchAction : null}
              {!observeOnly ? (
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  aria-label={common("edit")}
                  title={common("edit")}
                  className={messageActionClassName}
                  disabled={readOnly || running}
                  onClick={() => {
                    onEditingChange({
                      id: message.id,
                      text,
                      files: message.parts
                        .filter((part) => part.type === "file")
                        .map((part) => ({
                          key: crypto.randomUUID(),
                          part,
                        })),
                    });
                  }}
                >
                  <Pencil className="size-3.5" />
                </Button>
              ) : null}
            </MessageFooter>
          </>
        )}
      </ConversationMessageShell>
    );
  },
);

/** An Assistant observes a server-owned Run; disconnecting never cancels it. */
export function AssistantConversation({
  threadId,
  revision,
  pinnedRevision,
  readOnly,
  observeOnly = false,
  initialMessages,
  draftText: text,
  onDraftTextChange: setText,
  onConversationChanged,
  onStartBranch,
  onThreadUpgraded,
  defaultReasoningEffort = null,
  defaultWebSearchEnabled = false,
  attachmentUploadUrl,
  assistantName,
  assistantDescription,
  contextWindow,
  contextWindowEstimated,
  mcpToolChanges,
  providers,
  defaultModelSelection,
  modelSelection,
  onModelChange,
  branchNavigation = [],
  branchBusy = false,
  onSwitchBranch,
  initialAutoSubmit = null,
  onAutoSubmitConsumed,
}: {
  threadId: string;
  revision: number;
  readOnly: boolean;
  observeOnly?: boolean;
  pinnedRevision?: number | null;
  initialMessages: AssistantUIMessage[];
  draftText: string;
  onDraftTextChange: Dispatch<SetStateAction<string>>;
  onConversationChanged: () => void;
  onStartBranch: (id: string) => void;
  onThreadUpgraded?: () => void;
  defaultReasoningEffort?: ReasoningLevel | null;
  defaultWebSearchEnabled?: boolean;
  attachmentUploadUrl?: string;
  assistantName: string;
  assistantDescription?: string | null;
  contextWindow?: number | null;
  contextWindowEstimated?: boolean;
  mcpToolChanges?: {
    added: RevisionMcpToolChange[];
    removed: RevisionMcpToolChange[];
  };
  providers: ModelProviderOption[];
  defaultModelSelection: ModelSelection | null;
  modelSelection: ModelSelection | null;
  onModelChange: (selection: ModelSelection | null) => void;
  branchNavigation?: ChatBranchNavigation[];
  branchBusy?: boolean;
  onSwitchBranch?: (messageId: string) => void | Promise<void>;
  initialAutoSubmit?: AssistantAutoSubmitPayload | null;
  onAutoSubmitConsumed?: (key: string) => void;
}) {
  const t = useTranslations("console.chatAssistants");
  const agentUi = useAgentUiLabels();
  const composerT = useTranslations("console.agents");
  const workT = useTranslations("console.work");
  const processFailedText = workT("processFailed");
  const [editingMessage, setEditingMessage] = useState<EditingMessage | null>(
    null,
  );
  const inlineEditTextareaRef = useRef<HTMLTextAreaElement>(null);
  const editingMessageId = editingMessage?.id;
  useEffect(() => {
    if (editingMessageId) inlineEditTextareaRef.current?.focus();
  }, [editingMessageId]);
  const [files, setFiles] = useState<FileUIPart[]>([]);
  const [uploading, setUploading] = useState(false);
  const [retryingSubmission, setRetryingSubmission] = useState(false);
  const retryingSubmissionRef = useRef(false);
  const [hasPendingSubmission, setHasPendingSubmission] = useState(false);
  const attachmentInput = useRef<HTMLInputElement>(null);
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(
    initialAutoSubmit?.threadId === threadId &&
      initialAutoSubmit.reasoningEffort
      ? initialAutoSubmit.reasoningEffort
      : "default",
  );
  const reasoningAvailable = selectionSupportsReasoning(
    providers,
    modelSelection ?? defaultModelSelection,
  );
  const [webSearchEnabled, setWebSearchEnabled] = useState(
    initialAutoSubmit?.threadId === threadId
      ? initialAutoSubmit.webSearchEnabled
      : defaultWebSearchEnabled,
  );
  const userToggledWebSearchRef = useRef(false);
  useEffect(() => {
    if (!userToggledWebSearchRef.current)
      setWebSearchEnabled(defaultWebSearchEnabled);
  }, [defaultWebSearchEnabled]);
  const [customizing, setCustomizing] = useState(false);
  const composerRef = useRef<HTMLDivElement>(null);
  const toolbarValue = useSyncExternalStore(
    subscribeToolbar,
    readToolbar,
    () => DEFAULT_TOOLBAR_VALUE,
  );
  const api = `/api/v1/chat/threads/${threadId}/turns`;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: text changes drive the textarea height.
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, window.innerHeight * 0.4)}px`;
  }, [text]);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [executionProgress, setExecutionProgress] =
    useState<ChatExecutionProgress | null>(null);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [followingOutput, setFollowingOutput] = useState(true);
  const [restored, setRestored] = useState(false);
  const pending = useRef<Submission | null>(null);
  const admittedBody = useRef<{
    key: string;
    body: Record<string, unknown>;
  } | null>(null);
  const cursor = useRef<{ runId: string; sequence: number } | null>(null);
  const turnIdentity = useRef<{
    runId: string;
    clientMessageId: string;
  } | null>(null);
  const order = useSnapshotOrder(threadId);
  const initialHead = initialMessages.at(-1)?.id ?? "";
  const historyHead = useRef(initialHead);
  const previousHead = useRef(initialHead);
  const liveStatus = useRef("ready");
  const subscription = useRef<AbortController | null>(null);
  const subscribedRunIdRef = useRef<string | null>(null);
  const lastObservedRunRef = useRef<{ runId: string; status: string } | null>(
    null,
  );
  const observationStoppedRef = useRef(false);
  const onConversationChangedRef = useRef(onConversationChanged);
  onConversationChangedRef.current = onConversationChanged;
  const restoreRef = useRef<((subscribe: boolean) => Promise<void>) | null>(
    null,
  );
  const [revoked, setRevoked] = useState(false);
  const transportController = useRef<AbortController | null>(null);
  const revoke = useCallback(() => {
    if (!order.active || observationStoppedRef.current) return;
    observationStoppedRef.current = true;
    order.invalidate();
    subscription.current?.abort();
    transportController.current?.abort();
    setSnapshot(null);
    setRevoked(true);
    onConversationChangedRef.current();
  }, [order]);
  const receiveExecutionProgress = useCallback((value: unknown) => {
    const progress = readChatExecutionProgress(value);
    if (!progress || progress.runId !== cursor.current?.runId) return;
    setExecutionProgress((previous) =>
      previous?.runId === progress.runId &&
      previous.sequence >= progress.sequence
        ? previous
        : progress,
    );
  }, []);
  const subscribeSavedProgress = useCallback(() => {
    if (!cursor.current || !order.active || observationStoppedRef.current)
      return;
    subscription.current?.abort();
    const controller = new AbortController();
    subscription.current = controller;
    const { runId, sequence } = cursor.current;
    subscribedRunIdRef.current = runId;
    void (async () => {
      const response = await fetch(
        `${api}/stream?runId=${encodeURIComponent(runId)}&afterSequence=${sequence}`,
        { signal: controller.signal, cache: "no-store" },
      );
      if (controller.signal.aborted) return;
      if (lostConversationAccess(response.status)) return revoke();
      if (!response.ok) throw new Error(response.statusText);
      if (!response.body) return;
      setConnected(true);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffered = "";
      try {
        while (!controller.signal.aborted) {
          const chunk = await reader.read();
          if (chunk.done || controller.signal.aborted) break;
          buffered += decoder.decode(chunk.value, { stream: true });
          const lines = buffered.split(/\r?\n/);
          buffered = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
            const event = JSON.parse(line.slice(6));
            if (event.type === "data-chat-execution")
              receiveExecutionProgress(event.data);
            if (
              event.type === "data-chat-cursor" &&
              event.data?.runId === runId &&
              Number.isSafeInteger(event.data.sequence) &&
              event.data.sequence > (cursor.current?.sequence ?? -1)
            )
              cursor.current = event.data;
          }
        }
      } finally {
        reader.releaseLock();
      }
      if (!controller.signal.aborted) await restoreRef.current?.(false);
    })()
      .catch((cause: Error) => {
        if (!controller.signal.aborted) {
          setConnected(false);
          setError(displayErrorText(cause, processFailedText));
        }
      })
      .finally(() => {
        if (subscription.current === controller)
          subscribedRunIdRef.current = null;
      });
  }, [api, order, receiveExecutionProgress, processFailedText, revoke]);
  const transport = useMemo(
    () =>
      new DefaultChatTransport<AssistantUIMessage>({
        api,
        fetch: async (input, init) => {
          const controller = new AbortController();
          transportController.current = controller;
          const response = await fetch(input, {
            ...init,
            signal: init?.signal
              ? AbortSignal.any([init.signal, controller.signal])
              : controller.signal,
          });
          controller.signal.throwIfAborted();
          if (lostConversationAccess(response.status)) revoke();
          if (response.status === 503) {
            const failure = await response
              .clone()
              .json()
              .catch(() => null);
            if (failure?.code === "runtime_not_ready")
              throw new DisplayError("runtime_not_ready");
          }
          if (!response.ok) {
            const failure = await response
              .clone()
              .json()
              .catch(() => null);
            if (
              typeof failure?.error === "string" &&
              [
                "CHAT_MODEL_PROVIDER_UNAVAILABLE",
                "CHAT_MODEL_NOT_AVAILABLE",
                "CHAT_MODEL_CAPABILITY_UNSUPPORTED",
              ].includes(failure.error)
            )
              throw new DisplayError(failure.error);
          }
          const runId = response.headers.get("X-Chat-Run-Id");
          if (runId) {
            order.invalidate();
            cursor.current = {
              runId,
              sequence: Number(response.headers.get("X-Chat-Cursor") ?? 0),
            };
          }
          if (runId && pending.current)
            turnIdentity.current = {
              runId,
              clientMessageId: pending.current.messageId,
            };
          return response;
        },
        prepareSendMessagesRequest: ({ messages, trigger }) => {
          const request = pending.current;
          if (!request)
            throw new Error("No intentional Assistant turn was submitted");
          if (admittedBody.current?.key !== request.key)
            admittedBody.current = {
              key: request.key,
              body: {
                ...(request.reasoningEffort !== undefined
                  ? { reasoningEffort: request.reasoningEffort }
                  : {}),
                webSearchEnabled: request.webSearchEnabled,
                modelOverride: request.modelOverride,
                messages: messages.slice(-1),
                trigger,
                messageId: request.editMessageId ?? request.regenerateId,
                idempotencyKey: request.key,
              },
            };
          return { body: admittedBody.current.body };
        },
      }),
    [api, order, revoke],
  );
  const chat = useChat<AssistantUIMessage>({
    throttle: 50,
    transport,
    messages: initialMessages,
    onData: (part) => {
      if (part.type === "data-chat-execution")
        receiveExecutionProgress(part.data);
      if (part.type === "data-chat-cursor") {
        const data = part.data as { runId: string; sequence: number };
        if (
          cursor.current?.runId === data.runId &&
          data.sequence > cursor.current.sequence
        )
          cursor.current = data;
      }
    },
    onFinish: ({ isError, isDisconnect }) => {
      if (!order.active || observationStoppedRef.current) return;
      order.invalidate();
      // A pending snapshot may contain only a prefix of the final SDK output.
      setSnapshot(null);
      if (!isError && !isDisconnect) {
        pending.current = null;
        setHasPendingSubmission(false);
      }
      onConversationChanged();
    },
    onError: (cause) => {
      // A failed Run streams its saved failure text; keep its fixed code so the
      // live card names the same reason the saved Run reports.
      setError(
        (cause instanceof Error &&
          CHAT_RUN_FAILURE_BY_TEXT.get(cause.message)) ||
          displayErrorText(cause, workT("processFailed")),
      );
      setConnected(false);
    },
  });
  liveStatus.current = chat.status;
  const {
    setMessages,
    regenerate: regenerateChat,
    sendMessage: sendChatMessage,
  } = chat;
  const restore = useCallback(
    async (subscribe: boolean) => {
      if (!order.active || observationStoppedRef.current) return;
      const request = order.begin();
      const head = historyHead.current;
      const response = await apiRequest<HistoryResponse>(
        `${api}/stream?state=1&head=${encodeURIComponent(head)}`,
        { cache: "no-store" },
      );
      if (lostConversationAccess(response.status)) return revoke();
      if (!order.accept(request)) return;
      if (!response.ok)
        throw new DisplayError(response.message ?? processFailedText);
      const data = response.status === 204 ? null : response.data;
      const state = data?.runId ? data : null;
      const streaming =
        liveStatus.current === "submitted" ||
        liveStatus.current === "streaming";
      // Polls can overlap admission and stream teardown. Neither another Run
      // nor a shorter cursor owns the SDK's current response.
      if (
        (pending.current &&
          !turnIdentity.current &&
          (streaming || !data?.history)) ||
        (streaming && state?.runId !== turnIdentity.current?.runId) ||
        (state &&
          cursor.current?.runId === state.runId &&
          state.cursor < cursor.current.sequence)
      )
        return;
      const previousObserved = lastObservedRunRef.current;
      if (
        state?.runId !== subscribedRunIdRef.current ||
        state?.status !== "pending"
      ) {
        subscription.current?.abort();
        subscribedRunIdRef.current = null;
      }
      if (!streaming && data?.history) {
        historyHead.current = data.history.at(-1)?.id ?? "";
        setEditingMessage(null);
        if (
          !turnIdentity.current ||
          state?.runId !== turnIdentity.current.runId
        ) {
          turnIdentity.current = null;
          pending.current = null;
          setHasPendingSubmission(false);
          onConversationChangedRef.current();
        }
      }
      setSnapshot(state);
      setConnected(true);
      if (state) {
        cursor.current = {
          runId: state.runId,
          sequence:
            cursor.current?.runId === state.runId
              ? Math.max(cursor.current.sequence, state.cursor)
              : state.cursor,
        };
        receiveExecutionProgress(state.execution);
        // Do not inject snapshots into the SDK's actively mutating stream array.
        // Rendering reconciles that stream with durable, turn-bound identities.
        if (!streaming)
          setMessages((messages) =>
            reconcileAssistantMessages(
              data?.history ?? messages,
              state.messages,
              turnIdentity.current?.runId === state.runId
                ? turnIdentity.current.clientMessageId
                : undefined,
            ),
          );
        // A mid-text cursor is not an AI SDK stream-start frame. Reconnect consumes
        // persisted cursor envelopes; snapshots remain the rendering authority.
        const shouldSubscribe =
          state.status === "pending" &&
          (subscribe ||
            (observeOnly && subscribedRunIdRef.current !== state.runId));
        if (shouldSubscribe) subscribeSavedProgress();
        if (observeOnly) {
          if (
            state.status !== "pending" &&
            previousObserved &&
            (previousObserved.runId !== state.runId ||
              previousObserved.status === "pending")
          ) {
            onConversationChangedRef.current();
          }
          lastObservedRunRef.current = {
            runId: state.runId,
            status: state.status,
          };
        }
      } else if (data?.history && !streaming) {
        cursor.current = null;
        setExecutionProgress(null);
        setMessages(data.history);
      }
      setRestored(true);
    },
    [
      api,
      observeOnly,
      order,
      revoke,
      subscribeSavedProgress,
      setMessages,
      receiveExecutionProgress,
      processFailedText,
    ],
  );
  restoreRef.current = restore;
  // Router refreshes can arrive out of order. A changed leaf is a reason to
  // revalidate, never a reason to remount over a locally streaming turn.
  useEffect(() => {
    if (initialHead === previousHead.current) return;
    previousHead.current = initialHead;
    if (initialHead === historyHead.current) return;
    order.invalidate();
    void restore(false).catch((cause: Error) => {
      if (order.active) setError(displayErrorText(cause, processFailedText));
    });
  }, [initialHead, order, restore, processFailedText]);
  useEffect(() => {
    let active = true;
    const refresh = async () => {
      try {
        if (active) await restore(false);
      } catch (cause) {
        if (active) {
          setConnected(false);
          setError(displayErrorText(cause, processFailedText));
        }
      }
    };
    void restore(true).catch((cause: Error) => {
      if (active) {
        setError(displayErrorText(cause, processFailedText));
        setRestored(true);
      }
    });
    const onVisible = () => {
      if (!document.hidden) void refresh();
    };
    const timer = setInterval(onVisible, 2000);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      active = false;
      subscription.current?.abort();
      transportController.current?.abort();
      document.removeEventListener("visibilitychange", onVisible);
      clearInterval(timer);
    };
  }, [restore, processFailedText]);
  const running =
    snapshot?.status === "pending" ||
    chat.status === "submitted" ||
    chat.status === "streaming";
  const localRunIsActive =
    pending.current &&
    turnIdentity.current?.clientMessageId === pending.current.messageId &&
    (chat.status === "submitted" ||
      chat.status === "streaming" ||
      !snapshot ||
      (snapshot.runId === turnIdentity.current.runId &&
        snapshot.status === "pending"));
  const activeRunId =
    (localRunIsActive ? turnIdentity.current?.runId : undefined) ??
    (snapshot?.status === "pending" ? snapshot.runId : undefined) ??
    cursor.current?.runId;
  const hasContinuingRun =
    snapshot?.status === "pending" ||
    Boolean(
      pending.current &&
        cursor.current &&
        cursor.current.runId !== snapshot?.runId,
    );
  const currentExecution =
    executionProgress?.runId === activeRunId
      ? executionProgress
      : snapshot?.runId === activeRunId
        ? snapshot?.execution
        : null;
  const executionStage =
    currentExecution?.stage ??
    (chat.status === "submitted" ? "queued" : "preparing");
  const executionLabel = workT(CHAT_EXECUTION_LABELS[executionStage]);
  const messagesBeforeSubmit = useRef(chat.messages);
  messagesBeforeSubmit.current = chat.messages;
  const executePendingTurn = useCallback(
    async (retry: boolean) => {
      const request = pending.current;
      if (!request) return;
      const before = messagesBeforeSubmit.current;
      order.invalidate();
      // Opening a disclosure pauses following; a new turn returns to the live edge.
      setFollowingOutput(true);
      try {
        // A transport retry reuses the exact user message ID and idempotency key.
        if (request.regenerateId) {
          await regenerateChat({ messageId: request.regenerateId });
        } else {
          if (retry && !request.editMessageId) {
            setMessages((messages) =>
              messages.filter((message) => message.id !== request.messageId),
            );
          }
          await sendChatMessage({
            id: request.messageId,
            messageId: request.editMessageId,
            role: "user",
            parts: [{ type: "text", text: request.text }, ...request.files],
          });
        }
        // The SDK truncates on edit/regeneration before admission. A refused
        // request must leave the original branch available for another attempt.
        if (
          (request.editMessageId || request.regenerateId) &&
          !turnIdentity.current
        )
          setMessages(before);
        await restore(false);
      } catch (cause) {
        setError(displayErrorText(cause, workT("processFailed")));
      }
    },
    [order, regenerateChat, restore, sendChatMessage, setMessages, workT],
  );
  const startNewTurn = useCallback(
    async ({
      key,
      text: turnText,
      files: turnFiles,
      editMessageId,
      modelOverride,
      reasoningEffort: turnReasoning,
      webSearchEnabled: turnWebSearch,
    }: {
      key?: string;
      text: string;
      files: FileUIPart[];
      editMessageId?: string;
      modelOverride?: ModelSelection;
      reasoningEffort?: ReasoningEffort;
      webSearchEnabled: boolean;
    }) => {
      if (!turnText.trim() && !turnFiles.length) return;
      subscription.current?.abort();
      cursor.current = null;
      turnIdentity.current = null;
      setSnapshot(null);
      setExecutionProgress(null);
      pending.current = {
        key: key ?? crypto.randomUUID(),
        messageId: crypto.randomUUID(),
        editMessageId,
        text: turnText,
        files: turnFiles,
        ...(turnReasoning ? { reasoningEffort: turnReasoning } : {}),
        webSearchEnabled: turnWebSearch,
        modelOverride,
      };
      setHasPendingSubmission(true);
      await executePendingTurn(false);
    },
    [executePendingTurn],
  );
  const submit = async (retry: boolean) => {
    if (
      readOnly ||
      observeOnly ||
      running ||
      uploading ||
      !restored ||
      retryingSubmission ||
      retryingSubmissionRef.current
    )
      return;
    setError(null);
    if (retry) {
      const request = pending.current;
      if (!request) return;
      retryingSubmissionRef.current = true;
      setRetryingSubmission(true);
      try {
        const identity = turnIdentity.current;
        if (identity?.clientMessageId === request.messageId) {
          // The server binds an admitted request's idempotency key to its exact
          // body, so resending it can only reattach to that Run. Once the Run has
          // ended, answer the same saved user message again with the composer's
          // current selection instead of replaying the failure.
          if (
            snapshot?.runId === identity.runId &&
            snapshot.status !== "pending" &&
            snapshot.phase !== "execution_unknown" &&
            lastReceiptMessageId
          ) {
            await regenerate(lastReceiptMessageId);
            return;
          }
        } else {
          // Never admitted (for example, rejected for model capability): resend
          // the same user message and idempotency key with the current selection.
          pending.current = {
            ...request,
            reasoningEffort: reasoningAvailable ? reasoningEffort : undefined,
            webSearchEnabled,
            modelOverride: modelSelection ?? undefined,
          };
          admittedBody.current = null;
        }
        await executePendingTurn(true);
      } finally {
        retryingSubmissionRef.current = false;
        setRetryingSubmission(false);
      }
      return;
    }
    if (!text.trim() && !files.length) return;
    const turnText = text;
    const turnFiles = files;
    setText("");
    setFiles([]);
    await startNewTurn({
      text: turnText,
      files: turnFiles,
      modelOverride: modelSelection ?? undefined,
      reasoningEffort: reasoningAvailable ? reasoningEffort : undefined,
      webSearchEnabled,
    });
  };
  const submitInlineEdit = async () => {
    if (
      !editingMessage ||
      readOnly ||
      observeOnly ||
      running ||
      uploading ||
      !restored
    )
      return;
    if (!editingMessage.text.trim() && !editingMessage.files.length) return;
    setError(null);
    const target = editingMessage;
    setEditingMessage(null);
    await startNewTurn({
      text: target.text,
      files: target.files.map((item) => item.part),
      editMessageId: target.id,
      modelOverride: modelSelection ?? undefined,
      reasoningEffort: reasoningAvailable ? reasoningEffort : undefined,
      webSearchEnabled,
    });
  };
  const autoSubmittedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      !restored ||
      readOnly ||
      running ||
      !initialAutoSubmit ||
      initialAutoSubmit.threadId !== threadId ||
      autoSubmittedKeyRef.current === initialAutoSubmit.key
    ) {
      return;
    }
    autoSubmittedKeyRef.current = initialAutoSubmit.key;
    onAutoSubmitConsumed?.(initialAutoSubmit.key);
    void startNewTurn({
      key: initialAutoSubmit.key,
      text: initialAutoSubmit.text,
      files: initialAutoSubmit.files,
      modelOverride: initialAutoSubmit.modelOverride,
      reasoningEffort: initialAutoSubmit.reasoningEffort,
      webSearchEnabled: initialAutoSubmit.webSearchEnabled,
    });
  }, [
    initialAutoSubmit,
    onAutoSubmitConsumed,
    readOnly,
    restored,
    running,
    startNewTurn,
    threadId,
  ]);
  const snapshotPhase = snapshot?.phase;
  const regenerate = useCallback(
    async (messageId: string) => {
      if (
        readOnly ||
        observeOnly ||
        running ||
        snapshotPhase === "execution_unknown"
      )
        return;
      subscription.current?.abort();
      cursor.current = null;
      turnIdentity.current = null;
      setSnapshot(null);
      setExecutionProgress(null);
      pending.current = {
        key: crypto.randomUUID(),
        messageId: crypto.randomUUID(),
        regenerateId: messageId,
        text: "",
        files: [],
        ...(reasoningAvailable ? { reasoningEffort } : {}),
        webSearchEnabled,
        modelOverride: modelSelection ?? undefined,
      };
      setHasPendingSubmission(true);
      // The retry path of `submit`, which never reads the composer draft.
      if (uploading || !restored) return;
      setError(null);
      await executePendingTurn(true);
    },
    [
      executePendingTurn,
      modelSelection,
      observeOnly,
      readOnly,
      reasoningAvailable,
      reasoningEffort,
      restored,
      running,
      snapshotPhase,
      uploading,
      webSearchEnabled,
    ],
  );
  const upload = async (selected: FileList | File[] | null) => {
    if (!selected || !attachmentUploadUrl) return;
    const list = Array.from(selected);
    if (!list.length) return;
    setUploading(true);
    setError(null);
    try {
      const result = await uploadWorkspaceAttachments({
        attachmentUploadUrl,
        selected: list,
        existingCount: files.length,
        limitReachedMessage: composerT("attachmentLimitReached", { count: 5 }),
        t: composerT,
      });
      setFiles((previous) => [...previous, ...result.uploaded]);
      if (result.error) setError(result.error.message);
    } catch (cause) {
      setError(displayErrorText(cause, composerT("attachmentUploadFailed")));
    } finally {
      setUploading(false);
    }
  };
  const { dragging, dropProps, handlePaste } = useComposerFileDrop({
    enabled: Boolean(
      attachmentUploadUrl && !readOnly && !running && !uploading,
    ),
    onFiles: (selected) => void upload(selected),
  });
  const stop = async () => {
    if (readOnly || observeOnly) return;
    try {
      const turnId = activeRunId;
      if (!turnId) return;
      const response = await apiRequest<{
        stopRequested: boolean;
        turnId: string;
      }>(api, {
        method: "DELETE",
        json: { turnId },
      });
      if (lostConversationAccess(response.status)) return revoke();
      if (!response.ok)
        throw new DisplayError(response.message ?? t("stopNotAccepted"));
      const result = response.data;
      if (!result.stopRequested) setError(t("stopNotAccepted"));
      await restore(false);
    } catch (cause) {
      setError(displayErrorText(cause, workT("processFailed")));
    }
  };
  const messages = reconcileAssistantMessages(
    chat.messages,
    snapshot?.messages ?? [],
    turnIdentity.current?.runId === snapshot?.runId
      ? turnIdentity.current?.clientMessageId
      : undefined,
    chat.status === "submitted" || chat.status === "streaming",
  );
  const displayMessages: AssistantUIMessage[] =
    running && messages.at(-1)?.role !== "assistant"
      ? [
          ...messages,
          {
            id: `${threadId}-pending-response`,
            role: "assistant",
            parts: [],
          },
        ]
      : messages;
  const activeModelSelection = modelSelection ?? defaultModelSelection;
  const contextUsage = useMemo(
    () =>
      resolveContextUsage(displayMessages, {
        maxTokens: contextWindow ?? undefined,
        modelName: activeModelSelection?.model,
        estimated: contextWindowEstimated,
      }),
    [
      activeModelSelection?.model,
      contextWindow,
      contextWindowEstimated,
      displayMessages,
    ],
  );
  const unknownOutcomeText = t("unknownOutcome");
  const confirmations = snapshot?.confirmations;
  const { confirmationOverrides, receiptSteps } = useMemo(() => {
    const overrides = new Map<string, ContentToolOverride>();
    const steps: ContentStep[] = [];
    for (const receipt of confirmations ?? []) {
      const status: ToolBlockStatus =
        receipt.status === "succeeded"
          ? "succeeded"
          : receipt.status === "executing"
            ? running
              ? "running"
              : "cancelled"
            : receipt.status === "awaiting_user"
              ? "awaiting"
              : receipt.status === "cancelled"
                ? "cancelled"
                : "failed";
      const toolCallId = receipt.toolCallId ?? receipt.id;
      const errorText =
        receipt.status === "execution_unknown"
          ? [receipt.error, unknownOutcomeText].filter(Boolean).join("\n")
          : receipt.error;
      const override = {
        status,
        input: receipt.input,
        ...(receipt.result != null ? { output: receipt.result } : {}),
        ...(errorText ? { errorText } : {}),
        // A returned MCP error is available to the model for correction.
        ...(status === "failed" && receipt.result == null
          ? { platformFailure: true }
          : {}),
      };
      overrides.set(toolCallId, override);
      steps.push({
        kind: "tool",
        id: `confirmation:${receipt.id}`,
        toolCallId,
        toolName: receipt.toolName,
        ...override,
      });
    }
    return { confirmationOverrides: overrides, receiptSteps: steps };
  }, [confirmations, running, unknownOutcomeText]);
  const toolOverride = useCallback(
    (toolCallId: string) => confirmationOverrides.get(toolCallId),
    [confirmationOverrides],
  );
  let orphanReceiptIds = "";
  if (receiptSteps.length) {
    const knownToolCallIds = new Set(
      messages.flatMap((message) =>
        message.parts.flatMap((part) =>
          "toolCallId" in part && typeof part.toolCallId === "string"
            ? [part.toolCallId]
            : [],
        ),
      ),
    );
    orphanReceiptIds = receiptSteps
      .filter(
        (step) =>
          step.kind === "tool" && !knownToolCallIds.has(step.toolCallId),
      )
      .map((step) => step.id)
      .join("\n");
  }
  // Keyed by the orphaned IDs, so streamed increments keep the same list.
  const orphanReceiptSteps = useMemo(() => {
    const orphaned = new Set(orphanReceiptIds.split("\n"));
    return receiptSteps.filter((step) => orphaned.has(step.id));
  }, [receiptSteps, orphanReceiptIds]);
  const lastReceiptMessageId =
    snapshot?.messages.findLast((message) => message.role === "assistant")
      ?.id ??
    displayMessages.findLast((message) => message.role === "assistant")?.id;
  const savedFailureCode = snapshot?.error
    ? (CHAT_RUN_FAILURE_BY_TEXT.get(snapshot.error) ?? snapshot.error)
    : null;
  // Once the saved Run reports the streamed failure, its card (with its own
  // retry) replaces the live one.
  const liveError = error === savedFailureCode ? null : error;
  const empty = displayMessages.length === 0;
  const canRegenerate =
    !readOnly &&
    !observeOnly &&
    !running &&
    snapshotPhase !== "execution_unknown";

  const toolbarOptions: ToolbarOption[] = [
    { id: "mcp-prompts", label: composerT("mcpPrompts"), icon: ScrollText },
    { id: "resources", label: composerT("mcpResources"), icon: Database },
    { id: "web-search", label: composerT("enableWebSearch"), icon: Globe },
    ...(attachmentUploadUrl
      ? [
          {
            id: "attachments",
            label: composerT("addAttachment"),
            icon: Paperclip,
          },
        ]
      : []),
  ];
  const mcpMenu = useMcpComposerMenu({
    composerPath: `/api/v1/chat/threads/${threadId}/composer`,
    promptsPath: `/api/v1/chat/threads/${threadId}/prompts`,
  });
  const menuItems: ComposerMenuItem[] = [
    ...(attachmentUploadUrl
      ? [
          {
            id: "attachments",
            label: uploading
              ? composerT("uploadingAttachments")
              : composerT("addAttachment"),
            icon: Paperclip,
            disabled: uploading,
          },
        ]
      : []),
    {
      id: "web-search",
      label: webSearchEnabled
        ? composerT("disableWebSearch")
        : composerT("enableWebSearch"),
      icon: Globe,
      pressed: webSearchEnabled,
    },
    ...mcpMenu.rootItems,
  ];
  const menu = useComposerMenu({
    text,
    setText,
    textareaRef,
    containerRef: composerRef,
    disabled: readOnly || running,
    rootItems: menuItems,
    views: mcpMenu.views,
    onActivate: async (item, view, insertText) => {
      const handled = await mcpMenu.activate(item, view, (value) =>
        insertText(value),
      );
      if (handled !== null) return handled;
      if (item.id === "attachments") attachmentInput.current?.click();
      if (item.id === "web-search") {
        userToggledWebSearchRef.current = true;
        setWebSearchEnabled((value) => !value);
      }
      return undefined;
    },
    onError: setError,
  });
  let pinnedIds = DEFAULT_TOOLBAR_IDS;
  try {
    const parsed: unknown = JSON.parse(toolbarValue);
    if (Array.isArray(parsed))
      pinnedIds = [...new Set(parsed)].filter(
        (id): id is string =>
          typeof id === "string" && DEFAULT_TOOLBAR_IDS.includes(id),
      );
  } catch {
    /* Ignore obsolete or invalid browser preferences. */
  }
  const pinnedOptions = pinnedIds.flatMap(
    (id) => toolbarOptions.find((option) => option.id === id) ?? [],
  );

  function saveToolbar(ids: string[]) {
    try {
      localStorage.setItem(TOOLBAR_KEY, JSON.stringify(ids));
      window.dispatchEvent(new Event(TOOLBAR_EVENT));
    } catch {
      setError(composerT("toolbarSaveFailed"));
    }
  }

  function activateToolbarAction(id: string) {
    if (id === "mcp-prompts") menu.openView("mcp-prompts");
    if (id === "resources") menu.openView("mcp-resources");
    if (id === "attachments") attachmentInput.current?.click();
  }

  function renderToolbarAction(option: ToolbarOption) {
    if (option.id === "web-search")
      return (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn(
            "size-8 rounded-full",
            webSearchEnabled &&
              "bg-primary/10 text-primary hover:bg-primary/15",
          )}
          aria-label={option.label}
          aria-pressed={webSearchEnabled}
          title={option.label}
          disabled={readOnly || running}
          onClick={() => {
            userToggledWebSearchRef.current = true;
            setWebSearchEnabled((value) => !value);
          }}
        >
          <option.icon className="size-4 shrink-0" />
        </Button>
      );
    const Icon =
      option.id === "attachments" && uploading ? Loader2 : option.icon;
    const label =
      option.id === "attachments" && uploading
        ? composerT("uploadingAttachments")
        : option.label;
    return (
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-8 rounded-full"
        aria-label={label}
        title={option.label}
        disabled={
          readOnly || running || (option.id === "attachments" && uploading)
        }
        onClick={() => activateToolbarAction(option.id)}
      >
        <Icon
          className={cn(
            "size-4 shrink-0",
            option.id === "attachments" && uploading && "animate-spin",
          )}
        />
      </Button>
    );
  }
  const branchByMessageId = useMemo(
    () => new Map(branchNavigation.map((item) => [item.messageId, item])),
    [branchNavigation],
  );
  if (revoked) return null;
  return (
    <div
      {...(observeOnly ? {} : dropProps)}
      className={cn(
        "relative flex min-h-0 min-w-0 flex-1 flex-col",
        empty && "overflow-y-auto",
      )}
    >
      {!observeOnly ? (
        <ComposerDropOverlay
          dragging={dragging}
          label={t("dropFilesToAttach")}
        />
      ) : null}
      {/* Only states the reader can act on or is waiting for; routine run/revision metadata stays hidden. */}
      {((hasContinuingRun && !connected) ||
        (snapshot?.status === "pending" && snapshot.stopRequested)) && (
        <div
          className="mx-auto flex w-full max-w-3xl items-center gap-3 px-4 py-2 text-xs text-muted-foreground sm:px-6"
          aria-live="polite"
        >
          {snapshot?.status === "pending" && snapshot.stopRequested ? (
            <span>{t("stopRequested")}</span>
          ) : null}
          {hasContinuingRun && !connected ? (
            <>
              <span>{t("connectionOffline")}</span>
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  void restore(true).catch((cause: Error) =>
                    setError(displayErrorText(cause, workT("processFailed"))),
                  )
                }
              >
                {t("reconnect")}
              </Button>
            </>
          ) : null}
        </div>
      )}
      {!readOnly &&
        onThreadUpgraded &&
        pinnedRevision != null &&
        pinnedRevision < revision && (
          <RevisionUpgradeNotice
            url={`/api/v1/chat/threads/${threadId}/revision`}
            fromVersion={pinnedRevision}
            targetVersion={revision}
            disabled={hasContinuingRun}
            onUpgraded={onThreadUpgraded}
          />
        )}
      <MessageScroller
        className="min-h-0 flex-1"
        label={assistantName}
        busy={running}
        navigation="rail"
        labels={agentUi.scroller}
        followOutput={followingOutput}
        onFollowChange={setFollowingOutput}
        contentClassName={cn(
          "px-4 sm:px-6",
          empty
            ? "flex min-h-full flex-col justify-end pb-6 pt-8"
            : "space-y-6 pb-8 pt-6",
        )}
      >
        {empty ? (
          <div className="mx-auto w-full max-w-3xl text-center">
            <div className="mx-auto mb-5 grid size-14 place-items-center rounded-2xl bg-muted">
              <Bot className="size-7" strokeWidth={1.5} />
            </div>
            <h2 className="text-2xl font-medium tracking-tight sm:text-3xl">
              {assistantName}
            </h2>
            {assistantDescription ? (
              <p className="mx-auto mt-3 max-w-md text-sm leading-6 text-muted-foreground">
                {assistantDescription}
              </p>
            ) : null}
            {mcpToolChanges ? (
              <McpToolsUpdatedNote {...mcpToolChanges} />
            ) : null}
          </div>
        ) : null}
        {displayMessages.map((message, messageIndex) => {
          const last = messageIndex === displayMessages.length - 1;
          const streaming = message.role === "assistant" && running && last;
          const editing =
            editingMessage?.id === message.id ? editingMessage : null;
          return (
            <AssistantConversationMessage
              key={message.id}
              message={message}
              assistantName={assistantName}
              showIdentity={
                messageIndex === 0 ||
                displayMessages[messageIndex - 1]?.role !== "assistant"
              }
              last={last}
              streaming={streaming}
              failureShown={last && Boolean(snapshot?.error || error)}
              activeLabel={streaming ? executionLabel : undefined}
              liveModelName={
                streaming
                  ? (
                      pending.current?.modelOverride ??
                      modelSelection ??
                      defaultModelSelection
                    )?.model
                  : undefined
              }
              providers={providers}
              branchNav={branchByMessageId.get(message.id)}
              onSwitchBranch={onSwitchBranch}
              onStartBranch={onStartBranch}
              readOnly={readOnly}
              observeOnly={observeOnly}
              running={running}
              branchBusy={branchBusy}
              canRegenerate={canRegenerate}
              onRegenerate={regenerate}
              toolOverride={
                confirmationOverrides.size &&
                message.parts.some(
                  (part) =>
                    "toolCallId" in part &&
                    typeof part.toolCallId === "string" &&
                    confirmationOverrides.has(part.toolCallId),
                )
                  ? toolOverride
                  : undefined
              }
              extraSteps={
                message.id === lastReceiptMessageId && orphanReceiptSteps.length
                  ? orphanReceiptSteps
                  : undefined
              }
              editing={editing}
              editBlocked={readOnly || running || uploading || !restored}
              onEditingChange={setEditingMessage}
              onSubmitEdit={editing ? submitInlineEdit : undefined}
              editTextareaRef={inlineEditTextareaRef}
            />
          );
        })}
      </MessageScroller>
      {liveError && (
        <ConversationErrorCard
          className="mx-auto my-2 w-[calc(100%-2rem)] max-w-3xl"
          actions={
            liveError === STORAGE_QUOTA_EXCEEDED ? (
              <ManageFilesButton />
            ) : !readOnly && !running && hasPendingSubmission ? (
              <button
                type="button"
                disabled={retryingSubmission || uploading || !restored}
                className={conversationErrorActionClassName}
                onClick={() => void submit(true)}
              >
                <RotateCcw aria-hidden="true" className="size-3.5" />
                <span>{t("retrySubmission")}</span>
              </button>
            ) : undefined
          }
        >
          {liveError === "runtime_not_ready"
            ? t("runtimeNotReady")
            : liveError === STORAGE_QUOTA_EXCEEDED
              ? composerT("attachmentStorageQuotaExceeded")
              : t.has(`modelErrors.${liveError}`)
                ? t(`modelErrors.${liveError}`)
                : t.has(`runFailures.${liveError}`)
                  ? t(`runFailures.${liveError}`)
                  : liveError}
        </ConversationErrorCard>
      )}
      {snapshot?.error && (
        <ConversationErrorCard
          className="mx-auto my-2 w-[calc(100%-2rem)] max-w-3xl"
          actions={
            !readOnly &&
            !running &&
            snapshot.phase !== "execution_unknown" &&
            lastReceiptMessageId ? (
              <button
                type="button"
                className={conversationErrorActionClassName}
                onClick={() => void regenerate(lastReceiptMessageId)}
              >
                <RotateCcw aria-hidden="true" className="size-3.5" />
                <span>{composerT("retryResponse")}</span>
              </button>
            ) : undefined
          }
        >
          {savedFailureCode && t.has(`runFailures.${savedFailureCode}`)
            ? t(`runFailures.${savedFailureCode}`)
            : snapshot.error}
        </ConversationErrorCard>
      )}
      {snapshot?.phase === "execution_unknown" &&
        !snapshot.confirmations.some(
          (item) => item.status === "execution_unknown",
        ) && (
          <ConversationErrorCard className="mx-auto my-2 w-[calc(100%-2rem)] max-w-3xl">
            {t("unknownOutcome")}
          </ConversationErrorCard>
        )}
      {observeOnly ? (
        !followingOutput && displayMessages.length > 0 ? (
          <div className={conversationComposerDockClassName}>
            <ScrollToBottomButton
              visible
              onClick={() => setFollowingOutput(true)}
              label={t("scrollToBottom")}
            />
          </div>
        ) : null
      ) : (
        <>
          <div
            ref={composerRef}
            data-ui="chat.composer"
            className={cn(
              conversationComposerDockClassName,
              empty && "mb-[min(20dvh,10rem)] before:hidden",
            )}
          >
            <ScrollToBottomButton
              visible={!followingOutput && displayMessages.length > 0}
              onClick={() => setFollowingOutput(true)}
              label={t("scrollToBottom")}
            />
            <ComposerMenu
              menu={menu}
              className="left-3 sm:left-4"
              footer={{
                label: composerT("customizeToolbar"),
                icon: SlidersHorizontal,
                onSelect: () => setCustomizing(true),
              }}
            />
            <div
              className={cn(
                "grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto]",
                conversationComposerSurfaceClassName,
              )}
            >
              <div className="order-3 flex min-w-0 items-center gap-1 overflow-x-auto scrollbar-hide px-2.5 pb-1 pt-1 text-muted-foreground sm:col-start-1 sm:pb-2.5">
                <ComposerToolsButton
                  open={menu.open}
                  disabled={readOnly || running}
                  aria-label={composerT("openComposerTools")}
                  title={composerT("openComposerTools")}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={menu.openFromButton}
                />
                {pinnedOptions.map((option) => (
                  <span
                    key={option.id}
                    data-composer-shortcut={option.id}
                    className="inline-flex shrink-0"
                  >
                    {renderToolbarAction(option)}
                  </span>
                ))}
                <ComposerModelSelect
                  providers={providers}
                  defaultSelection={defaultModelSelection}
                  value={modelSelection}
                  onChange={onModelChange}
                  reasoning={{
                    value: reasoningEffort,
                    inherited: defaultReasoningEffort,
                    disabled: readOnly || running,
                    onChange: setReasoningEffort,
                  }}
                />
              </div>
              {files.length > 0 ? (
                <div className="order-1 col-span-full mx-4 mt-3 flex flex-wrap items-center gap-2">
                  {files.map((file) => (
                    <ConversationFilePreview
                      key={file.url}
                      display="chip"
                      name={file.filename ?? file.mediaType}
                      url={file.url}
                      mimeType={file.mediaType}
                      removeLabel={composerT("removeAttachment", {
                        name: file.filename ?? file.mediaType,
                      })}
                      onRemove={() =>
                        setFiles((previous) =>
                          previous.filter((item) => item.url !== file.url),
                        )
                      }
                    />
                  ))}
                </div>
              ) : null}
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void submit(false);
                }}
                className="contents"
              >
                <textarea
                  ref={textareaRef}
                  aria-label={t("sendMessage")}
                  value={text}
                  placeholder={t("sendMessage")}
                  onPaste={handlePaste}
                  onChange={(event) => {
                    setText(event.target.value);
                    menu.sync(
                      event.target.value,
                      event.target.selectionStart,
                      event.target.selectionEnd,
                    );
                  }}
                  onSelect={(event) =>
                    menu.sync(
                      event.currentTarget.value,
                      event.currentTarget.selectionStart,
                      event.currentTarget.selectionEnd,
                    )
                  }
                  {...menu.comboboxProps}
                  disabled={readOnly}
                  rows={1}
                  onKeyDown={(event) => {
                    if (menu.onKeyDown(event)) return;
                    if (
                      event.key === "Enter" &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing &&
                      event.keyCode !== 229
                    ) {
                      event.preventDefault();
                      event.currentTarget.form?.requestSubmit();
                    }
                  }}
                  className="scrollbar-hide order-2 col-span-full block max-h-[40vh] min-h-12 w-full resize-none overflow-y-auto bg-transparent px-4 pb-2 pt-3.5 text-[15px] leading-6 text-foreground outline-none placeholder:text-muted-foreground/55 disabled:opacity-60"
                />
                <div className="order-4 flex min-h-9 flex-wrap items-center justify-end gap-1 self-end px-2.5 pb-2.5 pt-1 sm:order-3 sm:col-start-2 sm:pl-1">
                  <ConversationContextUsage
                    busy={running}
                    usage={contextUsage}
                  />
                  {!running && (
                    <Button
                      type="submit"
                      size="icon"
                      className="size-9 rounded-full"
                      aria-label={t("sendMessage")}
                      title={t("sendMessage")}
                      disabled={
                        readOnly ||
                        running ||
                        uploading ||
                        !restored ||
                        (!text.trim() && !files.length)
                      }
                    >
                      <ArrowUp className="size-4" aria-hidden="true" />
                    </Button>
                  )}
                  {!readOnly && running && (
                    <Button
                      type="button"
                      variant="primary"
                      size="icon"
                      className="size-9 rounded-full"
                      aria-label={t("stopRun")}
                      title={t("stopRun")}
                      disabled={
                        !activeRunId ||
                        (snapshot?.runId === activeRunId &&
                          snapshot.stopRequested)
                      }
                      onClick={() => void stop()}
                    >
                      <Square
                        className="size-3 fill-current"
                        aria-hidden="true"
                      />
                    </Button>
                  )}
                </div>
              </form>
            </div>
          </div>
          {attachmentUploadUrl ? (
            <input
              ref={attachmentInput}
              type="file"
              multiple
              aria-label={composerT("addAttachment")}
              aria-hidden="true"
              tabIndex={-1}
              disabled={readOnly || running || uploading}
              onChange={(event) => {
                void upload(event.target.files);
                event.target.value = "";
              }}
              className="hidden"
            />
          ) : null}
          <ComposerToolbarCustomizer
            open={customizing}
            onOpenChange={(open) => {
              setCustomizing(open);
              if (!open) textareaRef.current?.focus();
            }}
            title={composerT("customizeToolbar")}
            resetLabel={composerT("resetToolbar")}
            options={toolbarOptions}
            pinnedIds={pinnedOptions.map((option) => option.id)}
            defaultPinnedIds={toolbarOptions.map((option) => option.id)}
            onChange={saveToolbar}
          />
        </>
      )}
    </div>
  );
}
