"use client";

import {
  type CSSProperties,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { useTranslations } from "next-intl";
import { useTheme } from "next-themes";
import {
  Archive,
  BookOpen,
  Braces,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  File as FileGenericIcon,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Film,
  Globe,
  Grid,
  Image as ImageIcon,
  Music,
  Presentation,
  Search,
  WrapText,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  CenterMorphModal,
  CenterMorphModalContent,
} from "@/components/motion/center-morph-modal";
import { Button } from "@/components/motion/button";
import { Loader } from "@/components/motion/loader";
import {
  type AgentCodeLanguage,
  AgentCodeLine,
  useAgentCodeTokens,
} from "@/components/agents/agent-code";
import { parseDelimitedPreview } from "@/lib/csv-preview";
import {
  codeLanguageForFilename,
  fileExtension,
  fileVisualMeta,
  previewType,
  tableDelimiter,
  type FilePreviewKind,
  type FileVisualCategory,
} from "@/lib/file-preview";
import {
  buildSafeHtmlPreviewBlob,
  parseDocxPreview,
  parseNotebookPreview,
  parseOdtPreview,
  parsePresentationPreview,
  parseRtfPreview,
  parseSpreadsheetPreview,
  parseStructuredFilePreview,
  type EmbeddedMediaBlob,
  type ParsedNotebook,
  type ParsedPresentation,
  type ParsedRichDocument,
  type ParsedStructuredFile,
  type RichDocumentBlock,
  type RichTextRun,
  type SpreadsheetSheetPreview,
} from "@/lib/document-preview-parsers";
import { cn } from "@/lib/utils";
import { AssistantMarkdown } from "./ConversationMessage";
import { notify } from "./Toaster";

export type FilePreviewDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  name: string;
  /**
   * Identity of the previewed content. The preview loads once per key; a new
   * `load` function for the same key (for example after a background refresh)
   * does not reload it.
   */
  sourceKey: string;
  mimeType?: string;
  size?: string;
  load: (signal: AbortSignal) => Promise<Blob>;
  onDownload?: () => void | Promise<void>;
  actions?: ReactNode;
  error?: string;
};

const TABLE_PREVIEW_MAX_BYTES = 4 * 1024 * 1024;
const TEXT_PREVIEW_MAX_BYTES = 4 * 1024 * 1024;
const TABLE_PREVIEW_MAX_ROWS = 1000;
const TABLE_PREVIEW_MAX_COLUMNS = 50;

export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename.split(/[\\/]/).pop() || "file";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const CATEGORY_STYLES: Record<FileVisualCategory, string> = {
  word: "bg-blue-500/12 text-blue-600 dark:bg-blue-500/18 dark:text-blue-400 ring-blue-500/20",
  sheet:
    "bg-emerald-500/12 text-emerald-600 dark:bg-emerald-500/18 dark:text-emerald-400 ring-emerald-500/20",
  slide:
    "bg-orange-500/12 text-orange-600 dark:bg-orange-500/18 dark:text-orange-400 ring-orange-500/20",
  pdf: "bg-rose-500/12 text-rose-600 dark:bg-rose-500/18 dark:text-rose-400 ring-rose-500/20",
  markdown:
    "bg-indigo-500/12 text-indigo-600 dark:bg-indigo-500/18 dark:text-indigo-400 ring-indigo-500/20",
  notebook:
    "bg-amber-500/12 text-amber-600 dark:bg-amber-500/18 dark:text-amber-400 ring-amber-500/20",
  code: "bg-sky-500/12 text-sky-600 dark:bg-sky-500/18 dark:text-sky-400 ring-sky-500/20",
  data: "bg-violet-500/12 text-violet-600 dark:bg-violet-500/18 dark:text-violet-400 ring-violet-500/20",
  web: "bg-cyan-500/12 text-cyan-600 dark:bg-cyan-500/18 dark:text-cyan-400 ring-cyan-500/20",
  image:
    "bg-teal-500/12 text-teal-600 dark:bg-teal-500/18 dark:text-teal-400 ring-teal-500/20",
  audio:
    "bg-fuchsia-500/12 text-fuchsia-600 dark:bg-fuchsia-500/18 dark:text-fuchsia-400 ring-fuchsia-500/20",
  video:
    "bg-purple-500/12 text-purple-600 dark:bg-purple-500/18 dark:text-purple-400 ring-purple-500/20",
  archive: "bg-muted text-muted-foreground ring-border",
  file: "bg-muted text-muted-foreground ring-border",
};

export function FileCategoryGlyph({
  category,
  className = "size-4",
}: {
  category: FileVisualCategory;
  className?: string;
}) {
  switch (category) {
    case "word":
    case "pdf":
    case "markdown":
      return <FileText aria-hidden="true" className={className} />;
    case "sheet":
      return <FileSpreadsheet aria-hidden="true" className={className} />;
    case "slide":
      return <Presentation aria-hidden="true" className={className} />;
    case "notebook":
      return <BookOpen aria-hidden="true" className={className} />;
    case "code":
      return <FileCode2 aria-hidden="true" className={className} />;
    case "data":
      return <Braces aria-hidden="true" className={className} />;
    case "web":
      return <Globe aria-hidden="true" className={className} />;
    case "image":
      return <ImageIcon aria-hidden="true" className={className} />;
    case "audio":
      return <Music aria-hidden="true" className={className} />;
    case "video":
      return <Film aria-hidden="true" className={className} />;
    case "archive":
      return <Archive aria-hidden="true" className={className} />;
    default:
      return <FileGenericIcon aria-hidden="true" className={className} />;
  }
}

export function FileVisualTile({
  name,
  mimeType,
  size = "md",
  className,
}: {
  name: string;
  mimeType?: string;
  size?: "sm" | "md" | "lg";
  className?: string;
}) {
  const meta = fileVisualMeta(name, mimeType);
  return (
    <span
      className={cn(
        "inline-grid shrink-0 place-items-center ring-1 ring-inset",
        CATEGORY_STYLES[meta.category],
        size === "sm"
          ? "size-6 rounded-md"
          : size === "lg"
            ? "size-12 rounded-2xl"
            : "size-9 rounded-xl",
        className,
      )}
    >
      <FileCategoryGlyph
        category={meta.category}
        className={
          size === "sm" ? "size-3.5" : size === "lg" ? "size-6" : "size-4"
        }
      />
    </span>
  );
}

/** Inline preview body for side-panel artifact inspection without modal chrome. */
export function FilePreviewBody({
  sourceKey,
  name,
  mimeType,
  size,
  load,
  onDownload,
  actions,
  error,
  compactHeader = false,
  hideTitle = false,
}: Omit<FilePreviewDialogProps, "open" | "onOpenChange"> & {
  compactHeader?: boolean;
  hideTitle?: boolean;
}) {
  const requestRef = useRef<AbortController | null>(null);
  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-background">
      <PreviewContent
        key={sourceKey}
        open
        onOpenChange={() => {}}
        name={name}
        mimeType={mimeType}
        size={size}
        load={load}
        onDownload={onDownload}
        actions={actions}
        error={error}
        requestRef={requestRef}
        allowClose={false}
        compactHeader={compactHeader}
        hideTitle={hideTitle}
      />
    </div>
  );
}

const mobileQuery = "(max-width: 639px)";
function subscribeMobile(onChange: () => void) {
  const media = window.matchMedia(mobileQuery);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

/** Domain adapter: shared desktop modal, native full-viewport mobile dialog. */
export function FilePreviewDialog(props: FilePreviewDialogProps) {
  const t = useTranslations("filePreview");
  const mobile = useSyncExternalStore(
    subscribeMobile,
    () => window.matchMedia(mobileQuery).matches,
    () => false,
  );
  const dialog = useRef<HTMLDialogElement>(null);
  const origin = useRef<HTMLElement | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    if (props.open)
      origin.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    else requestRef.current?.abort();
  }, [props.open]);
  const restoreFocus = () => {
    if (origin.current?.isConnected)
      origin.current.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!mobile || !props.open) return;
    const element = dialog.current;
    if (!element) return;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    element.showModal();
    return () => {
      element.close();
      document.body.style.overflow = overflow;
      if (origin.current?.isConnected)
        origin.current.focus({ preventScroll: true });
    };
  }, [mobile, props.open]);

  const content = (
    <PreviewContent
      key={props.sourceKey}
      {...props}
      requestRef={requestRef}
      allowClose
      compactHeader={false}
      hideTitle={false}
    />
  );

  if (mobile)
    return (
      <dialog
        ref={dialog}
        aria-label={props.name}
        onCancel={(event) => {
          event.preventDefault();
          props.onOpenChange(false);
        }}
        className="fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none overflow-hidden border-0 bg-background p-0 text-foreground backdrop:bg-background/80"
      >
        {props.open ? (
          <div className="relative flex h-full min-h-0 flex-col">{content}</div>
        ) : null}
      </dialog>
    );

  return (
    <CenterMorphModal open={props.open} onOpenChange={props.onOpenChange}>
      <CenterMorphModalContent
        ariaLabel={props.name}
        closeButtonLabel={t("close")}
        showCloseButton={false}
        onExitComplete={restoreFocus}
        className="flex h-[min(88dvh,880px)] w-full max-w-5xl flex-col overflow-hidden p-0"
      >
        {content}
      </CenterMorphModalContent>
    </CenterMorphModal>
  );
}

type PreviewState = {
  kind: FilePreviewKind;
  blob?: Blob;
  text?: string;
  formattedJson?: string;
  sheets?: SpreadsheetSheetPreview[];
  document?: ParsedRichDocument;
  presentation?: ParsedPresentation;
  notebook?: ParsedNotebook;
  structured?: ParsedStructuredFile;
  url?: string;
};

function formatHumanBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function useEmbeddedMediaUrls(media?: Map<string, EmbeddedMediaBlob>) {
  const [urls, setUrls] = useState<Map<string, string>>(() => new Map());
  useEffect(() => {
    if (!media || media.size === 0) {
      setUrls(new Map());
      return;
    }
    const created = new Map<string, string>();
    for (const [key, item] of media.entries()) {
      created.set(
        key,
        URL.createObjectURL(new Blob([item.bytes], { type: item.mimeType })),
      );
    }
    setUrls(created);
    return () => {
      for (const objectUrl of created.values()) URL.revokeObjectURL(objectUrl);
    };
  }, [media]);
  return urls;
}

function PreviewContent({
  name,
  onOpenChange,
  mimeType,
  size,
  load,
  onDownload,
  actions,
  error,
  requestRef,
  allowClose,
  compactHeader,
  hideTitle,
}: Omit<FilePreviewDialogProps, "sourceKey"> & {
  requestRef: RefObject<AbortController | null>;
  allowClose: boolean;
  compactHeader: boolean;
  hideTitle: boolean;
}) {
  const t = useTranslations("filePreview");
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === "dark";

  const [file, setFile] = useState<PreviewState | null>(null);
  const [loadError, setLoadError] = useState("");
  const [operationError, setOperationError] = useState("");
  const [downloading, setDownloading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [viewMode, setViewMode] = useState<"primary" | "source">("primary");
  const [jsonPretty, setJsonPretty] = useState(true);
  const [wrapLines, setWrapLines] = useState(true);
  const [checkerboard, setCheckerboard] = useState(false);
  const [zoom, setZoom] = useState<number | null>(null);
  const [naturalWidth, setNaturalWidth] = useState(0);
  const [sheetIndex, setSheetIndex] = useState(0);
  const [filterQuery, setFilterQuery] = useState("");
  const [activeSlide, setActiveSlide] = useState(0);
  const imageRef = useRef<HTMLImageElement>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const unavailable = t("unavailable");
  const loadSource = useEffectEvent((signal: AbortSignal) => load(signal));

  useEffect(() => () => window.clearTimeout(copyTimerRef.current), []);

  useEffect(() => {
    const controller = new AbortController();
    requestRef.current = controller;
    const objectUrls: string[] = [];
    setFile(null);
    setLoadError("");
    setViewMode("primary");
    setSheetIndex(0);
    setFilterQuery("");
    setActiveSlide(0);
    setZoom(null);

    void (async () => {
      const initial = previewType(name, mimeType);
      if (initial.kind === "archive" || initial.kind === "unsupported") {
        if (!controller.signal.aborted) setFile({ kind: initial.kind });
        return;
      }

      const blob = await loadSource(controller.signal);
      if (controller.signal.aborted) return;
      if (blob.size === 0) {
        setFile({ kind: initial.kind, blob });
        return;
      }

      const resolved = previewType(name, mimeType || blob.type);
      const kind = resolved.kind;
      const ext = fileExtension(name);

      if (kind === "archive" || kind === "unsupported") {
        setFile({ kind, blob });
        return;
      }

      if (kind === "document") {
        const buffer = await blob.arrayBuffer();
        if (controller.signal.aborted) return;
        const parsedDoc =
          ext === "rtf" || (mimeType ?? "").includes("rtf")
            ? parseRtfPreview(new TextDecoder("utf-8").decode(buffer))
            : ext === "odt" || (mimeType ?? "").includes("opendocument.text")
              ? await parseOdtPreview(buffer)
              : await parseDocxPreview(buffer);
        if (controller.signal.aborted) return;
        setFile({ kind: "document", blob, document: parsedDoc });
        return;
      }

      if (kind === "spreadsheet") {
        const buffer = await blob.arrayBuffer();
        if (controller.signal.aborted) return;
        const workbook = await parseSpreadsheetPreview(buffer, name);
        if (controller.signal.aborted) return;
        setFile({ kind: "spreadsheet", blob, sheets: workbook.sheets });
        return;
      }

      if (kind === "presentation") {
        const buffer = await blob.arrayBuffer();
        if (controller.signal.aborted) return;
        const deck = await parsePresentationPreview(buffer, name);
        if (controller.signal.aborted) return;
        setFile({ kind: "presentation", blob, presentation: deck });
        return;
      }

      if (kind === "table") {
        const sliced = blob.size > TABLE_PREVIEW_MAX_BYTES;
        const raw = await blob.slice(0, TABLE_PREVIEW_MAX_BYTES).text();
        if (controller.signal.aborted) return;
        if (raw.includes("\0")) {
          setFile({ kind: "unsupported", blob });
          return;
        }
        const parsed = parseDelimitedPreview(
          raw,
          tableDelimiter(name, mimeType || blob.type),
          {
            maxRows: TABLE_PREVIEW_MAX_ROWS,
            maxColumns: TABLE_PREVIEW_MAX_COLUMNS,
          },
        );
        if (sliced) {
          if (!parsed.truncatedRows && parsed.rows.length > 0) {
            parsed.rows.pop();
          }
          parsed.truncatedRows = true;
        }
        if (parsed.rows.length === 0) {
          setFile({ kind: "text", blob, text: raw });
        } else {
          setFile({
            kind: "table",
            blob,
            text: raw,
            sheets: [
              {
                name: name.split(/[\\/]/).pop() || "Table",
                rows: parsed.rows,
                truncatedRows: parsed.truncatedRows,
                truncatedColumns: parsed.truncatedColumns,
              },
            ],
          });
        }
        return;
      }

      if (kind === "notebook") {
        const raw = await blob.slice(0, TEXT_PREVIEW_MAX_BYTES).text();
        if (controller.signal.aborted) return;
        try {
          const nb = parseNotebookPreview(raw);
          let pretty = raw;
          try {
            pretty = JSON.stringify(JSON.parse(raw), null, 2);
          } catch {
            /* keep raw */
          }
          setFile({
            kind: "notebook",
            blob,
            text: pretty,
            notebook: nb,
          });
        } catch {
          setFile({ kind: "text", blob, text: raw });
        }
        return;
      }

      if (kind === "structured") {
        const raw = await blob.slice(0, TEXT_PREVIEW_MAX_BYTES).text();
        if (controller.signal.aborted) return;
        const structured = parseStructuredFilePreview(
          raw,
          name,
          mimeType || blob.type,
        );
        if (structured?.variant === "table") {
          setFile({
            kind: "structured",
            blob,
            text: raw,
            structured,
            sheets: [structured.sheet],
          });
        } else if (structured) {
          setFile({ kind: "structured", blob, text: raw, structured });
        } else {
          setFile({ kind: "text", blob, text: raw });
        }
        return;
      }

      if (kind === "html") {
        const raw = await blob.slice(0, TEXT_PREVIEW_MAX_BYTES).text();
        if (controller.signal.aborted) return;
        if (raw.includes("\0")) {
          setFile({ kind: "unsupported", blob });
          return;
        }
        setFile({ kind: "html", blob, text: raw });
        return;
      }

      if (kind === "markdown" || kind === "diagram" || kind === "text") {
        const raw = await blob.slice(0, TEXT_PREVIEW_MAX_BYTES).text();
        if (controller.signal.aborted) return;
        if (raw.includes("\0")) {
          setFile({ kind: "unsupported", blob });
          return;
        }
        let formattedJson: string | undefined;
        if (
          ext === "json" ||
          (mimeType || blob.type).toLowerCase().includes("application/json")
        ) {
          try {
            formattedJson = JSON.stringify(JSON.parse(raw), null, 2);
          } catch {
            /* keep unformatted */
          }
        }
        setFile({ kind, blob, text: raw, formattedJson });
        return;
      }

      if (kind === "pdf") {
        if ((await blob.slice(0, 5).text()) !== "%PDF-") {
          throw new Error(unavailable);
        }
        if (controller.signal.aborted) return;
        const objectUrl = URL.createObjectURL(
          new Blob([blob], { type: "application/pdf" }),
        );
        objectUrls.push(objectUrl);
        setFile({ kind: "pdf", blob, url: objectUrl });
        return;
      }

      if (kind === "image") {
        const svgSource =
          ext === "svg" || (resolved.mimeType ?? "").includes("svg")
            ? await blob.slice(0, TEXT_PREVIEW_MAX_BYTES).text()
            : undefined;
        if (controller.signal.aborted) return;
        const objectUrl = URL.createObjectURL(
          new Blob([blob], { type: resolved.mimeType || blob.type }),
        );
        objectUrls.push(objectUrl);
        setFile({ kind: "image", blob, url: objectUrl, text: svgSource });
        return;
      }

      if (kind === "audio" || kind === "video") {
        const objectUrl = URL.createObjectURL(
          new Blob([blob], { type: resolved.mimeType || blob.type }),
        );
        objectUrls.push(objectUrl);
        setFile({ kind, blob, url: objectUrl });
        return;
      }

      setFile({ kind: "unsupported", blob });
    })().catch(() => {
      if (!controller.signal.aborted) setLoadError(unavailable);
    });

    return () => {
      controller.abort();
      for (const u of objectUrls) URL.revokeObjectURL(u);
    };
  }, [name, mimeType, requestRef, unavailable]);

  const htmlPreviewUrl = useMemo(() => {
    if (file?.kind !== "html" || !file.text) return null;
    const safeBlob = buildSafeHtmlPreviewBlob(file.text, isDark);
    return URL.createObjectURL(safeBlob);
  }, [file?.kind, file?.text, isDark]);

  useEffect(() => {
    return () => {
      if (htmlPreviewUrl) URL.revokeObjectURL(htmlPreviewUrl);
    };
  }, [htmlPreviewUrl]);

  async function handleDownload() {
    if (downloading) return;
    setDownloading(true);
    setOperationError("");
    try {
      if (onDownload) await onDownload();
      else {
        const signal =
          requestRef.current?.signal ?? new AbortController().signal;
        const blob = file?.blob ?? (await load(signal));
        if (signal.aborted) return;
        saveBlob(blob, name);
      }
    } catch {
      setOperationError(unavailable);
    } finally {
      setDownloading(false);
    }
  }

  const meta = fileVisualMeta(name, mimeType);
  const codeLanguage = codeLanguageForFilename(name, mimeType);
  const filename = name.split(/[\\/]/).pop() || name;

  const copyableText = useMemo(() => {
    if (!file) return null;
    if (file.kind === "document") return file.document?.plainText ?? null;
    if (file.kind === "presentation")
      return file.presentation?.plainText ?? null;
    if (
      file.kind === "text" &&
      file.formattedJson &&
      jsonPretty &&
      viewMode === "primary"
    ) {
      return file.formattedJson;
    }
    if (typeof file.text === "string" && file.text.length > 0) return file.text;
    if (file.sheets?.length) {
      const activeSheet = file.sheets[sheetIndex] ?? file.sheets[0];
      return activeSheet
        ? activeSheet.rows.map((r) => r.join("\t")).join("\n")
        : null;
    }
    return null;
  }, [file, jsonPretty, viewMode, sheetIndex]);

  const handleCopy = useCallback(async () => {
    if (!copyableText) return;
    try {
      await navigator.clipboard.writeText(copyableText);
      setCopied(true);
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      notify(t("artifact.copyFailed"), { severity: "warning" });
    }
  }, [copyableText, t]);

  const hasSourceToggle = Boolean(
    file &&
      ((file.kind === "markdown" && file.text) ||
        (file.kind === "diagram" && file.text) ||
        (file.kind === "html" && file.text) ||
        (file.kind === "table" && file.text) ||
        (file.kind === "notebook" && file.text) ||
        (file.kind === "structured" && file.text) ||
        (file.kind === "image" && file.text)),
  );

  const primaryModeLabel =
    file?.kind === "table" ||
    (file?.kind === "structured" && file.structured?.variant === "table")
      ? t("viewTable")
      : file?.kind === "notebook"
        ? t("viewNotebook")
        : file?.kind === "structured"
          ? t("viewCards")
          : t("viewRendered");

  const showTableSearch = Boolean(
    file &&
      viewMode === "primary" &&
      (file.kind === "spreadsheet" ||
        file.kind === "table" ||
        (file.kind === "structured" && file.structured?.variant === "table")) &&
      file.sheets?.length,
  );

  const showCodeWrap = Boolean(
    file &&
      (viewMode === "source" || file.kind === "text") &&
      (file.text || file.formattedJson),
  );

  const changeZoom = (factor: number) =>
    setZoom(
      Math.min(
        8,
        Math.max(
          0.1,
          (zoom ??
            ((imageRef.current?.width || naturalWidth) / naturalWidth || 1)) *
            factor,
        ),
      ),
    );

  const sizeDisplay =
    size || (file?.blob?.size ? formatHumanBytes(file.blob.size) : undefined);

  const statsSummary = useMemo(() => {
    if (!file) return sizeDisplay;
    const parts: string[] = [];
    if (sizeDisplay) parts.push(sizeDisplay);
    if (file.kind === "document" && file.document) {
      parts.push(t("artifact.words", { count: file.document.wordCount }));
    } else if (
      (file.kind === "spreadsheet" || file.kind === "table") &&
      file.sheets?.length
    ) {
      const sheet = file.sheets[sheetIndex] ?? file.sheets[0];
      if (file.sheets.length > 1) {
        parts.push(t("sheetCount", { count: file.sheets.length }));
      }
      if (sheet?.rows.length) {
        parts.push(
          t("rowsAndCols", {
            rows: Math.max(0, sheet.rows.length - 1),
            cols: sheet.rows[0]?.length ?? 0,
          }),
        );
      }
    } else if (file.kind === "presentation" && file.presentation) {
      parts.push(t("slideCount", { count: file.presentation.slides.length }));
    } else if (file.kind === "notebook" && file.notebook) {
      parts.push(t("notebookCells", { count: file.notebook.cells.length }));
    } else if (file.text && (file.kind === "text" || viewMode === "source")) {
      const displayedText =
        file.kind === "text" && file.formattedJson && jsonPretty
          ? file.formattedJson
          : file.text;
      const lineCount = displayedText.replace(/\n$/, "").split("\n").length;
      parts.push(t("artifact.lines", { count: lineCount }));
    } else if (file.text && file.kind === "markdown") {
      const words = file.text.trim().split(/\s+/).filter(Boolean).length;
      parts.push(t("artifact.words", { count: words }));
    }
    return parts.join(" · ");
  }, [file, sizeDisplay, sheetIndex, jsonPretty, viewMode, t]);

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden">
      {/* Unified Header / Toolbar */}
      <header
        className={cn(
          "flex shrink-0 items-center justify-between gap-2 border-b border-border/70",
          hideTitle
            ? "flex-wrap bg-muted/10 px-3 py-1.5"
            : compactHeader
              ? "flex-wrap bg-muted/15 px-3 py-2"
              : "flex-wrap bg-muted/15 px-4 py-3 sm:px-5",
        )}
      >
        {hideTitle ? (
          statsSummary ? (
            <span className="truncate text-[11px] text-muted-foreground">
              {statsSummary}
            </span>
          ) : (
            <span />
          )
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <FileVisualTile
              name={name}
              mimeType={mimeType}
              size={compactHeader ? "sm" : "md"}
            />
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                <h2
                  className={cn(
                    "truncate font-medium text-foreground",
                    compactHeader ? "text-xs" : "text-sm",
                  )}
                  title={filename}
                >
                  {filename}
                </h2>
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground">
                  {meta.badge}
                </span>
              </div>
              {statsSummary ? (
                <p className="truncate text-[11px] text-muted-foreground">
                  {statsSummary}
                </p>
              ) : null}
            </div>
          </div>
        )}

        <div className="flex shrink-0 flex-wrap items-center gap-1">
          {showTableSearch ? (
            <div className="relative mr-1 flex items-center">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground"
              />
              <input
                type="search"
                value={filterQuery}
                onChange={(event) => setFilterQuery(event.target.value)}
                placeholder={t("filterRows")}
                aria-label={t("filterRows")}
                className="h-7 w-32 rounded-lg border border-border/80 bg-background pl-7 pr-2 text-xs text-foreground outline-none transition-[width,border-color] placeholder:text-muted-foreground/70 focus:w-44 focus:border-foreground/30 sm:w-40"
              />
            </div>
          ) : null}

          {hasSourceToggle ? (
            <div
              role="tablist"
              className="mr-1 inline-flex items-center rounded-lg border border-border/80 bg-background/80 p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "primary"}
                onClick={() => setViewMode("primary")}
                className={cn(
                  "h-6 rounded-md px-2 text-[11px] font-medium transition-colors",
                  viewMode === "primary"
                    ? "bg-muted text-foreground shadow-2xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {primaryModeLabel}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "source"}
                onClick={() => setViewMode("source")}
                className={cn(
                  "h-6 rounded-md px-2 text-[11px] font-medium transition-colors",
                  viewMode === "source"
                    ? "bg-muted text-foreground shadow-2xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t("viewSource")}
              </button>
            </div>
          ) : null}

          {file?.kind === "text" && file.formattedJson ? (
            <div className="mr-1 inline-flex items-center rounded-lg border border-border/80 bg-background/80 p-0.5">
              <button
                type="button"
                aria-pressed={jsonPretty}
                onClick={() => setJsonPretty(true)}
                className={cn(
                  "h-6 rounded-md px-2 text-[11px] font-medium transition-colors",
                  jsonPretty
                    ? "bg-muted text-foreground shadow-2xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t("formatJson")}
              </button>
              <button
                type="button"
                aria-pressed={!jsonPretty}
                onClick={() => setJsonPretty(false)}
                className={cn(
                  "h-6 rounded-md px-2 text-[11px] font-medium transition-colors",
                  !jsonPretty
                    ? "bg-muted text-foreground shadow-2xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t("rawJson")}
              </button>
            </div>
          ) : null}

          {file?.kind === "image" &&
          viewMode === "primary" &&
          !loadError &&
          file.blob?.size ? (
            <div className="mr-1 inline-flex items-center gap-0.5 rounded-lg border border-border/80 bg-background/80 p-0.5">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-6 rounded-md"
                aria-label={t("zoomOut")}
                title={t("zoomOut")}
                onClick={() => changeZoom(0.8)}
              >
                <ZoomOut className="size-3.5" />
              </Button>
              <button
                type="button"
                onClick={() => setZoom(zoom === null ? 1 : null)}
                className="h-6 rounded-md px-1.5 font-mono text-[11px] tabular-nums text-muted-foreground hover:bg-muted hover:text-foreground"
                title={t("fit")}
              >
                {zoom === null ? t("fit") : `${Math.round(zoom * 100)}%`}
              </button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-6 rounded-md"
                aria-label={t("zoomIn")}
                title={t("zoomIn")}
                onClick={() => changeZoom(1.25)}
              >
                <ZoomIn className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-pressed={checkerboard}
                aria-label={t("checkerboard")}
                title={t("checkerboard")}
                className={cn(
                  "size-6 rounded-md",
                  checkerboard && "bg-muted text-foreground",
                )}
                onClick={() => setCheckerboard((val) => !val)}
              >
                <Grid className="size-3.5" />
              </Button>
            </div>
          ) : null}

          {showCodeWrap ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-pressed={wrapLines}
              aria-label={t("wrapLines")}
              title={t("wrapLines")}
              onClick={() => setWrapLines((val) => !val)}
              className={cn(
                "size-7 rounded-lg",
                wrapLines && "bg-muted text-foreground",
              )}
            >
              <WrapText className="size-3.5" />
            </Button>
          ) : null}

          {copyableText ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={copied ? t("copySuccess") : t("copy")}
              title={copied ? t("copySuccess") : t("copy")}
              onClick={() => void handleCopy()}
              className="size-7 rounded-lg"
            >
              {copied ? (
                <Check className="size-3.5 text-emerald-500" />
              ) : (
                <Copy className="size-3.5" />
              )}
            </Button>
          ) : null}

          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("download")}
            title={t("download")}
            disabled={downloading}
            onClick={() => void handleDownload()}
            className="size-7 rounded-lg"
          >
            {downloading ? (
              <Loader variant="spinner" size={14} label={t("loading")} />
            ) : (
              <Download className="size-3.5" />
            )}
          </Button>

          {actions}

          {allowClose ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t("close")}
              title={t("close")}
              onClick={() => onOpenChange(false)}
              className="ml-0.5 size-7 shrink-0 rounded-lg text-muted-foreground hover:text-foreground"
            >
              <X className="size-4" />
            </Button>
          ) : null}
        </div>
      </header>

      {error || operationError ? (
        <p
          role="alert"
          className="shrink-0 border-b border-destructive/20 bg-destructive/10 px-4 py-2 text-xs text-destructive"
        >
          {error || operationError}
        </p>
      ) : null}

      {/* Main Content Area */}
      <div
        className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        aria-busy={!file && !loadError}
      >
        {loadError ? (
          <EmptyPreviewCard
            name={name}
            mimeType={mimeType}
            message={loadError}
            isError
            onDownload={() => void handleDownload()}
            downloadLabel={t("download")}
          />
        ) : !file ? (
          <div
            role="status"
            className="flex flex-1 items-center justify-center gap-2.5 text-sm text-muted-foreground"
          >
            <Loader
              variant="spinner"
              size={16}
              label={t("loading")}
              className="text-muted-foreground"
            />
            {t("loading")}
          </div>
        ) : file.kind === "archive" ? (
          <EmptyPreviewCard
            name={name}
            mimeType={mimeType}
            message={t("archiveNotice")}
            onDownload={() => void handleDownload()}
            downloadLabel={t("download")}
          />
        ) : file.kind === "unsupported" ? (
          <EmptyPreviewCard
            name={name}
            mimeType={mimeType}
            message={t("unsupported")}
            onDownload={() => void handleDownload()}
            downloadLabel={t("download")}
          />
        ) : file.blob?.size === 0 ? (
          <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
            {t("empty")}
          </div>
        ) : viewMode === "source" && file.text ? (
          <FullHeightCodeSurface
            code={file.text}
            language={codeLanguage}
            wrap={wrapLines}
          />
        ) : file.kind === "document" && file.document ? (
          <RichDocumentSurface document={file.document} />
        ) : (file.kind === "spreadsheet" ||
            file.kind === "table" ||
            (file.kind === "structured" &&
              file.structured?.variant === "table")) &&
          file.sheets ? (
          <SpreadsheetSurface
            sheets={file.sheets}
            activeIndex={sheetIndex}
            onSelectSheet={setSheetIndex}
            filterQuery={filterQuery}
          />
        ) : file.kind === "presentation" && file.presentation ? (
          <PresentationSurface
            presentation={file.presentation}
            activeSlide={activeSlide}
            onSelectSlide={setActiveSlide}
          />
        ) : file.kind === "notebook" && file.notebook ? (
          <NotebookSurface notebook={file.notebook} />
        ) : file.kind === "structured" &&
          file.structured?.variant === "cards" ? (
          <StructuredCardsSurface structured={file.structured} />
        ) : file.kind === "html" && htmlPreviewUrl ? (
          <iframe
            src={htmlPreviewUrl}
            sandbox=""
            referrerPolicy="no-referrer"
            title={filename}
            className="h-full w-full flex-1 border-0 bg-background"
          />
        ) : file.kind === "markdown" && file.text !== undefined ? (
          <div className="min-h-0 flex-1 overflow-auto overscroll-contain bg-muted/10 p-4 sm:p-6">
            <div className="mx-auto max-w-3xl rounded-xl border border-border/60 bg-background px-5 py-6 shadow-2xs sm:px-8 sm:py-7 [&_h1]:text-xl [&_h1]:font-semibold [&_h2]:text-lg [&_h2]:font-semibold [&_h3]:text-base [&_h3]:font-semibold">
              <AssistantMarkdown text={file.text} />
            </div>
          </div>
        ) : file.kind === "diagram" && file.text !== undefined ? (
          <div className="min-h-0 flex-1 overflow-auto overscroll-contain p-4 sm:p-6">
            <div className="mx-auto max-w-4xl rounded-xl border border-border/60 bg-background p-6">
              <AssistantMarkdown text={`\`\`\`mermaid\n${file.text}\n\`\`\``} />
            </div>
          </div>
        ) : file.kind === "text" && file.text !== undefined ? (
          <FullHeightCodeSurface
            code={
              file.formattedJson && jsonPretty ? file.formattedJson : file.text
            }
            language={codeLanguage}
            wrap={wrapLines}
          />
        ) : file.kind === "image" && file.url ? (
          <div
            className={cn(
              "min-h-0 flex-1 overflow-auto overscroll-contain",
              checkerboard
                ? "bg-[radial-gradient(#8883_1px,transparent_1px)] [background-size:16px_16px]"
                : "bg-muted/15",
            )}
          >
            <div
              className={
                zoom === null
                  ? "flex h-full items-center justify-center p-6"
                  : "flex min-h-full w-max min-w-full items-center justify-center p-6"
              }
            >
              {/* biome-ignore lint/performance/noImgElement: Private Blob previews require intrinsic sizing and native ref for fit/zoom. */}
              <img
                ref={imageRef}
                src={file.url}
                alt={filename}
                className={
                  zoom === null
                    ? "max-h-full max-w-full rounded-lg object-contain shadow-xs"
                    : "mx-auto max-w-none rounded-lg shadow-xs"
                }
                style={
                  zoom === null ? undefined : { width: naturalWidth * zoom }
                }
                onLoad={(event) =>
                  setNaturalWidth(event.currentTarget.naturalWidth)
                }
                onError={() => setLoadError(unavailable)}
              />
            </div>
          </div>
        ) : file.kind === "pdf" && file.url ? (
          navigator.pdfViewerEnabled ? (
            <iframe
              src={file.url}
              title={filename}
              referrerPolicy="no-referrer"
              className="h-full w-full flex-1 border-0"
            />
          ) : (
            <EmptyPreviewCard
              name={name}
              mimeType={mimeType}
              message={t("pdfFallback")}
              onDownload={() => void handleDownload()}
              downloadLabel={t("download")}
            />
          )
        ) : file.kind === "audio" && file.url ? (
          <div className="flex flex-1 items-center justify-center bg-muted/15 p-6">
            <div className="w-full max-w-md space-y-5 rounded-2xl border border-border/80 bg-background p-6 text-center shadow-xs">
              <div className="mx-auto flex justify-center">
                <FileVisualTile name={name} mimeType={mimeType} size="lg" />
              </div>
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-foreground">
                  {filename}
                </p>
                {sizeDisplay ? (
                  <p className="mt-1 text-xs text-muted-foreground">
                    {sizeDisplay}
                  </p>
                ) : null}
              </div>
              {/* biome-ignore lint/a11y/useMediaCaption: User-supplied audio deliverable preview has no separate caption track. */}
              <audio
                controls
                preload="metadata"
                src={file.url}
                className="w-full"
              />
            </div>
          </div>
        ) : file.kind === "video" && file.url ? (
          <div className="flex flex-1 items-center justify-center bg-black/90 p-4">
            {/* biome-ignore lint/a11y/useMediaCaption: User-supplied video deliverable preview has no separate caption track. */}
            <video
              controls
              playsInline
              preload="metadata"
              src={file.url}
              className="max-h-full max-w-full rounded-lg"
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function EmptyPreviewCard({
  name,
  mimeType,
  message,
  isError = false,
  onDownload,
  downloadLabel,
}: {
  name: string;
  mimeType?: string;
  message: string;
  isError?: boolean;
  onDownload: () => void;
  downloadLabel: string;
}) {
  const filename = name.split(/[\\/]/).pop() || name;
  return (
    <div className="flex flex-1 items-center justify-center bg-muted/10 p-6">
      <div className="flex max-w-sm flex-col items-center rounded-2xl border border-border/70 bg-background p-7 text-center shadow-2xs">
        <FileVisualTile name={name} mimeType={mimeType} size="lg" />
        <p className="mt-4 max-w-full truncate text-sm font-medium text-foreground">
          {filename}
        </p>
        <p
          role={isError ? "alert" : "status"}
          className={cn(
            "mt-2 text-xs leading-5",
            isError ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {message}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onDownload}
          className="mt-5 gap-1.5 rounded-full px-4"
        >
          <Download className="size-3.5" />
          <span>{downloadLabel}</span>
        </Button>
      </div>
    </div>
  );
}

// ============================================================================
// Specialized Format Surfaces
// ============================================================================

function FullHeightCodeSurface({
  code,
  language,
  wrap,
}: {
  code: string;
  language: AgentCodeLanguage;
  wrap: boolean;
}) {
  const source = code.endsWith("\n") ? code.slice(0, -1) : code;
  const tokens = useAgentCodeTokens(source, language);
  const lines = useMemo(() => {
    let offset = 0;
    return source.split("\n").map((content) => {
      const line = { content, offset };
      offset += content.length + 1;
      return line;
    });
  }, [source]);
  const gutter = {
    gridTemplateColumns: `${Math.max(3, String(lines.length).length + 2)}ch minmax(0,1fr)`,
  } as CSSProperties;

  return (
    <div className="min-h-0 flex-1 overflow-auto overscroll-contain bg-background">
      <pre
        className={cn(
          "m-0 py-4 font-mono text-[12.5px] leading-6 text-foreground/90",
          wrap ? "w-full" : "min-w-max",
        )}
      >
        <code>
          {lines.map((line, index) => (
            <span
              key={line.offset}
              className="grid px-2 hover:bg-muted/40"
              style={gutter}
            >
              <span
                aria-hidden="true"
                className="select-none pr-4 text-right tabular-nums text-muted-foreground/45"
              >
                {index + 1}
              </span>
              <AgentCodeLine
                code={line.content}
                tokens={tokens?.[index]}
                className={cn(
                  "pr-4",
                  wrap
                    ? "whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
                    : "whitespace-pre",
                )}
              />
            </span>
          ))}
        </code>
      </pre>
    </div>
  );
}

function RichRunsView({
  runs,
  keyPrefix,
}: {
  runs: readonly RichTextRun[];
  keyPrefix: string;
}) {
  return runs.map((run, idx) => {
    const key = `${keyPrefix}-${idx}`;
    let node: ReactNode = run.text;
    if (run.code) {
      node = (
        <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.88em]">
          {node}
        </code>
      );
    }
    if (run.bold) node = <strong className="font-semibold">{node}</strong>;
    if (run.italic) node = <em>{node}</em>;
    if (run.underline) node = <span className="underline">{node}</span>;
    if (run.strike) node = <del className="text-muted-foreground">{node}</del>;
    if (run.href) {
      return (
        <a
          key={key}
          href={run.href}
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary underline underline-offset-2 hover:opacity-85"
        >
          {node}
        </a>
      );
    }
    return <span key={key}>{node}</span>;
  });
}

function RichBlocksView({
  blocks,
  mediaUrls,
  keyPrefix,
}: {
  blocks: readonly RichDocumentBlock[];
  mediaUrls: Map<string, string>;
  keyPrefix: string;
}) {
  const headingClasses = [
    "mt-6 text-xl font-semibold tracking-tight text-foreground first:mt-0",
    "mt-5 text-lg font-semibold tracking-tight text-foreground first:mt-0",
    "mt-4 text-base font-semibold text-foreground first:mt-0",
    "mt-4 text-sm font-semibold text-foreground first:mt-0",
    "mt-3 text-sm font-medium text-foreground first:mt-0",
    "mt-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground first:mt-0",
  ];

  return blocks.map((block, bIdx) => {
    const key = `${keyPrefix}-b${bIdx}`;
    switch (block.kind) {
      case "heading": {
        const Tag = `h${block.level}` as const;
        return (
          <Tag key={key} className={headingClasses[block.level - 1]}>
            <RichRunsView runs={block.runs} keyPrefix={key} />
          </Tag>
        );
      }
      case "paragraph":
        return (
          <p
            key={key}
            className={cn(
              "whitespace-pre-wrap text-sm leading-7 text-foreground/90",
              block.align === "center"
                ? "text-center"
                : block.align === "right"
                  ? "text-right"
                  : undefined,
            )}
          >
            <RichRunsView runs={block.runs} keyPrefix={key} />
          </p>
        );
      case "quote":
        return (
          <blockquote
            key={key}
            className="border-l-2 border-primary/50 bg-muted/25 py-1.5 pl-4 pr-3 text-sm italic leading-6 text-muted-foreground"
          >
            <RichRunsView runs={block.runs} keyPrefix={key} />
          </blockquote>
        );
      case "list": {
        const ListTag = block.ordered ? "ol" : "ul";
        const listEntries = block.items.map((item, pos) => ({
          id: `${key}-li-${pos + 1}`,
          item,
        }));
        return (
          <ListTag
            key={key}
            className={cn(
              "space-y-1.5 pl-5 text-sm leading-6 text-foreground/90",
              block.ordered ? "list-decimal" : "list-disc",
            )}
          >
            {listEntries.map(({ id, item }) => (
              <li
                key={id}
                style={
                  item.level > 0
                    ? { marginLeft: `${item.level * 1.25}rem` }
                    : undefined
                }
              >
                <RichRunsView runs={item.runs} keyPrefix={id} />
              </li>
            ))}
          </ListTag>
        );
      }
      case "code":
        return (
          <pre
            key={key}
            className="overflow-x-auto rounded-lg border border-border/70 bg-muted/40 p-3.5 font-mono text-xs leading-5"
          >
            <code>{block.code}</code>
          </pre>
        );
      case "table": {
        const keyedRows = block.rows.map((row, rPos) => ({
          id: `${key}-r-${rPos + 1}`,
          isHeaderRow: rPos === 0 && row.some((c) => c.header),
          cells: row.map((cell, cPos) => ({
            id: `${key}-r-${rPos + 1}-c-${cPos + 1}`,
            cell,
          })),
        }));
        return (
          <div
            key={key}
            className="my-3 overflow-x-auto rounded-xl border border-border/80"
          >
            <table className="w-full border-collapse text-left text-xs sm:text-sm">
              <tbody>
                {keyedRows.map((row) => (
                  <tr
                    key={row.id}
                    className={cn(
                      "border-b border-border/60 last:border-b-0",
                      row.isHeaderRow
                        ? "bg-muted/50 font-medium"
                        : "even:bg-muted/15",
                    )}
                  >
                    {row.cells.map(({ id, cell }) => {
                      const CellTag = cell.header ? "th" : "td";
                      return (
                        <CellTag
                          key={id}
                          colSpan={cell.colSpan}
                          className="border-r border-border/50 px-3 py-2 align-top whitespace-pre-wrap last:border-r-0"
                        >
                          <RichRunsView runs={cell.runs} keyPrefix={id} />
                        </CellTag>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }
      case "image": {
        const src = mediaUrls.get(block.mediaKey);
        if (!src) return null;
        return (
          <figure key={key} className="my-4 flex justify-center">
            {/* biome-ignore lint/performance/noImgElement: Embedded Office document Blob URLs require intrinsic sizing. */}
            <img
              src={src}
              alt={block.alt ?? ""}
              className="max-h-96 max-w-full rounded-lg border border-border/60 object-contain"
            />
          </figure>
        );
      }
      case "hr":
        return <hr key={key} className="my-5 border-border/70" />;
      default:
        return null;
    }
  });
}

function RichDocumentSurface({ document }: { document: ParsedRichDocument }) {
  const t = useTranslations("filePreview");
  const mediaUrls = useEmbeddedMediaUrls(document.media);
  if (document.blocks.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
        {t("empty")}
      </div>
    );
  }
  return (
    <div className="min-h-0 flex-1 overflow-auto overscroll-contain bg-muted/20 p-3 sm:p-6">
      <article className="mx-auto max-w-3xl space-y-3.5 rounded-xl border border-border/70 bg-background px-5 py-6 shadow-2xs sm:px-10 sm:py-9">
        <RichBlocksView
          blocks={document.blocks}
          mediaUrls={mediaUrls}
          keyPrefix="doc"
        />
      </article>
    </div>
  );
}

function SpreadsheetSurface({
  sheets,
  activeIndex,
  onSelectSheet,
  filterQuery,
}: {
  sheets: SpreadsheetSheetPreview[];
  activeIndex: number;
  onSelectSheet: (index: number) => void;
  filterQuery: string;
}) {
  const t = useTranslations("filePreview");
  const currentIndex = Math.min(activeIndex, Math.max(0, sheets.length - 1));
  const sheet = sheets[currentIndex];

  const { headerRow, bodyRows, columnCount } = useMemo(() => {
    if (!sheet || sheet.rows.length === 0) {
      return {
        headerRow: [] as string[],
        bodyRows: [] as Array<{ rowNum: number; cells: string[] }>,
        columnCount: 0,
      };
    }
    const [first = [], ...rest] = sheet.rows;
    const cols = sheet.rows.reduce((max, r) => Math.max(max, r.length), 0);
    const query = filterQuery.trim().toLowerCase();
    const mapped = rest.map((cells, idx) => ({ rowNum: idx + 1, cells }));
    const filtered = query
      ? mapped.filter((item) =>
          item.cells.some((cell) => cell.toLowerCase().includes(query)),
        )
      : mapped;
    return { headerRow: first, bodyRows: filtered, columnCount: cols };
  }, [sheet, filterQuery]);

  if (!sheet || columnCount === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
        {t("empty")}
      </div>
    );
  }

  const columns = Array.from({ length: columnCount }, (_, idx) => ({
    id: `col-${idx + 1}`,
    colIndex: idx,
    colNumber: idx + 1,
    label: headerRow[idx]?.trim(),
  }));
  const sheetTabs = sheets.map((item, idx) => ({
    id: `sheet-${idx + 1}-${item.name}`,
    sheetIdx: idx,
    name: item.name,
  }));

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {sheet.truncatedRows || sheet.truncatedColumns ? (
        <p
          role="status"
          className="shrink-0 border-b border-border/60 bg-muted/20 px-3.5 py-1.5 text-[11px] text-muted-foreground"
        >
          {t("tableTruncated", {
            rows: sheet.rows.length,
            columns: columnCount,
          })}
        </p>
      ) : null}

      <div className="min-h-0 flex-1 overflow-auto overscroll-contain">
        <table className="w-full min-w-max border-collapse text-left text-xs">
          <thead className="sticky top-0 z-10 bg-muted/90 backdrop-blur-xs">
            <tr>
              <th
                scope="col"
                className="sticky left-0 z-20 w-10 border-b border-r border-border bg-muted px-2 py-2 text-center font-mono text-[11px] font-normal text-muted-foreground select-none"
              >
                #
              </th>
              {columns.map((col) => (
                <th
                  key={col.id}
                  scope="col"
                  className="max-w-72 border-b border-r border-border/70 px-3 py-2 font-semibold text-foreground last:border-r-0"
                >
                  <span className="block truncate" title={col.label}>
                    {col.label || t("column", { index: col.colNumber })}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {bodyRows.length === 0 ? (
              <tr>
                <td
                  colSpan={columnCount + 1}
                  className="px-4 py-8 text-center text-xs text-muted-foreground"
                >
                  {filterQuery.trim() ? t("noMatchingRows") : t("empty")}
                </td>
              </tr>
            ) : (
              bodyRows.map((row) => (
                <tr
                  key={row.rowNum}
                  className="border-b border-border/50 transition-colors hover:bg-muted/35 even:bg-muted/[0.12]"
                >
                  <td className="sticky left-0 z-10 border-r border-border/70 bg-background px-2 py-1.5 text-center font-mono text-[11px] tabular-nums text-muted-foreground/70 select-none">
                    {row.rowNum}
                  </td>
                  {columns.map((col) => {
                    const cell = row.cells[col.colIndex] ?? "";
                    const numeric =
                      cell !== "" &&
                      /^[-+]?\d+(?:,\d{3})*(?:\.\d+)?%?$/.test(cell.trim());
                    return (
                      <td
                        key={`r${row.rowNum}-${col.id}`}
                        title={cell.length > 48 ? cell : undefined}
                        className={cn(
                          "max-w-80 border-r border-border/40 px-3 py-1.5 align-top last:border-r-0",
                          numeric && "font-mono tabular-nums text-right",
                        )}
                      >
                        <span className="line-clamp-3 whitespace-pre-wrap break-words">
                          {cell}
                        </span>
                      </td>
                    );
                  })}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {sheetTabs.length > 1 ? (
        <div
          role="tablist"
          aria-label="Sheets"
          className="flex shrink-0 items-center gap-1 overflow-x-auto border-t border-border bg-muted/25 px-2.5 py-1.5"
        >
          {sheetTabs.map((tab) => {
            const active = tab.sheetIdx === currentIndex;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onSelectSheet(tab.sheetIdx)}
                className={cn(
                  "inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors",
                  active
                    ? "border-border bg-background font-medium text-foreground shadow-2xs"
                    : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                <FileSpreadsheet className="size-3 text-emerald-500" />
                <span className="max-w-36 truncate">{tab.name}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function PresentationSurface({
  presentation,
  activeSlide,
  onSelectSlide,
}: {
  presentation: ParsedPresentation;
  activeSlide: number;
  onSelectSlide: (idx: number) => void;
}) {
  const t = useTranslations("filePreview");
  const mediaUrls = useEmbeddedMediaUrls(presentation.media);
  const slides = presentation.slides;
  if (slides.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
        {t("empty")}
      </div>
    );
  }
  const currentIdx = Math.min(activeSlide, slides.length - 1);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-muted/20">
      {slides.length > 1 ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-background/80 px-3.5 py-1.5 text-xs">
          <span className="font-medium tabular-nums text-muted-foreground">
            {t("slideLabel", { index: currentIdx + 1, total: slides.length })}
          </span>
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-6 rounded-md"
              disabled={currentIdx <= 0}
              onClick={() => onSelectSlide(Math.max(0, currentIdx - 1))}
            >
              <ChevronLeft className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-6 rounded-md"
              disabled={currentIdx >= slides.length - 1}
              onClick={() =>
                onSelectSlide(Math.min(slides.length - 1, currentIdx + 1))
              }
            >
              <ChevronRight className="size-3.5" />
            </Button>
          </div>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-auto overscroll-contain p-4 sm:p-6">
        <div className="mx-auto max-w-3xl space-y-5">
          {slides.map((item, idx) => (
            <section
              key={item.index}
              className={cn(
                "rounded-2xl border bg-background p-6 shadow-xs transition-colors sm:p-8",
                idx === currentIdx
                  ? "border-orange-500/40 ring-1 ring-orange-500/20"
                  : "border-border/70",
              )}
            >
              <div className="mb-4 flex items-center justify-between gap-2 border-b border-border/50 pb-3">
                <h3 className="text-base font-semibold tracking-tight text-foreground sm:text-lg">
                  {item.title}
                </h3>
                <button
                  type="button"
                  onClick={() => onSelectSlide(idx)}
                  className="shrink-0 rounded-full bg-orange-500/12 px-2.5 py-0.5 font-mono text-[11px] font-medium text-orange-600 transition-colors hover:bg-orange-500/20 dark:text-orange-400"
                >
                  {item.index} / {slides.length}
                </button>
              </div>
              <div className="space-y-3">
                <RichBlocksView
                  blocks={item.blocks}
                  mediaUrls={mediaUrls}
                  keyPrefix={`slide-${item.index}`}
                />
              </div>
              {item.notes ? (
                <div className="mt-5 rounded-lg border border-border/60 bg-muted/30 p-3 text-xs text-muted-foreground">
                  <p className="mb-1 font-medium text-foreground/80">
                    {t("speakerNotes")}
                  </p>
                  <p className="whitespace-pre-wrap leading-5">{item.notes}</p>
                </div>
              ) : null}
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}

function NotebookCodeCell({
  code,
  language,
}: {
  code: string;
  language: AgentCodeLanguage;
}) {
  const source = code.endsWith("\n") ? code.slice(0, -1) : code;
  const tokens = useAgentCodeTokens(source, language);
  const numberedLines = source.split("\n").map((line, idx) => ({
    lineNo: idx + 1,
    line,
    lineTokens: tokens?.[idx],
  }));
  return (
    <pre className="m-0 overflow-x-auto p-3.5 font-mono text-xs leading-5 text-foreground/90">
      <code>
        {numberedLines.map((entry) => (
          <span key={entry.lineNo} className="block">
            <AgentCodeLine code={entry.line} tokens={entry.lineTokens} />
          </span>
        ))}
      </code>
    </pre>
  );
}

function NotebookSurface({ notebook }: { notebook: ParsedNotebook }) {
  const codeLang = codeLanguageForFilename(`cell.${notebook.language}`);
  return (
    <div className="min-h-0 flex-1 overflow-auto overscroll-contain bg-muted/15 p-3 sm:p-6">
      <div className="mx-auto max-w-3xl space-y-4">
        {notebook.cells.map((cell) => {
          if (cell.cellType === "markdown") {
            return (
              <div
                key={cell.id}
                className="rounded-xl border border-border/60 bg-background px-5 py-4 shadow-2xs [&_h1]:text-lg [&_h2]:text-base"
              >
                <AssistantMarkdown text={cell.source} />
              </div>
            );
          }
          return (
            <div
              key={cell.id}
              className="overflow-hidden rounded-xl border border-border/80 bg-background shadow-2xs"
            >
              <div className="flex items-center justify-between border-b border-border/60 bg-muted/35 px-3 py-1.5 font-mono text-[11px] text-muted-foreground">
                <span>In [{cell.executionCount ?? " "}]:</span>
                <span className="uppercase">{notebook.language}</span>
              </div>
              <NotebookCodeCell code={cell.source} language={codeLang} />
              {cell.outputs.length > 0 ? (
                <div className="space-y-2 border-t border-border/60 bg-muted/15 p-3.5">
                  {cell.outputs.map((out, oIdx) => {
                    const outKey = `${cell.id}-out-${oIdx}`;
                    if (out.kind === "image") {
                      return (
                        // biome-ignore lint/performance/noImgElement: Inline base64 notebook plot output.
                        <img
                          key={outKey}
                          src={`data:${out.mimeType};base64,${out.base64}`}
                          alt=""
                          className="max-h-96 max-w-full rounded-md bg-white p-2 object-contain"
                        />
                      );
                    }
                    if (out.kind === "markdown") {
                      return (
                        <div key={outKey} className="text-sm">
                          <AssistantMarkdown text={out.text} />
                        </div>
                      );
                    }
                    return (
                      <pre
                        key={outKey}
                        className={cn(
                          "m-0 overflow-x-auto whitespace-pre-wrap font-mono text-xs leading-5",
                          out.isError
                            ? "rounded-md bg-destructive/10 p-2.5 text-destructive"
                            : "text-foreground/85",
                        )}
                      >
                        {out.text}
                      </pre>
                    );
                  })}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function StructuredCardsSurface({
  structured,
}: {
  structured: Extract<ParsedStructuredFile, { variant: "cards" }>;
}) {
  const keyedCards = structured.cards.map((card, idx) => ({
    id: `card-${idx + 1}-${card.heading}`,
    card,
  }));
  return (
    <div className="min-h-0 flex-1 overflow-auto overscroll-contain bg-muted/15 p-4 sm:p-6">
      <div className="mx-auto max-w-3xl space-y-4">
        {keyedCards.map(({ id, card }) => (
          <article
            key={id}
            className="rounded-xl border border-border/75 bg-background p-5 shadow-2xs sm:p-6"
          >
            <h3 className="text-base font-semibold text-foreground">
              {card.heading}
            </h3>
            {card.fields.length > 0 ? (
              <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 border-y border-border/60 py-3 text-xs">
                {card.fields.map((field) => (
                  <div key={field.label} className="contents">
                    <dt className="font-medium text-muted-foreground">
                      {field.label}
                    </dt>
                    <dd className="break-words text-foreground">
                      {field.value}
                    </dd>
                  </div>
                ))}
              </dl>
            ) : null}
            {card.body ? (
              <pre className="mt-4 whitespace-pre-wrap break-words font-sans text-sm leading-6 text-foreground/90">
                {card.body}
              </pre>
            ) : null}
          </article>
        ))}
      </div>
    </div>
  );
}
