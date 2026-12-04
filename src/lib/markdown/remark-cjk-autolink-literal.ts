/**
 * GFM autolink literals (`https://…`, `www.…`) only end at whitespace, so in
 * CJK prose the link swallows the full-width punctuation and text after it:
 * `**https://example.com**，后面` became one link to `example.com**，后面`
 * (left unbalanced `**`, and a host that fails to parse renders as
 * `[blocked]`). These constructs mirror `micromark-extension-gfm-autolink-literal`
 * but also end the link at CJK and full-width punctuation, treating it like
 * whitespace when trimming trailing punctuation. Registered after `remark-gfm`,
 * they run before its constructs and emit the same tokens, so the GFM
 * mdast handlers build the links. URL characters that are not punctuation,
 * such as `/路径?q=中文`, stay inside the link.
 */

type Code = number | null;
type State = (code: Code) => State | undefined;
type Effects = {
  attempt(construct: Construct, ok: State, nok?: State): State;
  check(construct: Construct, ok: State, nok?: State): State;
  consume(code: Code): undefined;
  enter(type: string): unknown;
  exit(type: string): unknown;
};
type TokenizeContext = {
  events: [
    string,
    {
      type: string;
      _balanced?: boolean;
      _gfmAutolinkLiteralWalkedInto?: boolean;
    },
    unknown,
  ][];
  previous: Code;
};
type Tokenizer = (
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
) => State;
type Construct = {
  name?: string;
  partial?: boolean;
  previous?: (this: TokenizeContext, code: Code) => boolean;
  tokenize: Tokenizer;
};

type MarkdownExtensionList = unknown[];
type ProcessorData = {
  fromMarkdownExtensions?: MarkdownExtensionList;
  micromarkExtensions?: MarkdownExtensionList;
};

type MdastNode = {
  children?: MdastNode[];
  position?: unknown;
  type: string;
  url?: string;
  value?: string;
};

// Punctuation and symbols from General Punctuation quotes/ellipsis, CJK
// Symbols and Punctuation, CJK vertical/compatibility/small forms, and
// full-width/half-width forms. Dashes and middle dots stay URL characters
// (`Michelson–Morley`, `列夫·托尔斯泰`, `レオナルド・ダ・ヴィンチ`).
const CJK_PUNCTUATION =
  /(?=[\p{P}\p{S}])[\u2018-\u201f\u2026\u3001-\u303f\ufe10-\ufe1f\ufe30-\ufe6f\uff01-\uff64]/u;
const CJK_PUNCTUATION_GLOBAL = new RegExp(CJK_PUNCTUATION.source, "gu");

function asciiAlpha(code: Code): boolean {
  return (
    code !== null && ((code >= 65 && code <= 90) || (code >= 97 && code <= 122))
  );
}

function asciiAlphanumeric(code: Code): boolean {
  return code !== null && ((code >= 48 && code <= 57) || asciiAlpha(code));
}

function markdownLineEndingOrSpace(code: Code): boolean {
  return code !== null && (code < 0 || code === 32);
}

function unicodeWhitespace(code: Code): boolean {
  return code !== null && code > -1 && /\s/.test(String.fromCharCode(code));
}

function unicodePunctuation(code: Code): boolean {
  return code !== null && code > -1 && /\p{P}/u.test(String.fromCharCode(code));
}

function linkEnd(code: Code): boolean {
  return (
    code === null ||
    markdownLineEndingOrSpace(code) ||
    unicodeWhitespace(code) ||
    (code >= 0x2018 && CJK_PUNCTUATION.test(String.fromCharCode(code)))
  );
}

function gfmAtext(code: Code): boolean {
  return (
    code === 43 ||
    code === 45 ||
    code === 46 ||
    code === 95 ||
    asciiAlphanumeric(code)
  );
}

function previousWww(code: Code): boolean {
  return (
    code === null ||
    code === 40 ||
    code === 42 ||
    code === 95 ||
    code === 91 ||
    code === 93 ||
    code === 126 ||
    markdownLineEndingOrSpace(code)
  );
}

function previousProtocol(code: Code): boolean {
  return !asciiAlpha(code);
}

/** Same bookkeeping (and token marker) as the GFM extension, so both share it. */
function previousUnbalanced(events: TokenizeContext["events"]): boolean {
  let index = events.length;
  let result = false;
  while (index--) {
    const token = events[index][1];
    if (
      (token.type === "labelLink" || token.type === "labelImage") &&
      !token._balanced
    ) {
      result = true;
      break;
    }
    if (token._gfmAutolinkLiteralWalkedInto) break;
  }
  if (events.length > 0 && !result) {
    events[events.length - 1][1]._gfmAutolinkLiteralWalkedInto = true;
  }
  return result;
}

const wwwPrefix: Construct = { partial: true, tokenize: tokenizeWwwPrefix };
const domain: Construct = { partial: true, tokenize: tokenizeDomain };
const path: Construct = { partial: true, tokenize: tokenizePath };
const trail: Construct = { partial: true, tokenize: tokenizeTrail };
const email: Construct = { partial: true, tokenize: tokenizeEmail };
const emailDomainDotTrail: Construct = {
  partial: true,
  tokenize: tokenizeEmailDomainDotTrail,
};
const wwwAutolink: Construct = {
  name: "wwwAutolink",
  previous: previousWww,
  tokenize: tokenizeWwwAutolink,
};
const protocolAutolink: Construct = {
  name: "protocolAutolink",
  previous: previousProtocol,
  tokenize: tokenizeProtocolAutolink,
};

const cjkAutolinkLiteral = {
  text: {
    72: protocolAutolink,
    87: wwwAutolink,
    104: protocolAutolink,
    119: wwwAutolink,
  },
};

function tokenizeWwwAutolink(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  const self = this;
  return wwwStart;

  function wwwStart(code: Code): State | undefined {
    if (
      (code !== 87 && code !== 119) ||
      !previousWww(self.previous) ||
      previousUnbalanced(self.events)
    ) {
      return nok(code);
    }
    // GFM tries its email literal first at `w`, unless after `_` (email
    // atext); leave `www.a@b.com` to it.
    if (self.previous !== 95) {
      return effects.check(email, nok, wwwLink)(code);
    }
    return wwwLink(code);
  }

  function wwwLink(code: Code): State | undefined {
    effects.enter("literalAutolink");
    effects.enter("literalAutolinkWww");
    return effects.check(
      wwwPrefix,
      effects.attempt(domain, effects.attempt(path, wwwAfter), nok),
      nok,
    )(code);
  }

  function wwwAfter(code: Code): State | undefined {
    effects.exit("literalAutolinkWww");
    effects.exit("literalAutolink");
    return ok(code);
  }
}

function tokenizeProtocolAutolink(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  const self = this;
  let buffer = "";
  let seen = false;
  return protocolStart;

  function protocolStart(code: Code): State | undefined {
    if (
      (code === 72 || code === 104) &&
      previousProtocol(self.previous) &&
      !previousUnbalanced(self.events)
    ) {
      effects.enter("literalAutolink");
      effects.enter("literalAutolinkHttp");
      buffer += String.fromCodePoint(code);
      effects.consume(code);
      return protocolPrefixInside;
    }
    return nok(code);
  }

  function protocolPrefixInside(code: Code): State | undefined {
    if (asciiAlpha(code) && buffer.length < 5) {
      buffer += String.fromCodePoint(code as number);
      effects.consume(code);
      return protocolPrefixInside;
    }
    if (code === 58) {
      const protocol = buffer.toLowerCase();
      if (protocol === "http" || protocol === "https") {
        effects.consume(code);
        return protocolSlashesInside;
      }
    }
    return nok(code);
  }

  function protocolSlashesInside(code: Code): State | undefined {
    if (code === 47) {
      effects.consume(code);
      if (seen) return afterProtocol;
      seen = true;
      return protocolSlashesInside;
    }
    return nok(code);
  }

  function afterProtocol(code: Code): State | undefined {
    return code === null ||
      code < 33 ||
      code === 127 ||
      unicodeWhitespace(code) ||
      unicodePunctuation(code)
      ? nok(code)
      : effects.attempt(
          domain,
          effects.attempt(path, protocolAfter),
          nok,
        )(code);
  }

  function protocolAfter(code: Code): State | undefined {
    effects.exit("literalAutolinkHttp");
    effects.exit("literalAutolink");
    return ok(code);
  }
}

function tokenizeWwwPrefix(effects: Effects, ok: State, nok: State): State {
  let size = 0;
  return wwwPrefixInside;

  function wwwPrefixInside(code: Code): State | undefined {
    if ((code === 87 || code === 119) && size < 3) {
      size++;
      effects.consume(code);
      return wwwPrefixInside;
    }
    if (code === 46 && size === 3) {
      effects.consume(code);
      return wwwPrefixAfter;
    }
    return nok(code);
  }

  function wwwPrefixAfter(code: Code): State | undefined {
    return code === null ? nok(code) : ok(code);
  }
}

function tokenizeDomain(effects: Effects, ok: State, nok: State): State {
  let underscoreInLastSegment = false;
  let underscoreInLastLastSegment = false;
  let seen = false;
  return domainInside;

  function domainInside(code: Code): State | undefined {
    if (code === 46 || code === 95) {
      return effects.check(trail, domainAfter, domainAtPunctuation)(code);
    }
    if (
      code === null ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code) ||
      (code !== 45 && unicodePunctuation(code))
    ) {
      return domainAfter(code);
    }
    seen = true;
    effects.consume(code);
    return domainInside;
  }

  function domainAtPunctuation(code: Code): State | undefined {
    if (code === 95) {
      underscoreInLastSegment = true;
    } else {
      underscoreInLastLastSegment = underscoreInLastSegment;
      underscoreInLastSegment = false;
    }
    effects.consume(code);
    return domainInside;
  }

  function domainAfter(code: Code): State | undefined {
    if (underscoreInLastLastSegment || underscoreInLastSegment || !seen) {
      return nok(code);
    }
    return ok(code);
  }
}

function tokenizePath(effects: Effects, ok: State): State {
  let sizeOpen = 0;
  let sizeClose = 0;
  return pathInside;

  function pathInside(code: Code): State | undefined {
    if (code === 40) {
      sizeOpen++;
      effects.consume(code);
      return pathInside;
    }
    if (code === 41 && sizeClose < sizeOpen) {
      return pathAtPunctuation(code);
    }
    if (
      code === 33 ||
      code === 34 ||
      code === 38 ||
      code === 39 ||
      code === 41 ||
      code === 42 ||
      code === 44 ||
      code === 46 ||
      code === 58 ||
      code === 59 ||
      code === 60 ||
      code === 63 ||
      code === 93 ||
      code === 95 ||
      code === 126
    ) {
      return effects.check(trail, ok, pathAtPunctuation)(code);
    }
    if (linkEnd(code)) return ok(code);
    effects.consume(code);
    return pathInside;
  }

  function pathAtPunctuation(code: Code): State | undefined {
    if (code === 41) sizeClose++;
    effects.consume(code);
    return pathInside;
  }
}

/** `ok` when the punctuation run here, then an end, is outside the link. */
function tokenizeTrail(effects: Effects, ok: State, nok: State): State {
  return trailInside;

  function trailInside(code: Code): State | undefined {
    if (
      code === 33 ||
      code === 34 ||
      code === 39 ||
      code === 41 ||
      code === 42 ||
      code === 44 ||
      code === 46 ||
      code === 58 ||
      code === 59 ||
      code === 63 ||
      code === 95 ||
      code === 126
    ) {
      effects.consume(code);
      return trailInside;
    }
    if (code === 38) {
      effects.consume(code);
      return trailCharacterReferenceStart;
    }
    if (code === 93) {
      effects.consume(code);
      return trailBracketAfter;
    }
    if (code === 60 || linkEnd(code)) return ok(code);
    return nok(code);
  }

  function trailBracketAfter(code: Code): State | undefined {
    if (
      code === null ||
      code === 40 ||
      code === 91 ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code)
    ) {
      return ok(code);
    }
    return trailInside(code);
  }

  function trailCharacterReferenceStart(code: Code): State | undefined {
    return asciiAlpha(code) ? trailCharacterReferenceInside(code) : nok(code);
  }

  function trailCharacterReferenceInside(code: Code): State | undefined {
    if (code === 59) {
      effects.consume(code);
      return trailInside;
    }
    if (asciiAlpha(code)) {
      effects.consume(code);
      return trailCharacterReferenceInside;
    }
    return nok(code);
  }
}

/** Whether GFM's email literal would match here (atext `@` dotted domain ending in a letter). */
function tokenizeEmail(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  const self = this;
  let dot = false;
  let data = false;
  return start;

  function start(code: Code): State | undefined {
    effects.enter("literalAutolinkEmail");
    return atext(code);
  }

  function atext(code: Code): State | undefined {
    if (gfmAtext(code)) {
      effects.consume(code);
      return atext;
    }
    if (code === 64) {
      effects.consume(code);
      return emailDomain;
    }
    return nok(code);
  }

  function emailDomain(code: Code): State | undefined {
    if (code === 46) {
      return effects.check(
        emailDomainDotTrail,
        emailDomainAfter,
        emailDomainDot,
      )(code);
    }
    if (code === 45 || code === 95 || asciiAlphanumeric(code)) {
      data = true;
      effects.consume(code);
      return emailDomain;
    }
    return emailDomainAfter(code);
  }

  function emailDomainDot(code: Code): State | undefined {
    effects.consume(code);
    dot = true;
    return emailDomain;
  }

  function emailDomainAfter(code: Code): State | undefined {
    if (!data || !dot || !asciiAlpha(self.previous)) return nok(code);
    effects.exit("literalAutolinkEmail");
    return ok(code);
  }
}

function tokenizeEmailDomainDotTrail(
  effects: Effects,
  ok: State,
  nok: State,
): State {
  return start;

  function start(code: Code): State | undefined {
    effects.consume(code);
    return after;
  }

  function after(code: Code): State | undefined {
    return asciiAlphanumeric(code) ? nok(code) : ok(code);
  }
}

function hasGfmAutolinkHandlers(extensions: unknown): boolean {
  if (Array.isArray(extensions)) return extensions.some(hasGfmAutolinkHandlers);
  const enter = (extensions as { enter?: Record<string, unknown> } | null)
    ?.enter;
  return Boolean(enter && Object.hasOwn(enter, "literalAutolinkHttp"));
}

/**
 * `remark-gfm`'s mdast transform also links `http(s)://` and `www.` text the
 * tokenizer skipped (after an unbalanced `[`); its links carry no position.
 * Ends those at CJK punctuation too, trimming trailing punctuation as GFM does.
 */
function splitTransformedLinks(parent: MdastNode) {
  const children = parent.children;
  if (!children) return;
  for (let index = 0; index < children.length; index++) {
    const node = children[index];
    if (node.type !== "link") {
      splitTransformedLinks(node);
      continue;
    }
    if (node.position) continue;
    const label = node.children?.length === 1 ? node.children[0] : undefined;
    if (label?.type !== "text" || label.value === undefined) continue;
    const text = label.value;
    const prefix = node.url === text ? "" : "http://";
    if (prefix && node.url !== prefix + text) continue;
    CJK_PUNCTUATION_GLOBAL.lastIndex = 0;
    const cut = CJK_PUNCTUATION_GLOBAL.exec(text)?.index;
    if (cut === undefined) continue;
    const href = trimTrail(text.slice(0, cut));
    label.value = href;
    node.url = prefix + href;
    children.splice(index + 1, 0, {
      type: "text",
      value: text.slice(href.length),
    });
    index++;
  }
}

/** `mdast-util-gfm-autolink-literal`'s trailing-punctuation split, keeping balanced `)`. */
function trimTrail(url: string): string {
  const match = /[!"&'),.:;<>?\]}]+$/.exec(url);
  if (!match) return url;
  let head = url.slice(0, match.index);
  let rest = match[0];
  const opening = head.split("(").length - 1;
  let closing = head.split(")").length - 1;
  let paren = rest.indexOf(")");
  while (paren !== -1 && opening > closing) {
    head += rest.slice(0, paren + 1);
    rest = rest.slice(paren + 1);
    paren = rest.indexOf(")");
    closing++;
  }
  return head;
}

/**
 * Use after `remark-gfm`. Without GFM's autolink handlers registered the
 * tokens would have no mdast mapping, so the plugin then does nothing.
 */
export function remarkCjkAutolinkLiteral(this: { data(): object }) {
  const data = this.data() as ProcessorData;
  if (!hasGfmAutolinkHandlers(data.fromMarkdownExtensions)) return;
  data.micromarkExtensions = [
    ...(data.micromarkExtensions ?? []),
    cjkAutolinkLiteral,
  ];
  return splitTransformedLinks;
}
