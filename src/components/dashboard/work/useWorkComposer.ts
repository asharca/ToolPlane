"use client";

import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type FormEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { notify } from "@/components/dashboard/Toaster";
import type {
  ModelProviderOption,
  ModelSelection,
} from "@/components/dashboard/ComposerModelSelect";
import type { QueueMode } from "@/components/dashboard/AgentMessageQueue";
import {
  DisplayError,
  displayErrorText,
} from "@/components/dashboard/display-error";
import { uploadAttachment } from "@/components/dashboard/attachment-upload";
import {
  selectionSupportsReasoning,
  type ReasoningEffort,
} from "@/lib/agents/constants";
import { conversationTitleFromParts } from "@/lib/agents/conversation-title";
import {
  parseRuntimeCommand,
  type RuntimeCommand,
} from "@/lib/agents/runtime-commands";
import { isExecutableAgentRuntimeKind } from "@/lib/agents/runtime-kind";
import { apiRequest } from "@/lib/client/api";
import type { ComposerReference } from "@/lib/work/composer-types";
import {
  workHref,
  type ConversationDetail,
  type WorkAgent,
  type WorkItem,
  type WorkMessage,
  type WorkPart,
  type WorkTreeAction,
} from "./work-types";

export type PendingWorkTurn = {
  scope: string;
  userMessage: WorkMessage;
  startedAt: number;
};

/** Below the server's draft reuse window: renewing returns the same draft while it is still claimable. */
const PREWARM_RENEW_MS = 5 * 60_000;

function mergeRestoredDraft(current: string, restored: string): string {
  if (!restored) return current;
  if (!current) return restored;
  if (current === restored || current.startsWith(`${restored}\n`))
    return current;
  return `${restored}\n${current}`;
}

function buildOptimisticUserMessage(
  id: string,
  text: string,
  files: readonly File[],
  refs: readonly ComposerReference[],
): WorkMessage {
  const parts: WorkPart[] = [];
  if (text.trim()) {
    parts.push({ type: "text", text });
  } else if (refs.length) {
    parts.push({
      type: "text",
      text: refs.map((ref) => `@${ref.label}`).join(" "),
    });
  }
  for (const file of files) {
    parts.push({
      type: "file",
      filename: file.name,
      mediaType: file.type || "application/octet-stream",
    });
  }
  return { id, role: "user", parts };
}

/**
 * The Work composer's draft and its actions: create a Work session, send a
 * follow-up or runtime command, queue a message while running, and rewrite the
 * conversation tree. Model and thinking choices are keyed by
 * `conversationScope` (Agent and session only): the sandbox identity arrives
 * after creation and must not move the user's choice (TP-L055).
 */
export function useWorkComposer({
  slug,
  workspaceId,
  providers,
  agent,
  agentId,
  controlAgent,
  activeSandboxId,
  workingDirectory,
  selected,
  conversation,
  sessionReadOnly,
  selectedActive,
  running,
  canSend,
  commandRuntimeKind,
  commands,
  conversationScope,
  composerScope,
  messageQueue,
  activeResourceIdRef,
  describeRuntimeError,
  refreshSelected,
  setItems,
  setLiveSelected,
  setFollowingOutput,
  setDraftSelectionKey,
  setOptimisticWorkSessionId,
  resetStream,
  isCurrentSession,
}: {
  slug: string;
  workspaceId: string;
  providers: ModelProviderOption[];
  agent: WorkAgent | null;
  agentId: string;
  controlAgent: WorkAgent | null;
  activeSandboxId: string;
  workingDirectory: string;
  selected: WorkItem | null;
  conversation: ConversationDetail | null;
  sessionReadOnly: boolean;
  selectedActive: boolean;
  running: boolean;
  canSend: boolean;
  commandRuntimeKind: string;
  commands: readonly RuntimeCommand[];
  conversationScope: string;
  composerScope: string;
  messageQueue: {
    pending: boolean;
    forbidden: boolean;
    fallback: boolean;
    send: (mode: QueueMode, text: string) => Promise<boolean>;
  };
  activeResourceIdRef: RefObject<string | null>;
  describeRuntimeError: (
    message: string | null | undefined,
  ) => { text: string } | null | undefined;
  refreshSelected: () => Promise<boolean>;
  setItems: Dispatch<SetStateAction<WorkItem[]>>;
  setLiveSelected: Dispatch<SetStateAction<WorkItem | null>>;
  setFollowingOutput: Dispatch<SetStateAction<boolean>>;
  setDraftSelectionKey: Dispatch<SetStateAction<string | null>>;
  setOptimisticWorkSessionId?: Dispatch<SetStateAction<string | null>>;
  resetStream: (workSessionId: string) => void;
  isCurrentSession: () => boolean;
}) {
  const t = useTranslations("console.work");
  const tAgents = useTranslations("console.agents");
  const operationsT = useTranslations("console.conversationOperations");
  const queueT = useTranslations("console.messageQueue");
  const router = useRouter();
  const [draft, setDraft] = useState("");
  const [modelChoices, setModelChoices] = useState<
    Record<string, ModelSelection | null>
  >({});
  const [reasoningChoices, setReasoningChoices] = useState<
    Record<string, ReasoningEffort>
  >({});
  const [attachments, setAttachments] = useState<File[]>([]);
  const [referenceSelection, setReferenceSelection] = useState<{
    scope: string;
    items: ComposerReference[];
  }>({ scope: "", items: [] });
  const [composerPending, setComposerPending] = useState(false);
  const commandsT = useTranslations("console.runtimeCommands");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [pendingTurn, setPendingTurn] = useState<PendingWorkTurn | null>(null);
  const treeActionInFlight = useRef(false);
  // A new session's sandbox starts as soon as its composer opens; sending claims it.
  const prewarmRef = useRef<{
    agentId: string;
    conversationId: string | null;
    requestedAt: number;
  } | null>(null);
  const [prewarmedDraft, setPrewarmedDraft] = useState<{
    agentId: string;
    conversationId: string;
  } | null>(null);
  // Creating a session consumes the prewarm; never start another meanwhile.
  const prewarmable =
    !selected &&
    !busy &&
    Boolean(agentId) &&
    isExecutableAgentRuntimeKind(agent?.runtimeKind);
  useEffect(() => {
    if (!prewarmable) return;
    // A composer left mounted outlives its draft: opening, focusing or typing
    // into it renews a stale prewarm before the server stops reusing the draft.
    const renew = () => {
      const current =
        prewarmRef.current?.agentId === agentId ? prewarmRef.current : null;
      if (current && Date.now() - current.requestedAt < PREWARM_RENEW_MS)
        return;
      const request = {
        agentId,
        conversationId: current?.conversationId ?? null,
        requestedAt: Date.now(),
      };
      prewarmRef.current = request;
      void apiRequest<{ conversationId?: string | null }>(
        "/api/v1/work-sessions/prewarm",
        { method: "POST", json: { agentId } },
      ).then((result) => {
        if (!result.ok || prewarmRef.current !== request) return;
        const conversationId = result.data?.conversationId ?? null;
        request.conversationId = conversationId;
        setPrewarmedDraft(conversationId ? { agentId, conversationId } : null);
      });
    };
    renew();
    window.addEventListener("focus", renew);
    window.addEventListener("input", renew);
    return () => {
      window.removeEventListener("focus", renew);
      window.removeEventListener("input", renew);
    };
  }, [prewarmable, agentId]);
  const defaultModelSelection =
    controlAgent?.providerId && controlAgent.model
      ? { providerId: controlAgent.providerId, model: controlAgent.model }
      : null;
  const reasoningAvailable = selectionSupportsReasoning(
    providers,
    modelChoices[conversationScope] ?? defaultModelSelection,
  );
  const reasoningEffort =
    reasoningChoices[conversationScope] ??
    conversation?.reasoningEffort ??
    selected?.reasoningEffort ??
    "default";
  const references =
    referenceSelection.scope === composerScope ? referenceSelection.items : [];
  async function sendQueuedMessage(mode: QueueMode) {
    if (
      sessionReadOnly ||
      busy ||
      composerPending ||
      messageQueue.pending ||
      messageQueue.forbidden ||
      !draft.trim()
    )
      return;
    if (attachments.length || references.length) {
      notify(queueT("textOnly"), { severity: "error" });
      return;
    }
    const text = draft;
    const resource = activeResourceIdRef.current;
    if (await messageQueue.send(mode, text)) {
      if (activeResourceIdRef.current === resource)
        setDraft((current) => (current === text ? "" : current));
    }
  }

  async function discardUploaded(ids: string[]) {
    await Promise.all(
      ids.map((id) =>
        apiRequest(`/api/v1/attachments/${id}`, { method: "DELETE" }),
      ),
    );
  }

  /** Uploads every attachment, or none: a rejected file discards the earlier ones. */
  async function uploadAttachments(): Promise<string[]> {
    const uploaded: string[] = [];
    for (const file of attachments) {
      try {
        const { id } = await uploadAttachment(
          `/api/v1/workspaces/${workspaceId}/attachments`,
          file,
          tAgents,
        );
        uploaded.push(id);
      } catch (error) {
        await discardUploaded(uploaded);
        throw error;
      }
    }
    return uploaded;
  }

  async function createWork() {
    if (
      !agent ||
      !isExecutableAgentRuntimeKind(agent?.runtimeKind) ||
      !agentId ||
      !activeSandboxId ||
      (!draft.trim() && !attachments.length && !references.length)
    )
      return;
    const runtimeKind = agent.runtimeKind;
    const submittedDraft = draft;
    const trimmedDraft = submittedDraft.trim();
    const submittedAttachments = attachments;
    const submittedReferences = references;
    const startedAt = Date.now();
    const optimisticUserMessage = buildOptimisticUserMessage(
      `optimistic-user:${startedAt}`,
      submittedDraft,
      submittedAttachments,
      submittedReferences,
    );
    setBusy("create");
    setError(null);
    setPendingTurn({
      scope: composerScope,
      userMessage: optimisticUserMessage,
      startedAt,
    });
    setDraft("");
    let attachmentIds: string[] = [];
    const prewarmed =
      prewarmRef.current?.agentId === agentId
        ? prewarmRef.current.conversationId
        : null;
    prewarmRef.current = null;
    setPrewarmedDraft(null);
    try {
      attachmentIds = await uploadAttachments();
      const result = await apiRequest<{ workSessionId?: string }>(
        "/api/v1/work-sessions",
        {
          method: "POST",
          json: {
            agentId,
            sandboxId: activeSandboxId,
            task: trimmedDraft,
            ...(modelChoices[conversationScope]
              ? { modelOverride: modelChoices[conversationScope] }
              : {}),
            ...(reasoningAvailable ? { reasoningEffort } : {}),
            ...(submittedReferences.length
              ? { references: submittedReferences }
              : {}),
            workingDirectory,
            attachmentIds,
            ...(prewarmed ? { prewarmedConversationId: prewarmed } : {}),
          },
        },
      );
      const workSessionId = result.ok ? result.data?.workSessionId : undefined;
      if (!workSessionId)
        throw new DisplayError(
          (!result.ok && result.message) || t("createError"),
        );
      const nextScope = `${agentId}:${workSessionId}`;
      setModelChoices((choices) => ({
        ...choices,
        [nextScope]: choices[conversationScope] ?? null,
      }));
      setReasoningChoices((choices) => ({
        ...choices,
        [nextScope]: reasoningEffort,
      }));
      const optimisticItem: WorkItem = {
        id: workSessionId,
        agentId,
        title: conversationTitleFromParts([
          {
            type: "text",
            text:
              trimmedDraft ||
              submittedReferences[0]?.label ||
              submittedAttachments[0]?.name ||
              "",
          },
        ]),
        titlePending: true,
        optimistic: true,
        task: trimmedDraft,
        acceptanceCriteria: null,
        runtimeKind,
        readOnly: false,
        status: "queued",
        startedAt: new Date(startedAt).toISOString(),
        waitingQuestion: null,
        result: null,
        error: null,
        artifacts: [],
        conversationId: "",
        sandbox: null,
        messages: [optimisticUserMessage],
      };
      setItems((current) => [optimisticItem, ...current]);
      setLiveSelected(optimisticItem);
      setOptimisticWorkSessionId?.(workSessionId);
      setPendingTurn(null);
      setAttachments([]);
      setReferenceSelection({ scope: "", items: [] });
      setDraftSelectionKey(null);
      setBusy(null);
      router.push(workHref(slug, workSessionId));
    } catch (cause) {
      setPendingTurn(null);
      setDraft((current) => mergeRestoredDraft(current, submittedDraft));
      await discardUploaded(attachmentIds).catch(() => undefined);
      setError(displayErrorText(cause, t("createError")));
      setBusy(null);
    }
  }

  async function postAction(path: string, body?: Record<string, unknown>) {
    if (!selected) return false;
    setBusy(path);
    setError(null);
    const result = await apiRequest(
      `/api/v1/work-sessions/${selected.id}/${path}`,
      { method: "POST", ...(body ? { json: body } : {}) },
    );
    try {
      if (!result.ok) {
        setError(result.message ?? t("createError"));
        return false;
      }
      await refreshSelected();
      return true;
    } finally {
      setBusy(null);
    }
    return false;
  }

  async function mutateConversationTree(action: WorkTreeAction) {
    if (
      !selected ||
      sessionReadOnly ||
      selectedActive ||
      busy ||
      composerPending ||
      treeActionInFlight.current
    )
      return false;
    treeActionInFlight.current = true;
    setBusy("tree");
    const target = selected;
    try {
      const path =
        action.kind === "retry"
          ? "retry"
          : `messages/${encodeURIComponent(action.messageId)}/${action.kind}`;
      const result = await apiRequest<{
        kind?: string;
        workSessionId?: string;
        messageId?: string;
        contextOnly?: boolean;
        filesRewound?: boolean;
        externalEffectsRewound?: boolean;
      }>(
        `/api/v1/agents/${encodeURIComponent(target.agentId)}/conversations/${encodeURIComponent(target.conversationId)}/${path}`,
        {
          method: "POST",
          ...(action.kind === "edit" ? { json: { text: action.text } } : {}),
        },
      );
      if (!result.ok) {
        // The route answers with a tree or runtime failure code.
        const code = result.message ?? "conversationTreeFailed";
        notify(
          t.has(`tree.errors.${code}`)
            ? t(`tree.errors.${code}`)
            : (describeRuntimeError(code)?.text ??
                t("tree.errors.conversationTreeFailed")),
          { severity: "error" },
        );
        return false;
      }
      const outcome = result.data;
      if (
        !outcome?.workSessionId ||
        outcome.kind !== (action.kind === "branch" ? "branched" : "queued")
      ) {
        notify(t("tree.errors.conversationTreeFailed"), { severity: "error" });
        return false;
      }
      const contextOnly =
        outcome.contextOnly === true &&
        outcome.filesRewound === false &&
        outcome.externalEffectsRewound === false;
      notify(
        `${t(action.kind === "branch" ? "tree.branched" : "tree.queued")}${contextOnly ? ` ${t("tree.contextOnly")}` : ""}`,
      );
      if (action.kind === "branch") {
        if (isCurrentSession())
          router.push(workHref(slug, outcome.workSessionId));
      } else if (isCurrentSession()) {
        setError(null);
        setFollowingOutput(true);
        resetStream(target.id);
        const index = target.messages.findIndex(
          (message) => message.id === action.messageId,
        );
        const messages = target.messages.slice(0, index < 0 ? 0 : index);
        const original = target.messages[index];
        if (original && outcome.messageId) {
          messages.push({
            ...original,
            id: outcome.messageId,
            parts:
              action.kind === "edit"
                ? [
                    { type: "text", text: action.text },
                    ...original.parts.filter((part) => part.type !== "text"),
                  ]
                : original.parts,
          });
        }
        setLiveSelected({
          ...target,
          messages,
          status: "queued",
          error: null,
          result: null,
          artifacts: [],
          completedAt: null,
          waitingQuestion: null,
        });
        await refreshSelected();
      }
      router.refresh();
      return true;
    } catch {
      notify(t("tree.errors.conversationTreeFailed"), { severity: "error" });
      return false;
    } finally {
      treeActionInFlight.current = false;
      setBusy(null);
    }
  }

  async function sendMessage(event?: FormEvent) {
    event?.preventDefault();
    if (
      sessionReadOnly ||
      conversation ||
      busy ||
      messageQueue.pending ||
      (running && !messageQueue.fallback) ||
      composerPending
    )
      return;
    const input = draft.trim();
    if (!input && !attachments.length && !references.length) return;
    // Opening a disclosure pauses following; a new turn returns to the live edge.
    setFollowingOutput(true);
    const command = parseRuntimeCommand(input, commandRuntimeKind);
    if (command && command.name !== "new") {
      if (
        !isExecutableAgentRuntimeKind(commandRuntimeKind) &&
        !commands.some((item) => item.name === command.name)
      ) {
        setError(commandsT("unsupportedCommand"));
        return;
      }
      if (attachments.length || references.length) {
        setError(commandsT("noAttachments"));
        return;
      }
      if (input.length > 2000) {
        setError(commandsT("invalidCommand"));
        return;
      }
      if (!selected) {
        if (isExecutableAgentRuntimeKind(commandRuntimeKind) && canSend)
          return createWork();
        setError(commandsT("needsConversation"));
        return;
      }
      setBusy("command");
      setError(null);
      try {
        const result = await apiRequest(
          `/api/v1/agents/${encodeURIComponent(selected.agentId)}/conversations/${encodeURIComponent(selected.conversationId)}/commands`,
          {
            method: "POST",
            json: {
              line: input,
              ...(modelChoices[conversationScope]
                ? { modelOverride: modelChoices[conversationScope] }
                : {}),
            },
          },
        );
        if (!result.ok) {
          setError(
            result.message && commandsT.has(result.message)
              ? commandsT(result.message)
              : result.message || commandsT("failed"),
          );
          return;
        }
        setDraft("");
        await refreshSelected();
      } finally {
        setBusy(null);
      }
      return;
    }
    if (/^\/new(?:\s|$)/i.test(input)) {
      setError(operationsT("channelCommandOnly"));
      return;
    }
    if (!canSend && !messageQueue.fallback) return;
    if (!selected) return createWork();
    const submittedDraft = draft;
    const submittedAttachments = attachments;
    const submittedReferences = references;
    const startedAt = Date.now();
    const optimisticUserMessage = buildOptimisticUserMessage(
      `optimistic-user:${startedAt}`,
      submittedDraft,
      submittedAttachments,
      submittedReferences,
    );
    setBusy("input");
    setError(null);
    setPendingTurn({
      scope: composerScope,
      userMessage: optimisticUserMessage,
      startedAt,
    });
    setDraft("");
    let attachmentIds: string[] = [];
    try {
      attachmentIds = await uploadAttachments();
    } catch (cause) {
      setPendingTurn(null);
      setDraft((current) => mergeRestoredDraft(current, submittedDraft));
      setError(displayErrorText(cause, tAgents("attachmentUploadFailed")));
      setBusy(null);
      return;
    }
    const result = await apiRequest(
      `/api/v1/work-sessions/${selected.id}/input`,
      {
        method: "POST",
        json: {
          input,
          ...(modelChoices[conversationScope]
            ? { modelOverride: modelChoices[conversationScope] }
            : {}),
          ...(reasoningAvailable ? { reasoningEffort } : {}),
          ...(submittedReferences.length
            ? { references: submittedReferences }
            : {}),
          ...(attachmentIds.length ? { attachmentIds } : {}),
        },
      },
    );
    if (!result.ok) {
      setPendingTurn(null);
      setDraft((current) => mergeRestoredDraft(current, submittedDraft));
      await discardUploaded(attachmentIds).catch(() => undefined);
      setError(result.message ?? t("createError"));
      setBusy(null);
      return;
    }
    setAttachments([]);
    setReferenceSelection({ scope: "", items: [] });
    if (!isCurrentSession()) {
      setPendingTurn(null);
      setBusy(null);
      return;
    }
    resetStream(selected.id);
    setLiveSelected({
      ...selected,
      status: "queued",
      error: null,
      result: null,
      completedAt: null,
      waitingQuestion: null,
      messages: [...selected.messages, optimisticUserMessage],
    });
    setPendingTurn(null);
    setBusy(null);
    void refreshSelected();
  }

  /** Runs `/compact` on the active session from the context meter without touching the draft. */
  async function compactContext() {
    if (
      !selected ||
      sessionReadOnly ||
      conversation ||
      busy ||
      running ||
      composerPending ||
      !commands.some((item) => item.name === "compact")
    )
      return;
    setBusy("compact");
    setError(null);
    try {
      const result = await apiRequest(
        `/api/v1/agents/${encodeURIComponent(selected.agentId)}/conversations/${encodeURIComponent(selected.conversationId)}/commands`,
        {
          method: "POST",
          json: {
            line: "/compact",
            ...(modelChoices[conversationScope]
              ? { modelOverride: modelChoices[conversationScope] }
              : {}),
          },
        },
      );
      if (!result.ok) {
        const message =
          result.message && commandsT.has(result.message)
            ? commandsT(result.message)
            : result.message || commandsT("failed");
        setError(message);
        notify(message, { severity: "error" });
        return;
      }
      await refreshSelected();
    } finally {
      setBusy(null);
    }
  }

  /** Starting a new Work clears the draft and anything attached to it. */
  function clearDraft() {
    setDraft("");
    setAttachments([]);
    setReferenceSelection({ scope: "", items: [] });
    setPendingTurn(null);
    setError(null);
  }
  return {
    draft,
    setDraft,
    clearDraft,
    attachments,
    setAttachments,
    references,
    setReferences: (items: ComposerReference[]) =>
      setReferenceSelection({ scope: composerScope, items }),
    composerPending,
    setComposerPending,
    error,
    setError,
    busy,
    pendingTurn: pendingTurn?.scope === composerScope ? pendingTurn : null,
    /** The new session's draft, whose sandbox the composer already started. */
    prewarmedConversationId:
      prewarmable && prewarmedDraft?.agentId === agentId
        ? prewarmedDraft.conversationId
        : null,
    defaultModelSelection,
    modelChoice: modelChoices[conversationScope] ?? null,
    setModelChoice: (value: ModelSelection | null) =>
      setModelChoices((choices) => ({
        ...choices,
        [conversationScope]: value,
      })),
    reasoningAvailable,
    reasoningEffort,
    setReasoningEffort: (value: ReasoningEffort) =>
      setReasoningChoices((choices) => ({
        ...choices,
        [conversationScope]: value,
      })),
    sendMessage,
    sendQueuedMessage,
    compactContext,
    postAction,
    mutateConversationTree,
  };
}
