"use client";

import { useCallback, useMemo } from "react";
import remarkBreaks from "remark-breaks";
import {
  defaultRehypePlugins,
  defaultRemarkPlugins,
  Streamdown,
  type StreamdownProps,
} from "streamdown";
import { harden } from "rehype-harden";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, {
  defaultSchema,
  type Options as SanitizeSchema,
} from "rehype-sanitize";
import { graphemes } from "@/lib/graphemes";
import { remarkCjkAutolinkLiteral } from "@/lib/markdown/remark-cjk-autolink-literal";

// Untrusted assistant and marketplace markdown must never mount executable HTML,
// even when a caller supplies extra allowed tags or custom renderers.
const BLOCKED_HTML = [
  "base",
  "embed",
  "iframe",
  "link",
  "meta",
  "object",
  "script",
  "style",
] as const;
const blockedTags: Record<string, true> = {
  base: true,
  embed: true,
  iframe: true,
  link: true,
  meta: true,
  object: true,
  script: true,
  style: true,
};
const blockedComponents = Object.fromEntries(
  BLOCKED_HTML.map((tag) => [tag, () => null]),
) as NonNullable<StreamdownProps["components"]>;
const markdownRemarkPlugins: NonNullable<StreamdownProps["remarkPlugins"]> = [
  ...Object.values(defaultRemarkPlugins),
  remarkCjkAutolinkLiteral,
];
const softBreakPlugins = [...markdownRemarkPlugins, remarkBreaks];
const sanitizeEntry: unknown = defaultRehypePlugins.sanitize;
const markdownSchema = (
  Array.isArray(sanitizeEntry) && sanitizeEntry[1]
    ? sanitizeEntry[1]
    : defaultSchema
) as SanitizeSchema;
const assistantRehypePlugins: NonNullable<StreamdownProps["rehypePlugins"]> = [
  rehypeRaw,
  [rehypeSanitize, markdownSchema],
  [
    harden,
    {
      allowedImagePrefixes: ["*"],
      allowedLinkPrefixes: ["*"],
      allowedProtocols: ["http", "https", "mailto"],
      allowDataImages: false,
    },
  ],
];

type HastText = { type: "text"; value: string };
type HastElement = {
  type: "element";
  tagName: string;
  properties: Record<string, unknown>;
  children: HastChild[];
};
type HastChild = HastText | HastElement | { type: "comment"; value: string };
type HastRoot = { type: "root"; children: (HastChild | { type: "doctype" })[] };

// Text under these renders verbatim (code blocks, diagrams, math): never wrap it.
const fadeInSkipTags: Record<string, true> = {
  annotation: true,
  code: true,
  math: true,
  pre: true,
  svg: true,
};

/**
 * Newly revealed text only ever lands at the end of the block being streamed,
 * so only its last FADE_IN_TAIL..FADE_IN_TAIL+FADE_IN_STRIDE units get spans
 * and each frame re-renders a bounded number of them. The boundary advances in
 * strides so existing spans keep their positional React keys between most frames.
 */
const FADE_IN_TAIL = 512;
const FADE_IN_STRIDE = 256;

function fadeInTextLength(element: HastElement): number {
  if (Object.hasOwn(fadeInSkipTags, element.tagName)) return 0;
  let length = 0;
  for (const child of element.children) {
    if (child.type === "text") length += child.value.length;
    else if (child.type === "element") length += fadeInTextLength(child);
  }
  return length;
}

type FadeInCursor = { offset: number; start: number };

function fadeInElement(element: HastElement, cursor: FadeInCursor) {
  if (Object.hasOwn(fadeInSkipTags, element.tagName)) return;
  let children: HastChild[] | undefined;
  for (let index = 0; index < element.children.length; index += 1) {
    const child = element.children[index];
    if (child.type === "element") fadeInElement(child, cursor);
    if (child.type !== "text") {
      children?.push(child);
      continue;
    }
    let position = cursor.offset;
    cursor.offset += child.value.length;
    if (cursor.offset <= cursor.start) {
      children?.push(child);
      continue;
    }
    children ??= element.children.slice(0, index);
    let plain = "";
    for (const grapheme of graphemes(child.value)) {
      const shownEarlier = position < cursor.start;
      position += grapheme.length;
      if (shownEarlier || !grapheme.trim()) {
        plain += grapheme;
        continue;
      }
      if (plain) {
        children.push({ type: "text", value: plain });
        plain = "";
      }
      children.push({
        type: "element",
        tagName: "span",
        properties: { "data-sd-animate": true },
        children: [{ type: "text", value: grapheme }],
      });
    }
    if (plain) children.push({ type: "text", value: plain });
  }
  if (children) element.children = children;
}

/**
 * Wraps each visible grapheme near the end of a block in a `[data-sd-animate]`
 * span, which `streamdown/styles.css` fades in over 150ms when React mounts it.
 * It runs after sanitize and harden and only adds attribute-fixed spans around
 * existing text. Unlike streamdown's `animated` option, markup for already-shown
 * text does not change between renders (streamdown rewrites it to a 0ms
 * duration, which cuts the fade off when text grows every frame) and graphemes
 * stay whole, so React keeps those nodes and only newly revealed characters fade.
 */
function rehypeFadeInText() {
  return (tree: HastRoot) => {
    let length = 0;
    for (const child of tree.children)
      if (child.type === "element") length += fadeInTextLength(child);
    const cursor: FadeInCursor = {
      offset: 0,
      start: Math.max(
        0,
        Math.floor((length - FADE_IN_TAIL) / FADE_IN_STRIDE) * FADE_IN_STRIDE,
      ),
    };
    for (const child of tree.children)
      if (child.type === "element") fadeInElement(child, cursor);
  };
}
const assistantFadeInRehypePlugins: NonNullable<
  StreamdownProps["rehypePlugins"]
> = [...assistantRehypePlugins, rehypeFadeInText];

export type SafeStreamdownProps = StreamdownProps & {
  preserveSoftBreaks?: boolean;
  assistant?: boolean;
  /** With `assistant`, fades in newly rendered characters; enable only while text is being revealed. */
  fadeInText?: boolean;
};

export function SafeStreamdown({
  allowElement,
  assistant = false,
  components,
  disallowedElements,
  fadeInText = false,
  preserveSoftBreaks = false,
  rehypePlugins,
  remarkPlugins,
  ...props
}: SafeStreamdownProps) {
  const safeComponents = useMemo(
    () => ({ ...components, ...blockedComponents }),
    [components],
  );
  const safeDisallowedElements = useMemo(
    () => [...new Set([...(disallowedElements ?? []), ...BLOCKED_HTML])],
    [disallowedElements],
  );
  const safeAllowElement = useCallback<
    NonNullable<StreamdownProps["allowElement"]>
  >(
    (element, index, parent) => {
      if (Object.hasOwn(blockedTags, element.tagName.toLowerCase()))
        return false;
      return allowElement?.(element, index, parent) ?? true;
    },
    [allowElement],
  );
  const effectiveRemarkPlugins = useMemo(() => {
    if (!remarkPlugins)
      return preserveSoftBreaks ? softBreakPlugins : markdownRemarkPlugins;
    return preserveSoftBreaks
      ? [...remarkPlugins, remarkCjkAutolinkLiteral, remarkBreaks]
      : [...remarkPlugins, remarkCjkAutolinkLiteral];
  }, [preserveSoftBreaks, remarkPlugins]);

  return (
    <Streamdown
      {...props}
      allowElement={safeAllowElement}
      components={safeComponents}
      disallowedElements={safeDisallowedElements}
      rehypePlugins={
        assistant
          ? fadeInText
            ? assistantFadeInRehypePlugins
            : assistantRehypePlugins
          : rehypePlugins
      }
      remarkPlugins={effectiveRemarkPlugins}
    />
  );
}
