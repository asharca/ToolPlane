"use client";

import {
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useReducedMotion } from "motion/react";
import {
  StreamdownContext,
  type LinkSafetyConfig,
  type MermaidOptions,
  type PluginConfig,
} from "streamdown";
import { useSmoothText } from "@/lib/hooks/use-smooth-text";
import { SafeStreamdown } from "@/components/dashboard/SafeStreamdown";
import { StreamingResponse } from "@/components/agents/streaming-response";
import { CodeBlock } from "@/components/agents/code-block";
import type { AgentCodeLanguage } from "@/components/agents/agent-code";
import { Bot } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { copyText } from "@/components/dashboard/CopyButton";
import { useAgentUiLabels } from "./agent-ui-labels";
import {
  Message,
  MessageAvatar,
  MessageContent,
  MessageHeader,
  type MessageProps,
} from "@/components/agents/message";
import { cn } from "@/lib/utils";
import {
  AgentActivity,
  type AgentActivityProps,
} from "@/components/agents/agent-activity";
import { ToolResultOutput } from "@/components/agents/tool-result";
import type { BudgetWarning } from "@/lib/agents/budget-warning";
import {
  Alert,
  AlertAction,
  AlertContent,
  AlertDescription,
  AlertIcon,
  AlertTitle,
} from "@/components/motion/alert";
import { ButtonLink } from "@/components/motion/button/base";
import { AnimatedBadge } from "@/components/motion/animated-badge";
import type { StreamRuleTrigger } from "@/lib/agents/stream-rules";

export function StreamRuleNotice({ trigger }: { trigger: StreamRuleTrigger }) {
  const t = useTranslations("console.agents.streamRules");
  return (
    <section
      aria-label={t("triggered")}
      className="space-y-2 rounded-lg border border-border px-3 py-2 text-sm"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="break-words font-medium">{trigger.name}</span>
        <AnimatedBadge
          status={trigger.action === "block" ? "warning" : "neutral"}
          size="sm"
        >
          {t(`triggerActions.${trigger.action}`)}
        </AnimatedBadge>
        {trigger.toolName ? (
          <span
            className="break-all font-mono text-xs text-muted-foreground"
            title={trigger.toolCallId}
          >
            {trigger.toolName}
          </span>
        ) : null}
      </div>
      <p className="whitespace-pre-wrap break-words">{trigger.message}</p>
    </section>
  );
}

export const conversationUserBubbleClassName =
  "w-auto max-w-[85%] sm:max-w-[80%] [&>div]:max-w-none [&>div]:rounded-3xl [&>div]:px-4 [&>div]:py-2.5";

/**
 * Process/thinking disclosure without a card. Keep the full list in the
 * transcript flow, including while working: a translated, clipped live window
 * hides nested tool disclosures when the reader opens them. The conversation
 * owns live-output following; only individual tool payloads scroll internally.
 */
export function ConversationActivity({
  className,
  items,
  ...props
}: Omit<AgentActivityProps, "maxHeight">) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [contentHeight, setContentHeight] = useState(0);
  useLayoutEffect(() => {
    const list = rootRef.current?.querySelector<HTMLElement>('[role="list"]');
    if (!list) return;
    const measure = () => setContentHeight(list.offsetHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    return () => observer.disconnect();
  }, []);
  const maxHeight = !items.length
    ? 0
    : (props.status ?? "working") === "working"
      ? contentHeight
      : Number.MAX_SAFE_INTEGER;
  return (
    <div ref={rootRef} className="w-full">
      <AgentActivity
        {...props}
        items={items}
        maxHeight={maxHeight}
        className={cn("w-full", className)}
      />
    </div>
  );
}

/** Lets `ToolResult` grow to its payload boxes; each box scrolls on its own. */
export const toolResultUnboundedHeight = Number.MAX_SAFE_INTEGER;

/**
 * Pi/MCP results wrap plain output as `{content:[{type:"text",text}]}`. Show
 * that text as-is instead of an escaped JSON string; anything else stays JSON.
 * `details`, `structuredContent` and `isError` restate the text for renderers
 * and status, which the row already shows.
 */
export function toolOutputText(value: unknown): string | undefined {
  if (typeof value === "string") {
    // Recorded results may arrive JSON-encoded; unwrap them the same way.
    if (!value.trimStart().startsWith("{")) return value;
    try {
      return toolOutputText(JSON.parse(value) as object) ?? value;
    } catch {
      return value;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { content } = value as Record<string, unknown>;
  if (!Array.isArray(content) || !content.length) return;
  const texts: string[] = [];
  for (const part of content) {
    if (
      !part ||
      typeof part !== "object" ||
      (part as { type?: unknown }).type !== "text" ||
      typeof (part as { text?: unknown }).text !== "string"
    )
      return;
    texts.push((part as { text: string }).text);
  }
  // A result can carry another serialized result as its text.
  return toolOutputText(texts.join("\n"));
}

/**
 * One tool input or output. Long payloads scroll inside this box with a visible
 * scrollbar, and the wheel stays here instead of scrolling the conversation.
 */
export function ToolPayload({
  label,
  language,
  children,
}: {
  label?: ReactNode;
  language: AgentCodeLanguage;
  children: string;
}) {
  return (
    <div className="space-y-1">
      {label ? (
        <div className="text-xs text-muted-foreground">{label}</div>
      ) : null}
      <div className="max-h-80 overflow-auto overscroll-contain rounded-lg [scrollbar-width:thin] [scrollbar-color:color-mix(in_srgb,var(--foreground)_25%,transparent)_transparent]">
        <ToolResultOutput language={language}>{children}</ToolResultOutput>
      </div>
    </div>
  );
}

/** Shared transcript geometry; message actions and runtime state stay with callers. */
export function ConversationMessageShell({
  from,
  name,
  showIdentity = true,
  metadata,
  children,
  className,
  ...props
}: MessageProps & {
  name: string;
  showIdentity?: boolean;
  metadata?: ReactNode;
}) {
  return (
    <Message from={from} className={cn("gap-0", className)} {...props}>
      <MessageContent className="gap-2">
        {from === "assistant" && showIdentity ? (
          <MessageHeader className="mb-1 w-full gap-2 px-0 text-xs">
            <MessageAvatar className="size-6 [&_svg]:size-3.5">
              <Bot />
            </MessageAvatar>
            <span className="font-medium text-foreground">{name}</span>
            {metadata}
          </MessageHeader>
        ) : null}
        {children}
      </MessageContent>
    </Message>
  );
}

export function parseConversationBudgetWarning(
  value: unknown,
): BudgetWarning | undefined {
  if (!value || typeof value !== "object") return;
  const warning = value as Partial<BudgetWarning>;
  if (
    typeof warning.taskId !== "string" ||
    !warning.taskId ||
    typeof warning.agentId !== "string" ||
    !warning.agentId ||
    typeof warning.month !== "string" ||
    !/^\d{4}-\d{2}$/.test(warning.month) ||
    typeof warning.spentMicros !== "string" ||
    !/^\d+$/.test(warning.spentMicros) ||
    typeof warning.monthlyBudgetMicros !== "string" ||
    !/^\d+$/.test(warning.monthlyBudgetMicros) ||
    warning.currency !== "USD" ||
    warning.unit !== "micros"
  )
    return;
  return warning as BudgetWarning;
}

/** Read raw parts before process normalization, keeping advisory state outside tools. */
export function ConversationBudgetWarnings({
  parts,
  workspaceSlug,
  live = false,
}: {
  parts: readonly { type: string; data?: unknown }[];
  workspaceSlug: string;
  live?: boolean;
}) {
  const warnings = new Map<string, BudgetWarning>();
  for (const part of parts) {
    if (part.type !== "data-budget-warning") continue;
    const warning = parseConversationBudgetWarning(part.data);
    if (warning && !warnings.has(warning.taskId))
      warnings.set(warning.taskId, warning);
  }
  if (!warnings.size) return null;
  return (
    <ConversationBudgetWarningList
      warnings={Array.from(warnings.values())}
      workspaceSlug={workspaceSlug}
      live={live}
    />
  );
}

function ConversationBudgetWarningList({
  warnings,
  workspaceSlug,
  live,
}: {
  warnings: readonly BudgetWarning[];
  workspaceSlug: string;
  live: boolean;
}) {
  const t = useTranslations("console.agentUsage");
  const format = useFormatter();
  const currency = (micros: string) =>
    format.number(Number(micros) / 1_000_000, {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: 6,
    });
  return warnings.map((warning) => (
    <Alert
      key={warning.taskId}
      variant="warning"
      role="status"
      aria-live={live ? "polite" : "off"}
      data-ui="work-budget-warning"
    >
      <AlertIcon />
      <AlertContent>
        <AlertTitle>{t("turnBudgetWarningTitle")}</AlertTitle>
        <AlertDescription>
          <p>
            {t("turnBudgetWarningUsage", {
              spent: currency(warning.spentMicros),
              budget: currency(warning.monthlyBudgetMicros),
            })}
          </p>
          <p>{t("turnBudgetWarning")}</p>
        </AlertDescription>
        <AlertAction>
          <ButtonLink
            variant="outline"
            size="sm"
            className="h-auto whitespace-normal text-left"
            href={`/app/${encodeURIComponent(workspaceSlug)}/agents/${encodeURIComponent(warning.agentId)}?settings=usage`}
          >
            {t("viewBudgetSettings")}
          </ButtonLink>
        </AlertAction>
      </AlertContent>
    </Alert>
  ));
}

const MERMAID_FENCE = /^[ \t]*(`{3,}|~{3,})[ \t]*mermaid\b/im;
// Stable references: Streamdown memoizes its context value on these, and a new
// object per render would re-render every block on each revealed frame.
const assistantLinkSafety = { enabled: true } satisfies LinkSafetyConfig;
const assistantMermaidOptions = {
  config: { securityLevel: "strict" },
} satisfies MermaidOptions;
let mermaidPlugins: PluginConfig | undefined;
let mermaidPluginsLoad: Promise<PluginConfig | undefined> | undefined;

/** Loads the mermaid renderer once on demand; a failed chunk load is retried by the next request. */
function loadMermaidPlugins() {
  mermaidPluginsLoad ??= import("./mermaid-plugins").then(
    (module) => (mermaidPlugins = module.mermaidPlugins),
    () => {
      mermaidPluginsLoad = undefined;
      return undefined;
    },
  );
  return mermaidPluginsLoad;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Body of a fenced code block that is still open at the end of `text`, or
 * undefined when every fence is closed (CommonMark fence rules).
 */
function openFenceBody(text: string): string | undefined {
  let open: { marker: string; start: number } | undefined;
  let offset = 0;
  for (const line of text.split("\n")) {
    const match = FENCE.exec(line);
    const next = offset + line.length + 1;
    if (match) {
      const [, marker, rest] = match;
      if (!open) {
        if (marker[0] !== "`" || !rest.includes("`"))
          open = { marker, start: next };
      } else if (
        marker[0] === open.marker[0] &&
        marker.length >= open.marker.length &&
        !rest.trim()
      )
        open = undefined;
    }
    offset = next;
  }
  return open ? text.slice(open.start) : undefined;
}

/** The unclosed trailing code fence of the text being revealed, if any. */
const OpenFenceContext = createContext<string | undefined>(undefined);

/** Streamdown's own fence tracking needs `isAnimating`, which stays off here. */
function useIsCodeFenceIncomplete(code: string) {
  const body = useContext(OpenFenceContext);
  return body !== undefined && body.trimEnd() === code.trimEnd();
}

const codeLanguages: Record<string, AgentCodeLanguage> = {
  bash: "bash",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  diff: "diff",
  patch: "diff",
  json: "json",
  jsonc: "json",
  text: "text",
  txt: "text",
  plaintext: "text",
  js: "tsx",
  javascript: "tsx",
  jsx: "tsx",
  mjs: "tsx",
  cjs: "tsx",
  tsx: "tsx",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  typescript: "typescript",
  py: "python",
  python: "python",
  go: "go",
  golang: "go",
  rs: "rust",
  rust: "rust",
  sql: "sql",
  yaml: "yaml",
  yml: "yaml",
  css: "css",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  md: "markdown",
  markdown: "markdown",
  dockerfile: "dockerfile",
  rb: "ruby",
  ruby: "ruby",
  kt: "kotlin",
  kotlin: "kotlin",
  c: "c",
  cpp: "cpp",
  "c++": "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  java: "java",
  swift: "swift",
  toml: "toml",
  graphql: "graphql",
  gql: "graphql",
};

function extractCodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractCodeText).join("");
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractCodeText(node.props.children);
  }
  return "";
}

function AssistantCodeBlock({
  code,
  language,
  isIncomplete,
}: {
  code: string;
  language: string;
  isIncomplete: boolean;
}) {
  const agentUi = useAgentUiLabels();
  const normalized = language.trim().toLowerCase();
  const mappedLanguage = codeLanguages[normalized];
  const copyableCode = code.replace(/\r\n?/g, "\n").replace(/\n$/, "");
  return (
    <CodeBlock
      code={code}
      language={mappedLanguage ?? "text"}
      displayLanguage={normalized || "text"}
      status={isIncomplete ? "streaming" : "complete"}
      showLineNumbers={false}
      maxHeight={560}
      labels={agentUi.codeBlock}
      onCopy={async () => {
        await copyText(copyableCode);
      }}
    />
  );
}

/**
 * Route every fenced/indented block (including untagged fences) to CodeBlock;
 * mermaid fences go to Streamdown's diagram renderer once it is configured.
 */
function AssistantMarkdownPre({ children }: { children?: ReactNode }) {
  const { mermaid } = useContext(StreamdownContext);
  const element = isValidElement<{
    className?: string;
    children?: ReactNode;
  }>(children)
    ? children
    : undefined;
  const code = extractCodeText(element ? element.props.children : children);
  const isIncomplete = useIsCodeFenceIncomplete(code);
  if (!element)
    return code ? (
      <AssistantCodeBlock code={code} language="" isIncomplete={isIncomplete} />
    ) : null;
  const match = /\blanguage-([^\s]+)/.exec(element.props.className ?? "");
  const language = match?.[1] ?? "";
  // A diagram renders only once its fence has closed.
  if (mermaid && !isIncomplete && language.toLowerCase() === "mermaid") {
    return cloneElement(element, {
      "data-block": "true",
    } as Record<string, unknown>);
  }
  return (
    <AssistantCodeBlock
      code={code}
      language={language}
      isIncomplete={isIncomplete}
    />
  );
}

export const assistantMarkdownComponents = {
  pre: AssistantMarkdownPre,
};

export function AssistantMarkdown({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  const shown = useSmoothText(text, streaming);
  // Stay in streaming mode until the paced text has caught up, so the block
  // tree is not rebuilt as static markdown while characters are still arriving.
  const revealing = streaming || shown !== text;
  const reduce = useReducedMotion() ?? false;
  // Detect on the full text so the renderer is ready before the fence is shown;
  // plugins switch on the same Streamdown instance, so prose never remounts.
  const hasMermaid = MERMAID_FENCE.test(text);
  const [loadedMermaid, setLoadedMermaid] = useState(mermaidPlugins);
  const mermaid = hasMermaid ? loadedMermaid : undefined;
  useEffect(() => {
    if (!hasMermaid || loadedMermaid) return;
    let active = true;
    void loadMermaidPlugins().then((plugins) => {
      if (active && plugins) setLoadedMermaid(plugins);
    });
    return () => {
      active = false;
    };
  }, [hasMermaid, loadedMermaid]);
  return (
    <StreamingResponse
      status={revealing ? "streaming" : "complete"}
      showActions={false}
      className="w-full text-sm leading-[1.7] [&_p]:leading-[1.7]"
    >
      <OpenFenceContext value={revealing ? openFenceBody(shown) : undefined}>
        {/* Streamdown commits streamed blocks in a transition unless `animated`
            is set; paced text changes every frame, which kept interrupting that
            transition so nothing showed until pacing paused. `animated` makes
            it commit synchronously, and with `isAnimating` off its own
            animation plugin stays out: the fade-in is `fadeInText`. */}
        <SafeStreamdown
          assistant
          fadeInText={revealing && !reduce}
          mode={revealing ? "streaming" : "static"}
          parseIncompleteMarkdown={revealing}
          animated
          isAnimating={false}
          components={assistantMarkdownComponents}
          plugins={mermaid}
          mermaid={mermaid ? assistantMermaidOptions : undefined}
          preserveSoftBreaks
          linkSafety={assistantLinkSafety}
        >
          {shown}
        </SafeStreamdown>
      </OpenFenceContext>
    </StreamingResponse>
  );
}
