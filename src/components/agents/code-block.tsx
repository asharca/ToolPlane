"use client";
// asharca.github.io/ui/components/agents/code-block

import { Check, Copy, FileCode2, LoaderCircle } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type AgentCodeLanguage,
  AgentCodeLine,
  useAgentCodeTokens,
} from "@/components/agents/agent-code";
import { SPRING_PRESS } from "@/lib/ease";
import { cn } from "@/lib/utils";

export type CodeBlockStatus = "streaming" | "complete";

export interface CodeBlockProps {
  code: string;
  language?: AgentCodeLanguage;
  filename?: ReactNode;
  status?: CodeBlockStatus;
  /** Show the status label after streaming completes; streaming always shows progress. */
  showStatus?: boolean;
  showLineNumbers?: boolean;
  highlightLines?: number[];
  maxHeight?: number;
  wrap?: boolean;
  copyable?: boolean;
  onCopy?: () => void | Promise<void>;
  /** Shown instead of the language id, e.g. the fence label the author wrote. */
  displayLanguage?: string;
  labels?: {
    streaming?: ReactNode;
    complete?: ReactNode;
    copy?: string;
    copied?: string;
  };
  className?: string;
}

export function CodeBlock({
  code,
  language = "typescript",
  filename,
  status = "complete",
  showStatus = false,
  showLineNumbers = true,
  highlightLines = [],
  maxHeight = 280,
  wrap = false,
  copyable = true,
  onCopy,
  displayLanguage,
  labels,
  className,
}: CodeBlockProps) {
  const reduce = useReducedMotion() ?? false;
  const viewportRef = useRef<HTMLDivElement>(null);
  const copyTimer = useRef<number | undefined>(undefined);
  const [copied, setCopied] = useState(false);
  const streaming = status === "streaming";
  // A fenced block's trailing newline ends the last line; it does not start an empty one.
  const source = useMemo(() => {
    const normalized = code.replace(/\r\n?/g, "\n");
    return normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  }, [code]);
  const tokens = useAgentCodeTokens(source, language);
  const highlighted = useMemo(() => new Set(highlightLines), [highlightLines]);
  const lines = useMemo(() => {
    let offset = 0;
    return source.split("\n").map((content) => {
      const line = { content, offset };
      offset += content.length + 1;
      return line;
    });
  }, [source]);
  const gutterStyle = useMemo(
    () =>
      ({
        gridTemplateColumns: `${Math.max(2, String(lines.length).length) + 2.5}ch minmax(0,1fr)`,
      }) as CSSProperties,
    [lines.length],
  );
  const languageLabel = displayLanguage ?? language;

  useEffect(
    () => () => {
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !streaming) return;

    const frame = requestAnimationFrame(() => {
      if (viewport.scrollHeight <= viewport.clientHeight) return;
      if (typeof viewport.scrollTo === "function") {
        viewport.scrollTo({
          top: viewport.scrollHeight,
          behavior: reduce ? "auto" : "smooth",
        });
      } else {
        viewport.scrollTop = viewport.scrollHeight;
      }
    });
    return () => cancelAnimationFrame(frame);
  });

  const handleCopy = useCallback(async () => {
    if (onCopy) await onCopy();
    else await navigator.clipboard?.writeText(source);

    setCopied(true);
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
  }, [onCopy, source]);

  return (
    <div
      data-state={status}
      aria-busy={streaming}
      className={cn(
        "w-full overflow-hidden rounded-xl border border-foreground/[0.08] bg-muted/45 text-sm",
        className,
      )}
    >
      <div className="flex h-9 items-center gap-2 border-b border-foreground/[0.06] bg-muted/75 pl-4 pr-2">
        {filename ? (
          <>
            <FileCode2
              aria-hidden="true"
              className="size-3.5 shrink-0 text-muted-foreground/70"
            />
            <span className="min-w-0 truncate font-mono text-xs text-foreground/85">
              {filename}
            </span>
            {languageLabel ? (
              <span className="shrink-0 font-mono text-[11px] text-muted-foreground/60">
                {languageLabel}
              </span>
            ) : null}
          </>
        ) : (
          <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
            {languageLabel}
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {streaming || showStatus ? (
            <span
              className={cn(
                "inline-flex shrink-0 items-center gap-1 text-[11px] font-medium",
                streaming
                  ? "text-blue-600 dark:text-blue-400"
                  : "text-emerald-600 dark:text-emerald-400",
              )}
            >
              {streaming ? (
                <LoaderCircle
                  className={cn("size-3", !reduce && "animate-spin")}
                />
              ) : (
                <Check className="size-3" />
              )}
              {streaming
                ? (labels?.streaming ?? "Writing")
                : (labels?.complete ?? "Ready")}
            </span>
          ) : null}
          {copyable || onCopy ? (
            <motion.button
              type="button"
              aria-label={
                copied
                  ? (labels?.copied ?? "Copied")
                  : (labels?.copy ?? "Copy code")
              }
              title={
                copied
                  ? (labels?.copied ?? "Copied")
                  : (labels?.copy ?? "Copy code")
              }
              onClick={handleCopy}
              whileTap={reduce ? undefined : { scale: 0.96 }}
              transition={SPRING_PRESS}
              className={cn(
                "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs outline-none transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
                copied
                  ? "text-emerald-600 dark:text-emerald-400"
                  : "text-muted-foreground",
              )}
            >
              {copied ? (
                <Check className="size-3.5" />
              ) : (
                <Copy className="size-3.5" />
              )}
              <span>
                {copied
                  ? (labels?.copied ?? "Copied")
                  : (labels?.copy ?? "Copy")}
              </span>
            </motion.button>
          ) : null}
        </div>
      </div>

      <div
        ref={viewportRef}
        role={streaming ? "log" : undefined}
        aria-live={streaming ? "polite" : undefined}
        className="overflow-auto overscroll-contain py-3"
        style={{ maxHeight }}
      >
        <pre
          data-agent-code=""
          className={cn(
            "m-0 font-mono text-[13px] leading-[1.6] text-foreground/90",
            wrap ? "w-full" : "min-w-max",
          )}
        >
          <code>
            {lines.map((line, index) => {
              const lineNumber = index + 1;
              return (
                <span
                  key={line.offset}
                  style={showLineNumbers ? gutterStyle : undefined}
                  className={cn(
                    "grid min-h-[1.6em]",
                    !showLineNumbers && "grid-cols-1",
                    highlighted.has(lineNumber) && "bg-blue-500/[0.08]",
                  )}
                >
                  {showLineNumbers ? (
                    <span
                      aria-hidden="true"
                      className="select-none pr-4 text-right tabular-nums text-muted-foreground/40"
                    >
                      {lineNumber}
                    </span>
                  ) : null}
                  <AgentCodeLine
                    code={line.content}
                    tokens={tokens?.[index]}
                    className={cn(
                      "pr-4",
                      showLineNumbers ? "pl-1" : "pl-4",
                      wrap
                        ? "whitespace-pre-wrap break-words"
                        : "whitespace-pre",
                    )}
                  />
                </span>
              );
            })}
          </code>
        </pre>
      </div>
    </div>
  );
}
