"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import Image from "next/image";
import { useTranslations } from "next-intl";
import { ArrowUp, Download, FileX, Loader2, X } from "lucide-react";
import { Button } from "@/components/motion/button";
import {
  MorphPopover,
  MorphPopoverContent,
  MorphPopoverTrigger,
} from "@/components/motion/popover-morph";
import {
  FilePreviewDialog,
  FileVisualTile,
  saveBlob,
} from "@/components/dashboard/FilePreviewDialog";
import { fileVisualMeta, previewType } from "@/lib/file-preview";
import { notify } from "./Toaster";
import {
  CONTEXT_CATEGORIES,
  type ContextCategory,
  type ContextUsageSnapshot,
} from "@/lib/context-usage";
import {
  PromptInput,
  type PromptInputProps,
} from "@/components/agents/prompt-input";
import { cn } from "@/lib/utils";
import type { QueueMode } from "./AgentMessageQueue";
import { useArtifactInspector } from "./work/ArtifactInspectorContext";

/** Shared card surface for every prompt input; the theme border token is too faint on dark backgrounds. */
export const conversationComposerSurfaceClassName =
  "rounded-3xl border border-foreground/10 bg-background shadow-sm transition-[border-color,box-shadow] focus-within:border-foreground/20 focus-within:shadow-md dark:bg-muted/40";
// The vendored PromptInput sets the textarea height to the text height only, so content-box keeps its top padding from clipping the text.
export const conversationComposerClassName = `${conversationComposerSurfaceClassName} px-2 pt-2 pb-0 text-[15px] [&>textarea]:box-content [&>textarea]:leading-6 [&>textarea]:max-h-[40vh] [&>div:last-child]:mt-0 [&>div:last-child]:min-w-0 [&>div:last-child]:gap-1.5 [&>div:last-child]:px-0.5 [&>div:last-child]:pb-2.5 [&>div:last-child]:pt-1 [&>div:last-child_button]:rounded-full [&>div:last-child>button:last-child]:size-9 [&>div:last-child>button:last-child]:shrink-0 [&>div:last-child>button:last-child]:rounded-full`;
export const conversationComposerDockClassName =
  "relative z-10 mx-auto w-full max-w-3xl shrink-0 px-3 pb-[max(1rem,env(safe-area-inset-bottom))] pt-3 before:pointer-events-none before:absolute before:inset-x-0 before:-top-8 before:h-8 before:bg-gradient-to-t before:from-background before:to-transparent sm:px-4";

/** Presentation-only wrapper around beUI's auto-growing prompt input. */
export function ConversationComposer({
  className,
  attachments,
  hasAttachments,
  onRunningSubmit,
  queuePending = false,
  ...props
}: PromptInputProps & {
  attachments?: ReactNode;
  hasAttachments?: boolean;
  onRunningSubmit?: (mode: QueueMode) => void;
  queuePending?: boolean;
}) {
  const agentUiT = useTranslations("console.agentUi");
  const attachmentsBlocked = Boolean(
    onRunningSubmit && (hasAttachments ?? Boolean(attachments)),
  );
  const canQueueRunningDraft = Boolean(
    onRunningSubmit &&
      !props.disabled &&
      !props.readOnly &&
      !queuePending &&
      !attachmentsBlocked &&
      props.value?.trim(),
  );
  const input = (
    <PromptInput
      minRows={1}
      maxRows={12}
      className={cn(
        conversationComposerClassName,
        attachments
          ? "border-0 bg-transparent shadow-none focus-within:shadow-none dark:bg-transparent"
          : undefined,
        className,
      )}
      canSubmit={Boolean(
        (hasAttachments ?? Boolean(attachments)) && !onRunningSubmit,
      )}
      {...props}
      labels={{
        addToPrompt: agentUiT("addToPrompt"),
        chooseModel: agentUiT("chooseModel"),
        stopGenerating: agentUiT("stopGenerating"),
        sendPrompt: agentUiT("sendPrompt"),
        ...props.labels,
      }}
      leadingAction={
        onRunningSubmit && props.value?.trim() ? (
          <>
            {props.leadingAction}
            <Button
              type="button"
              size="icon"
              disabled={!canQueueRunningDraft}
              aria-label={props.labels?.sendPrompt ?? agentUiT("sendPrompt")}
              title={props.labels?.sendPrompt ?? agentUiT("sendPrompt")}
              onClick={() => onRunningSubmit("follow_up")}
              className="size-9 shrink-0 rounded-full"
            >
              <ArrowUp className="size-4" />
            </Button>
          </>
        ) : (
          props.leadingAction
        )
      }
      onKeyDown={(event) => {
        props.onKeyDown?.(event);
        if (
          event.defaultPrevented ||
          !onRunningSubmit ||
          event.key !== "Enter" ||
          event.shiftKey ||
          event.nativeEvent.isComposing ||
          event.keyCode === 229
        )
          return;
        event.preventDefault();
        if (canQueueRunningDraft) {
          onRunningSubmit("follow_up");
        }
      }}
    />
  );
  return attachments ? (
    <div className={conversationComposerSurfaceClassName}>
      <div className="px-4 pt-3">{attachments}</div>
      {input}
    </div>
  ) : (
    input
  );
}

const CONTEXT_CATEGORY_COLOR: Record<ContextCategory, string> = {
  systemPrompt: "bg-violet",
  systemTools: "bg-primary",
  systemContext: "bg-muted-foreground/50",
  instructionFiles: "bg-warning",
  skills: "bg-success",
  messages: "bg-foreground/80",
};

function ContextBreakdown({
  breakdown,
  maxTokens,
}: {
  breakdown: Record<ContextCategory, number>;
  maxTokens: number;
}) {
  const t = useTranslations("console.agents.contextCategories");
  return (
    <div className="min-w-56 space-y-2">
      <div className="flex h-1.5 overflow-hidden rounded-full bg-muted">
        {CONTEXT_CATEGORIES.map((category) => (
          <span
            key={category}
            className={CONTEXT_CATEGORY_COLOR[category]}
            style={{
              width: `${Math.min(100, (breakdown[category] / maxTokens) * 100)}%`,
            }}
          />
        ))}
      </div>
      <dl className="space-y-1">
        {CONTEXT_CATEGORIES.filter((category) => breakdown[category] > 0).map(
          (category) => (
            <div key={category} className="flex items-center gap-2">
              <span
                aria-hidden
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  CONTEXT_CATEGORY_COLOR[category],
                )}
              />
              <dt className="flex-1">{t(category)}</dt>
              <dd className="tabular-nums">
                {breakdown[category].toLocaleString()}
              </dd>
            </div>
          ),
        )}
      </dl>
    </div>
  );
}

export function ConversationContextUsage({
  busy = false,
  usage,
}: {
  busy?: boolean;
  usage: ContextUsageSnapshot | null;
}) {
  const t = useTranslations("console.agents");
  if (!usage) return null;
  const percentage = Math.round(
    Math.min(100, Math.max(0, (usage.usedTokens / usage.maxTokens) * 100)),
  );
  const tone =
    percentage >= 90
      ? "text-destructive"
      : percentage >= 75
        ? "text-warning"
        : "text-foreground/80";
  return (
    <MorphPopover>
      <MorphPopoverTrigger>
        <button
          type="button"
          aria-label={`${t("contextUsage")} ${percentage}%`}
          aria-busy={busy || undefined}
          title={`${t("contextUsage")} ${percentage}%`}
          className="grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-foreground/20 aria-expanded:bg-muted"
        >
          <meter
            min={0}
            max={100}
            value={percentage}
            aria-label={t("contextUsage")}
            className="sr-only"
          />
          <svg
            aria-hidden="true"
            viewBox="0 0 20 20"
            className={cn(
              "size-[18px] -rotate-90",
              busy && "animate-pulse motion-reduce:animate-none",
            )}
          >
            <circle
              cx="10"
              cy="10"
              r="7.5"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              opacity=".35"
            />
            <circle
              cx="10"
              cy="10"
              r="7.5"
              pathLength="1"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeDasharray={`${percentage / 100} 1`}
              className={cn(
                "transition-[stroke-dasharray] duration-500 motion-reduce:transition-none",
                tone,
              )}
            />
          </svg>
        </button>
      </MorphPopoverTrigger>
      <MorphPopoverContent
        side="top"
        align="end"
        sideOffset={8}
        className="z-50 w-64 max-w-[calc(100vw-2rem)] space-y-2 p-3 text-xs"
      >
        <p className="font-medium text-foreground">{t("contextUsage")}</p>
        <p className="tabular-nums text-muted-foreground">
          {usage.estimated ? "≈ " : ""}
          {usage.usedTokens.toLocaleString()} /{" "}
          {usage.maxTokens.toLocaleString()} ({percentage}%)
        </p>
        <p className="truncate font-mono text-[11px] text-muted-foreground">
          {usage.modelName}
        </p>
        {usage.breakdown ? (
          <ContextBreakdown
            breakdown={usage.breakdown}
            maxTokens={usage.maxTokens}
          />
        ) : null}
        {usage.estimated ? (
          <p className="text-muted-foreground">{t("contextUsageEstimated")}</p>
        ) : null}
      </MorphPopoverContent>
    </MorphPopover>
  );
}

const DATA_BASE64_URL =
  /^data:[\w.+-]+\/[\w.+-]+;base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const ATTACHMENT_PATH = /^\/api\/v1\/attachments\/[\w-]+$/;
const TASK_FILE_URL =
  /^\/api\/v1\/a2a\/files\/[A-Za-z0-9_-]{1,200}\/download\?task=[A-Za-z0-9_-]{1,200}$/;
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;

type FileUrlKind = "data" | "attachment" | "task-file";
type FileUnavailableReason = "deleted" | "expired" | "forbidden";

class FileUnavailableError extends Error {}

function fetchConversationFile(
  url: string,
  init: { method?: "GET" | "HEAD"; signal?: AbortSignal } = {},
): Promise<Response> {
  return fetch(url, { ...init, redirect: "error" });
}

export function allowedFileUrl(url?: string): string | undefined {
  if (!url) return undefined;
  if (DATA_BASE64_URL.test(url)) return url;
  if (ATTACHMENT_PATH.test(url) || TASK_FILE_URL.test(url)) return url;
  if (typeof window === "undefined") return undefined;
  try {
    const parsed = new URL(url);
    if (
      parsed.origin === window.location.origin &&
      !parsed.username &&
      !parsed.password &&
      !parsed.hash &&
      ((ATTACHMENT_PATH.test(parsed.pathname) && !parsed.search) ||
        TASK_FILE_URL.test(`${parsed.pathname}${parsed.search}`))
    )
      return parsed.href;
  } catch {
    /* Invalid URLs are unavailable, never navigation targets. */
  }
  return undefined;
}

function fileUrlKind(safeUrl?: string): FileUrlKind | null {
  if (!safeUrl) return null;
  if (safeUrl.startsWith("data:")) return "data";
  if (ATTACHMENT_PATH.test(safeUrl)) return "attachment";
  if (TASK_FILE_URL.test(safeUrl)) return "task-file";
  try {
    const parsed = new URL(safeUrl);
    if (ATTACHMENT_PATH.test(parsed.pathname) && !parsed.search)
      return "attachment";
    if (TASK_FILE_URL.test(`${parsed.pathname}${parsed.search}`))
      return "task-file";
  } catch {
    return null;
  }
  return null;
}

function unavailableForStatus(
  status: number,
  kind: FileUrlKind | null,
): FileUnavailableReason | null {
  if (status === 403) return "forbidden";
  if (status === 404) {
    if (kind === "attachment") return "deleted";
    if (kind === "task-file") return "expired";
  }
  return null;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function decodeDataBase64Blob(safeUrl: string): Blob | null {
  if (!DATA_BASE64_URL.test(safeUrl)) return null;
  const comma = safeUrl.indexOf(",");
  if (comma < 0) return null;
  const mimeType =
    safeUrl.slice(5, safeUrl.indexOf(";")) || "application/octet-stream";
  const binary = atob(safeUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: mimeType });
}

export async function loadConversationArtifactBlob({
  url,
  textContent,
  mimeType,
  unavailableMessage,
  signal,
}: {
  url?: string;
  textContent?: string;
  mimeType?: string;
  unavailableMessage: string;
  signal: AbortSignal;
}): Promise<Blob> {
  if (textContent !== undefined) {
    return new Blob([textContent], {
      type: mimeType || "text/plain;charset=utf-8",
    });
  }
  const safeUrl = allowedFileUrl(url);
  if (!safeUrl) throw new Error(unavailableMessage);
  const inlineBlob = decodeDataBase64Blob(safeUrl);
  if (inlineBlob) return inlineBlob;
  const response = await fetchConversationFile(safeUrl, { signal });
  if (!response.ok) throw new Error(unavailableMessage);
  return response.blob();
}

/** Local thumbnail URLs live only as long as the attachment; content loads on open. */
export function ConversationFilePreview({
  artifactId,
  file,
  name,
  url,
  textContent,
  mimeType,
  producer,
  size: byteSizeProp,
  display = "chip",
  progress,
  onRemove,
  removeLabel,
}: {
  artifactId?: string;
  file?: File;
  name: string;
  url?: string;
  textContent?: string;
  mimeType?: string;
  producer?: string;
  size?: number;
  display?: "chip" | "inline";
  progress?: number;
  onRemove?: () => void;
  removeLabel?: string;
}) {
  const t = useTranslations("filePreview");
  const agents = useTranslations("console.agents");
  const inspector = useArtifactInspector();
  const [open, setOpen] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [unavailableState, setUnavailableState] = useState<{
    url: string;
    reason: FileUnavailableReason;
  }>();
  const [thumbnail, setThumbnail] = useState<{ file: File; url: string }>();
  const [taskPreview, setTaskPreview] = useState<{
    url: string;
    objectUrl: string;
  }>();
  const [imageErrorUrl, setImageErrorUrl] = useState<string>();
  const downloadAbortRef = useRef<AbortController | null>(null);

  const inline = display === "inline";
  const type = previewType(name, file?.type || mimeType);
  const image = type.kind === "image";
  const safeUrl = allowedFileUrl(url);
  const urlKind = fileUrlKind(safeUrl);
  const unavailable = t("unavailable");
  const byteSize =
    file?.size ??
    (typeof byteSizeProp === "number" &&
    Number.isFinite(byteSizeProp) &&
    byteSizeProp >= 0
      ? byteSizeProp
      : textContent !== undefined
        ? new TextEncoder().encode(textContent).byteLength
        : undefined);
  const sizeLabel =
    byteSize !== undefined ? formatByteSize(byteSize) : undefined;
  const canInlineImage =
    image && (byteSize === undefined || byteSize <= MAX_INLINE_IMAGE_BYTES);
  const unavailableReason =
    safeUrl && unavailableState?.url === safeUrl
      ? unavailableState.reason
      : null;

  const unavailableNotice = useCallback(
    (reason: FileUnavailableReason) => {
      if (reason === "forbidden") return t("forbidden");
      if (reason === "expired") return t("expired");
      return t("deletedNotice");
    },
    [t],
  );

  useEffect(() => () => downloadAbortRef.current?.abort(), []);

  // Unlike inline images, persisted document cards do not issue a GET until opened.
  useEffect(() => {
    if (
      !inline ||
      !producer ||
      canInlineImage ||
      !safeUrl ||
      urlKind !== "attachment"
    )
      return;
    const controller = new AbortController();
    void fetchConversationFile(safeUrl, {
      method: "HEAD",
      signal: controller.signal,
    })
      .then((response) => {
        const reason = unavailableForStatus(response.status, urlKind);
        if (reason && !controller.signal.aborted)
          setUnavailableState({ url: safeUrl, reason });
      })
      .catch(() => {}); // Transient network failures can still be retried by opening the card.
    return () => controller.abort();
  }, [inline, producer, canInlineImage, safeUrl, urlKind]);

  useEffect(() => {
    if (!file || !canInlineImage) return;
    const objectUrl = URL.createObjectURL(file);
    // Object URL creation is an external resource synchronization.
    setThumbnail({ file, url: objectUrl });
    return () => URL.revokeObjectURL(objectUrl);
  }, [file, canInlineImage]);

  useEffect(() => {
    if (
      file ||
      !canInlineImage ||
      !safeUrl ||
      urlKind !== "task-file" ||
      unavailableReason
    )
      return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void fetchConversationFile(safeUrl, { signal: controller.signal })
      .then(async (response) => {
        if (controller.signal.aborted) return;
        const reason = unavailableForStatus(response.status, urlKind);
        if (reason) {
          setUnavailableState({ url: safeUrl, reason });
          return;
        }
        if (!response.ok) return;
        if (
          Number(response.headers.get("content-length")) >
          MAX_INLINE_IMAGE_BYTES
        ) {
          await response.body?.cancel();
          return;
        }
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        if (!blob.size || blob.size > MAX_INLINE_IMAGE_BYTES) return;
        const resolvedType = type.mimeType || mimeType || blob.type;
        const typedBlob =
          resolvedType && blob.type !== resolvedType
            ? new Blob([blob], { type: resolvedType })
            : blob;
        objectUrl = URL.createObjectURL(typedBlob);
        setTaskPreview({ url: safeUrl, objectUrl });
      })
      .catch(() => {
        /* Network errors leave the icon fallback; clicking preview/download surfaces the error. */
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [
    file,
    canInlineImage,
    safeUrl,
    urlKind,
    unavailableReason,
    type.mimeType,
    mimeType,
  ]);

  const load = useCallback(
    async (signal: AbortSignal) => {
      if (file) return file;
      if (textContent !== undefined) {
        return new Blob([textContent], {
          type: mimeType || "text/plain;charset=utf-8",
        });
      }
      if (!safeUrl) throw new Error(unavailable);
      const inlineBlob = decodeDataBase64Blob(safeUrl);
      if (inlineBlob) return inlineBlob;
      const response = await fetchConversationFile(safeUrl, { signal });
      const reason = unavailableForStatus(response.status, urlKind);
      if (reason) {
        const message = unavailableNotice(reason);
        setUnavailableState({ url: safeUrl, reason });
        setOpen(false);
        notify(message, { severity: "warning" });
        throw new FileUnavailableError(message);
      }
      if (!response.ok) throw new Error(unavailable);
      return response.blob();
    },
    [
      file,
      textContent,
      mimeType,
      safeUrl,
      urlKind,
      unavailable,
      unavailableNotice,
    ],
  );

  const handleDownload = useCallback(async () => {
    if (downloading) return;
    setDownloading(true);
    const controller = new AbortController();
    downloadAbortRef.current = controller;
    try {
      const blob = await load(controller.signal);
      if (controller.signal.aborted) return;
      saveBlob(blob, name);
    } catch (error) {
      if (
        !controller.signal.aborted &&
        !(error instanceof FileUnavailableError)
      )
        notify(unavailable, { severity: "warning" });
    } finally {
      if (!controller.signal.aborted) setDownloading(false);
    }
  }, [downloading, load, name, unavailable]);

  const rawSource = file
    ? thumbnail?.file === file
      ? thumbnail.url
      : undefined
    : urlKind === "task-file"
      ? taskPreview && taskPreview.url === safeUrl
        ? taskPreview.objectUrl
        : undefined
      : safeUrl;
  const source =
    rawSource && imageErrorUrl !== rawSource ? rawSource : undefined;

  const handleImageError = useCallback(() => {
    if (!rawSource) return;
    if (!file && safeUrl && urlKind === "attachment") {
      void fetchConversationFile(safeUrl, { method: "HEAD" })
        .then((response) => {
          const reason = unavailableForStatus(response.status, urlKind);
          if (reason) setUnavailableState({ url: safeUrl, reason });
          else setImageErrorUrl(rawSource);
        })
        .catch(() => {
          setImageErrorUrl(rawSource);
        });
      return;
    }
    setImageErrorUrl(rawSource);
  }, [file, rawSource, safeUrl, urlKind]);

  const visualMeta = fileVisualMeta(name, file?.type || mimeType);
  const isArchive = type.kind === "archive";
  const unavailableLabel =
    unavailableReason === "forbidden"
      ? t("forbidden")
      : unavailableReason === "expired"
        ? t("expired")
        : unavailableReason === "deleted"
          ? t("deleted")
          : null;
  const resolvedArtifactId = artifactId ?? safeUrl ?? name;
  const activeInPanel =
    inline &&
    !file &&
    !isArchive &&
    Boolean(
      inspector?.selectedArtifactId &&
        inspector.selectedArtifactId === resolvedArtifactId,
    );
  const handleOpen = useCallback(() => {
    if (
      isArchive &&
      inline &&
      !file &&
      (safeUrl || textContent !== undefined)
    ) {
      void handleDownload();
      return;
    }
    if (
      inline &&
      !file &&
      (safeUrl || textContent !== undefined) &&
      inspector?.openArtifact({
        id: resolvedArtifactId,
        name,
        ...(safeUrl ? { url: safeUrl } : {}),
        ...(textContent !== undefined ? { textContent } : {}),
        mimeType: mimeType || type.mimeType,
        size: byteSize,
        producer,
      })
    ) {
      return;
    }
    setOpen(true);
  }, [
    isArchive,
    handleDownload,
    inline,
    file,
    safeUrl,
    textContent,
    inspector,
    resolvedArtifactId,
    name,
    mimeType,
    type.mimeType,
    byteSize,
    producer,
  ]);
  const showInlineImage = inline && canInlineImage && Boolean(source);

  if (inline) {
    if (unavailableReason) {
      return (
        <div className="flex min-w-0 items-center gap-3 rounded-xl border border-dashed border-border/80 bg-muted/10 px-3 py-2.5 text-muted-foreground">
          <FileX aria-hidden="true" className="size-5 shrink-0 opacity-70" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13px] font-medium line-through">
              {name}
            </p>
            <p className="truncate text-[11px]">{unavailableLabel}</p>
          </div>
        </div>
      );
    }

    if (showInlineImage) {
      return (
        <div
          className={cn(
            "group/file relative flex min-w-0 max-w-md flex-col overflow-hidden rounded-xl border border-border/80 bg-background transition-colors hover:border-foreground/20",
            activeInPanel &&
              "border-primary/50 bg-primary/[0.04] ring-1 ring-primary/25",
          )}
        >
          <button
            type="button"
            aria-label={t("open", { name })}
            onClick={handleOpen}
            className="flex min-w-0 flex-col text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="flex max-h-64 w-full items-center justify-center bg-muted/20 p-2">
              {/* biome-ignore lint/performance/noImgElement: Authorized attachment, data, and Blob previews need intrinsic aspect ratio without the Next image optimizer. */}
              <img
                src={source}
                alt=""
                className="max-h-60 max-w-full rounded-md object-contain"
                onError={handleImageError}
              />
            </span>
            <span className="flex w-full min-w-0 items-center gap-2.5 border-t border-border/60 px-3 py-2 pr-10">
              <FileVisualTile name={name} mimeType={mimeType} size="sm" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium text-foreground">
                  {name}
                </span>
                <span className="block truncate text-[11px] text-muted-foreground">
                  {visualMeta.badge}
                  {sizeLabel ? ` · ${sizeLabel}` : ""}
                </span>
              </span>
            </span>
          </button>
          {file || safeUrl || textContent !== undefined ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t("download")}
              title={t("download")}
              disabled={downloading}
              onClick={() => void handleDownload()}
              className="absolute right-2 bottom-2 size-7 rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              {downloading ? (
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Download className="size-3.5" aria-hidden="true" />
              )}
            </Button>
          ) : null}
          <FilePreviewDialog
            open={open}
            onOpenChange={setOpen}
            name={name}
            sourceKey={resolvedArtifactId}
            mimeType={file?.type || mimeType}
            size={sizeLabel}
            load={load}
            error={
              !file && !safeUrl && textContent === undefined
                ? unavailable
                : undefined
            }
          />
        </div>
      );
    }

    return (
      <div
        className={cn(
          "group/file relative flex min-w-0 items-center gap-3 rounded-xl border border-border/75 bg-muted/20 p-2.5 pr-10 transition-colors hover:border-foreground/20 hover:bg-muted/45",
          activeInPanel &&
            "border-primary/50 bg-primary/[0.06] ring-1 ring-primary/25",
        )}
      >
        <button
          type="button"
          aria-label={isArchive ? t("download") : t("open", { name })}
          onClick={handleOpen}
          className="flex min-w-0 flex-1 items-center gap-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <FileVisualTile name={name} mimeType={mimeType} size="md" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[13px] font-medium text-foreground">
              {name}
            </span>
            <span className="mt-0.5 flex items-center gap-1.5 truncate text-[11px] text-muted-foreground">
              <span className="font-mono text-[10px] font-medium">
                {visualMeta.badge}
              </span>
              {sizeLabel ? <span>· {sizeLabel}</span> : null}
            </span>
          </span>
        </button>
        {file || safeUrl || textContent !== undefined ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("download")}
            title={t("download")}
            disabled={downloading}
            onClick={() => void handleDownload()}
            className="absolute right-2 top-1/2 size-7 -translate-y-1/2 rounded-lg text-muted-foreground/75 transition-colors hover:bg-background hover:text-foreground"
          >
            {downloading ? (
              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Download className="size-3.5" aria-hidden="true" />
            )}
          </Button>
        ) : null}
        <FilePreviewDialog
          open={open}
          onOpenChange={setOpen}
          name={name}
          sourceKey={resolvedArtifactId}
          mimeType={file?.type || mimeType}
          size={sizeLabel}
          load={load}
          error={
            !file && !safeUrl && textContent === undefined
              ? unavailable
              : undefined
          }
        />
      </div>
    );
  }

  return (
    <div className="flex max-w-full items-center gap-2">
      {unavailableReason ? (
        <span className="flex min-w-0 max-w-xs items-center gap-2.5 rounded-xl border border-dashed border-border px-3 py-2 text-muted-foreground">
          <FileX aria-hidden="true" className="size-5 shrink-0" />
          <span className="min-w-0">
            <span className="block truncate text-xs font-medium line-through">
              {name}
            </span>
            <span className="block truncate text-[11px]">
              {unavailableLabel}
            </span>
          </span>
        </span>
      ) : (
        <button
          type="button"
          aria-label={t("open", { name })}
          onClick={handleOpen}
          className="flex min-w-0 max-w-xs items-center gap-2.5 rounded-xl border border-border/80 bg-background px-2.5 py-2 text-left transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {canInlineImage && source ? (
            <Image
              src={source}
              alt=""
              width={36}
              height={36}
              unoptimized
              className="size-9 shrink-0 rounded-lg object-cover"
              onError={handleImageError}
            />
          ) : (
            <FileVisualTile name={name} mimeType={mimeType} size="md" />
          )}
          <span className="min-w-0">
            <span className="block truncate text-xs font-medium">{name}</span>
            <span className="block truncate text-[11px] text-muted-foreground">
              {visualMeta.badge}
              {sizeLabel ? ` · ${sizeLabel}` : ""}
            </span>
          </span>
        </button>
      )}
      {progress !== undefined ? (
        <span role="status" className="text-xs text-muted-foreground">
          {Math.round(progress * 100)}%
        </span>
      ) : null}
      {onRemove ? (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={removeLabel || agents("removeAttachment", { name })}
          onClick={onRemove}
        >
          <X className="size-4" />
        </Button>
      ) : null}
      <FilePreviewDialog
        open={open}
        onOpenChange={setOpen}
        name={name}
        sourceKey={resolvedArtifactId}
        mimeType={file?.type || mimeType}
        size={sizeLabel}
        load={load}
        error={
          !file && !safeUrl && textContent === undefined
            ? unavailable
            : undefined
        }
      />
    </div>
  );
}
