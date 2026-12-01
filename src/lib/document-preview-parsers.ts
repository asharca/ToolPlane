import { mimeTypeForFilename } from "./file-preview";

const MAX_ARCHIVE_ENTRIES = 600;
const MAX_UNCOMPRESSED_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_SINGLE_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_EMBEDDED_MEDIA_BYTES = 8 * 1024 * 1024;
const MAX_SHEET_ROWS = 1000;
const MAX_SHEET_COLUMNS = 50;

export type RichTextRun = {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  code?: boolean;
  href?: string;
};

export type RichDocumentListItem = {
  level: number;
  runs: RichTextRun[];
};

export type RichDocumentTableCell = {
  runs: RichTextRun[];
  colSpan?: number;
  header?: boolean;
};

export type RichDocumentBlock =
  | { kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; runs: RichTextRun[] }
  | {
      kind: "paragraph";
      runs: RichTextRun[];
      align?: "left" | "center" | "right";
    }
  | { kind: "list"; ordered: boolean; items: RichDocumentListItem[] }
  | { kind: "quote"; runs: RichTextRun[] }
  | { kind: "code"; code: string }
  | { kind: "table"; rows: RichDocumentTableCell[][] }
  | { kind: "image"; mediaKey: string; alt?: string }
  | { kind: "hr" };

export type EmbeddedMediaBlob = {
  mimeType: string;
  bytes: Uint8Array<ArrayBuffer>;
};

export type ParsedRichDocument = {
  blocks: RichDocumentBlock[];
  media: Map<string, EmbeddedMediaBlob>;
  plainText: string;
  wordCount: number;
};

export type SpreadsheetSheetPreview = {
  name: string;
  rows: string[][];
  truncatedRows: boolean;
  truncatedColumns: boolean;
};

export type ParsedSpreadsheet = {
  sheets: SpreadsheetSheetPreview[];
};

export type SlidePreview = {
  index: number;
  title: string;
  blocks: RichDocumentBlock[];
  notes?: string;
};

export type ParsedPresentation = {
  slides: SlidePreview[];
  media: Map<string, EmbeddedMediaBlob>;
  plainText: string;
};

export type NotebookCellOutput =
  | { kind: "text"; text: string; isError?: boolean }
  | { kind: "markdown"; text: string }
  | { kind: "image"; mimeType: string; base64: string };

export type NotebookCellPreview = {
  id: string;
  cellType: "markdown" | "code" | "raw";
  source: string;
  executionCount?: number | null;
  outputs: NotebookCellOutput[];
};

export type ParsedNotebook = {
  language: string;
  cells: NotebookCellPreview[];
  rawJson: string;
};

export type StructuredRecordField = {
  label: string;
  value: string;
};

export type ParsedStructuredFile =
  | {
      variant: "table";
      sheet: SpreadsheetSheetPreview;
      rawText: string;
    }
  | {
      variant: "cards";
      title?: string;
      cards: Array<{
        heading: string;
        fields: StructuredRecordField[];
        body?: string;
      }>;
      rawText: string;
    };

// ============================================================================
// Safe bounded ZIP reader (OOXML .docx/.xlsx/.pptx & OpenDocument .odt/.ods/.odp)
// ============================================================================

type ZipEntryMeta = {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
};

async function inflateRawBounded(
  compressed: Uint8Array<ArrayBuffer>,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("DecompressionStream unavailable");
  }
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(compressed);
      controller.close();
    },
  });
  const stream = source.pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error("Compressed entry exceeds safety limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function readZipArchiveEntries(
  buffer: ArrayBuffer,
): Promise<Map<string, Uint8Array<ArrayBuffer>>> {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (bytes.byteLength < 22) throw new Error("Invalid container");

  // Locate End of Central Directory (EOCD) signature 0x06054b50 within last 65KB
  const minEocdOffset = Math.max(0, bytes.byteLength - 65_557);
  let eocdOffset = -1;
  for (let pos = bytes.byteLength - 22; pos >= minEocdOffset; pos -= 1) {
    if (view.getUint32(pos, true) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("Central directory not found");

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirSize = view.getUint32(eocdOffset + 12, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);
  if (
    totalEntries > MAX_ARCHIVE_ENTRIES ||
    centralDirOffset + centralDirSize > bytes.byteLength
  ) {
    throw new Error("Container exceeds entry limits");
  }

  const decoder = new TextDecoder("utf-8");
  const metas: ZipEntryMeta[] = [];
  let ptr = centralDirOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (ptr + 46 > bytes.byteLength) break;
    if (view.getUint32(ptr, true) !== 0x02014b50) {
      throw new Error("Corrupt central directory entry");
    }
    const compressionMethod = view.getUint16(ptr + 10, true);
    const compressedSize = view.getUint32(ptr + 20, true);
    const uncompressedSize = view.getUint32(ptr + 24, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localHeaderOffset = view.getUint32(ptr + 42, true);
    const nameEnd = ptr + 46 + nameLen;
    if (nameEnd > bytes.byteLength) break;
    const rawName = decoder.decode(bytes.subarray(ptr + 46, nameEnd));
    const normalized = rawName.replace(/^\/+/, "");
    if (
      normalized &&
      !normalized.endsWith("/") &&
      !normalized.split("/").includes("..")
    ) {
      metas.push({
        name: normalized,
        compressionMethod,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
    }
    ptr = nameEnd + extraLen + commentLen;
  }

  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  let unpackedTotal = 0;
  for (const meta of metas) {
    if (
      meta.uncompressedSize > MAX_SINGLE_ENTRY_BYTES ||
      meta.localHeaderOffset + 30 > bytes.byteLength
    ) {
      continue;
    }
    const lhOffset = meta.localHeaderOffset;
    if (view.getUint32(lhOffset, true) !== 0x04034b50) continue;
    const lhNameLen = view.getUint16(lhOffset + 26, true);
    const lhExtraLen = view.getUint16(lhOffset + 28, true);
    const dataStart = lhOffset + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + meta.compressedSize;
    if (dataEnd > bytes.byteLength) continue;

    const sliceBuffer = buffer.slice(dataStart, dataEnd);
    const compressed = new Uint8Array(sliceBuffer);
    let content: Uint8Array<ArrayBuffer>;
    if (meta.compressionMethod === 0) {
      content = compressed;
    } else if (meta.compressionMethod === 8) {
      const remaining = MAX_UNCOMPRESSED_TOTAL_BYTES - unpackedTotal;
      if (remaining <= 0) break;
      content = await inflateRawBounded(
        compressed,
        Math.min(MAX_SINGLE_ENTRY_BYTES, remaining),
      );
    } else {
      continue;
    }
    unpackedTotal += content.byteLength;
    if (unpackedTotal > MAX_UNCOMPRESSED_TOTAL_BYTES) {
      throw new Error("Container uncompressed size limit exceeded");
    }
    files.set(meta.name, content);
  }
  return files;
}

const utf8 = new TextDecoder("utf-8");

function parseXml(xmlText: string): Document {
  const parser = new DOMParser();
  return parser.parseFromString(xmlText, "application/xml");
}

function localTag(node: Element): string {
  return node.localName || node.tagName.replace(/^.*:/, "");
}

function childElements(parent: Element | Document, tag?: string): Element[] {
  const result: Element[] = [];
  const children = parent.children;
  for (let idx = 0; idx < children.length; idx += 1) {
    const el = children[idx];
    if (el && (!tag || localTag(el) === tag)) result.push(el);
  }
  return result;
}

function findFirstChild(
  parent: Element | Document,
  tag: string,
): Element | null {
  return childElements(parent, tag)[0] ?? null;
}

function attrByLocal(el: Element, localName: string): string | null {
  for (let idx = 0; idx < el.attributes.length; idx += 1) {
    const attr = el.attributes[idx];
    if (
      attr &&
      (attr.localName === localName ||
        attr.name === localName ||
        attr.name.endsWith(`:${localName}`))
    ) {
      return attr.value;
    }
  }
  return null;
}

function safeExternalUrl(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (/^(?:https?:\/\/|mailto:)/i.test(trimmed)) return trimmed;
  return undefined;
}

function resolveZipTarget(baseDir: string, target: string): string {
  if (target.startsWith("/")) return target.replace(/^\/+/, "");
  const parts = [...(baseDir ? baseDir.split("/") : []), ...target.split("/")];
  const resolved: string[] = [];
  for (const seg of parts) {
    if (!seg || seg === ".") continue;
    if (seg === "..") resolved.pop();
    else resolved.push(seg);
  }
  return resolved.join("/");
}

function parseOoxmlRelationships(
  entries: Map<string, Uint8Array<ArrayBuffer>>,
  relsPath: string,
  baseDir: string,
): Map<string, { target: string; external: boolean }> {
  const map = new Map<string, { target: string; external: boolean }>();
  const raw = entries.get(relsPath);
  if (!raw) return map;
  const doc = parseXml(utf8.decode(raw));
  const root = doc.documentElement;
  if (!root) return map;
  for (const rel of childElements(root, "Relationship")) {
    const id = rel.getAttribute("Id");
    const target = rel.getAttribute("Target");
    if (!id || !target) continue;
    const external = rel.getAttribute("TargetMode") === "External";
    map.set(id, {
      target: external ? target : resolveZipTarget(baseDir, target),
      external,
    });
  }
  return map;
}

function countWords(text: string): number {
  const cjk = (text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? [])
    .length;
  const latin = text
    .replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  return cjk + latin;
}

function runsToText(runs: readonly RichTextRun[]): string {
  return runs.map((run) => run.text).join("");
}

function blocksToPlainText(blocks: readonly RichDocumentBlock[]): string {
  const lines: string[] = [];
  for (const block of blocks) {
    switch (block.kind) {
      case "heading":
      case "paragraph":
      case "quote": {
        const text = runsToText(block.runs).trim();
        if (text) lines.push(text);
        break;
      }
      case "list":
        for (const [idx, item] of block.items.entries()) {
          const prefix = block.ordered ? `${idx + 1}. ` : "• ";
          lines.push(
            `${"  ".repeat(item.level)}${prefix}${runsToText(item.runs)}`,
          );
        }
        break;
      case "code":
        if (block.code.trim()) lines.push(block.code);
        break;
      case "table":
        for (const row of block.rows) {
          lines.push(
            row.map((cell) => runsToText(cell.runs).trim()).join("\t"),
          );
        }
        break;
      default:
        break;
    }
  }
  return lines.join("\n\n");
}

// ============================================================================
// 1. DOCX / ODT / RTF Document Parsers
// ============================================================================

function parseDocxNumbering(
  entries: Map<string, Uint8Array<ArrayBuffer>>,
): Set<string> {
  const orderedNumIds = new Set<string>();
  const raw = entries.get("word/numbering.xml");
  if (!raw) return orderedNumIds;
  const doc = parseXml(utf8.decode(raw));
  const root = doc.documentElement;
  if (!root) return orderedNumIds;
  const orderedAbstractIds = new Set<string>();
  for (const abs of childElements(root, "abstractNum")) {
    const absId = attrByLocal(abs, "abstractNumId");
    if (!absId) continue;
    const lvl0 = childElements(abs, "lvl")[0];
    const numFmt = lvl0 ? findFirstChild(lvl0, "numFmt") : null;
    const fmtVal = numFmt ? attrByLocal(numFmt, "val") : null;
    if (fmtVal && fmtVal !== "bullet" && fmtVal !== "none") {
      orderedAbstractIds.add(absId);
    }
  }
  for (const num of childElements(root, "num")) {
    const numId = attrByLocal(num, "numId");
    const absRef = findFirstChild(num, "abstractNumId");
    const absId = absRef ? attrByLocal(absRef, "val") : null;
    if (numId && absId && orderedAbstractIds.has(absId)) {
      orderedNumIds.add(numId);
    }
  }
  return orderedNumIds;
}

function parseDocxStyleHeadings(
  entries: Map<string, Uint8Array<ArrayBuffer>>,
): Map<string, 1 | 2 | 3 | 4 | 5 | 6> {
  const map = new Map<string, 1 | 2 | 3 | 4 | 5 | 6>();
  const raw = entries.get("word/styles.xml");
  if (!raw) return map;
  const doc = parseXml(utf8.decode(raw));
  const root = doc.documentElement;
  if (!root) return map;
  for (const style of childElements(root, "style")) {
    const styleId = attrByLocal(style, "styleId");
    if (!styleId) continue;
    const nameEl = findFirstChild(style, "name");
    const nameVal = (nameEl ? attrByLocal(nameEl, "val") : "") ?? styleId;
    const match = /^(?:heading|标题)\s*([1-6])$/i.exec(nameVal.trim());
    if (match) {
      map.set(styleId, Number(match[1]) as 1 | 2 | 3 | 4 | 5 | 6);
      continue;
    }
    if (/^title$/i.test(nameVal.trim())) {
      map.set(styleId, 1);
      continue;
    }
    if (/^subtitle$/i.test(nameVal.trim())) {
      map.set(styleId, 2);
      continue;
    }
    const pPr = findFirstChild(style, "pPr");
    const outline = pPr ? findFirstChild(pPr, "outlineLvl") : null;
    const lvl = outline ? Number(attrByLocal(outline, "val")) : Number.NaN;
    if (Number.isInteger(lvl) && lvl >= 0 && lvl <= 5) {
      map.set(styleId, (lvl + 1) as 1 | 2 | 3 | 4 | 5 | 6);
    }
  }
  return map;
}

export async function parseDocxPreview(
  buffer: ArrayBuffer,
): Promise<ParsedRichDocument> {
  const entries = await readZipArchiveEntries(buffer);
  const docBytes = entries.get("word/document.xml");
  if (!docBytes) throw new Error("Missing word/document.xml");

  const rels = parseOoxmlRelationships(
    entries,
    "word/_rels/document.xml.rels",
    "word",
  );
  const orderedNumIds = parseDocxNumbering(entries);
  const styleHeadings = parseDocxStyleHeadings(entries);
  const media = new Map<string, EmbeddedMediaBlob>();

  const registerMedia = (rId: string | null): string | null => {
    if (!rId) return null;
    const rel = rels.get(rId);
    if (!rel || rel.external) return null;
    const mediaBytes = entries.get(rel.target);
    if (!mediaBytes || mediaBytes.byteLength > MAX_EMBEDDED_MEDIA_BYTES)
      return null;
    const mime = mimeTypeForFilename(rel.target);
    if (!mime.startsWith("image/")) return null;
    if (!media.has(rel.target)) {
      media.set(rel.target, { mimeType: mime, bytes: mediaBytes });
    }
    return rel.target;
  };

  const extractRun = (
    rEl: Element,
    href?: string,
  ): { runs: RichTextRun[]; images: string[] } => {
    const rPr = findFirstChild(rEl, "rPr");
    const bold = Boolean(
      rPr &&
        (findFirstChild(rPr, "b") || findFirstChild(rPr, "bCs")) &&
        attrByLocal(findFirstChild(rPr, "b") ?? rPr, "val") !== "0" &&
        attrByLocal(findFirstChild(rPr, "b") ?? rPr, "val") !== "false",
    );
    const iEl = rPr ? findFirstChild(rPr, "i") : null;
    const italic = Boolean(iEl && attrByLocal(iEl, "val") !== "0");
    const uEl = rPr ? findFirstChild(rPr, "u") : null;
    const underline = Boolean(uEl && attrByLocal(uEl, "val") !== "none");
    const strike = Boolean(rPr && findFirstChild(rPr, "strike"));
    const rFonts = rPr ? findFirstChild(rPr, "rFonts") : null;
    const asciiFont = rFonts ? (attrByLocal(rFonts, "ascii") ?? "") : "";
    const code = /consolas|courier|menlo|monaco|mono/i.test(asciiFont);

    const images: string[] = [];
    let text = "";
    for (const child of childElements(rEl)) {
      const tag = localTag(child);
      if (tag === "t" || tag === "delText") {
        text += child.textContent ?? "";
      } else if (tag === "tab") {
        text += "\t";
      } else if (tag === "br" || tag === "cr") {
        text += "\n";
      } else if (tag === "drawing" || tag === "pict") {
        const blips = child.getElementsByTagName("*");
        for (let idx = 0; idx < blips.length; idx += 1) {
          const node = blips[idx];
          if (!node) continue;
          if (localTag(node) === "blip") {
            const key = registerMedia(attrByLocal(node, "embed"));
            if (key) images.push(key);
          } else if (localTag(node) === "imagedata") {
            const key = registerMedia(attrByLocal(node, "id"));
            if (key) images.push(key);
          }
        }
      }
    }

    const runs: RichTextRun[] = text
      ? [
          {
            text,
            ...(bold ? { bold: true } : {}),
            ...(italic ? { italic: true } : {}),
            ...(underline ? { underline: true } : {}),
            ...(strike ? { strike: true } : {}),
            ...(code ? { code: true } : {}),
            ...(href ? { href } : {}),
          },
        ]
      : [];
    return { runs, images };
  };

  const extractParagraphContent = (pEl: Element) => {
    const runs: RichTextRun[] = [];
    const images: string[] = [];
    for (const child of childElements(pEl)) {
      const tag = localTag(child);
      if (tag === "r") {
        const extracted = extractRun(child);
        runs.push(...extracted.runs);
        images.push(...extracted.images);
      } else if (tag === "hyperlink") {
        const rId = attrByLocal(child, "id");
        const rel = rId ? rels.get(rId) : undefined;
        const href = rel?.external ? safeExternalUrl(rel.target) : undefined;
        for (const rChild of childElements(child, "r")) {
          const extracted = extractRun(rChild, href);
          runs.push(...extracted.runs);
          images.push(...extracted.images);
        }
      }
    }
    return { runs, images };
  };

  const xml = parseXml(utf8.decode(docBytes));
  const body = xml.documentElement
    ? findFirstChild(xml.documentElement, "body")
    : null;
  if (!body) throw new Error("Missing document body");

  const blocks: RichDocumentBlock[] = [];
  const flushList = (
    pending: { ordered: boolean; items: RichDocumentListItem[] } | null,
  ) => {
    if (pending && pending.items.length > 0) {
      blocks.push({
        kind: "list",
        ordered: pending.ordered,
        items: pending.items,
      });
    }
  };

  let pendingList: { ordered: boolean; items: RichDocumentListItem[] } | null =
    null;

  for (const node of childElements(body)) {
    const tag = localTag(node);
    if (tag === "p") {
      const pPr = findFirstChild(node, "pPr");
      const pStyle = pPr ? findFirstChild(pPr, "pStyle") : null;
      const styleVal = pStyle ? (attrByLocal(pStyle, "val") ?? "") : "";
      const numPr = pPr ? findFirstChild(pPr, "numPr") : null;
      const jc = pPr ? findFirstChild(pPr, "jc") : null;
      const jcVal = jc ? attrByLocal(jc, "val") : null;
      const pBdr = pPr ? findFirstChild(pPr, "pBdr") : null;
      const hasBottomBorder = Boolean(pBdr && findFirstChild(pBdr, "bottom"));

      const { runs, images } = extractParagraphContent(node);
      const text = runsToText(runs).trim();

      if (numPr && text) {
        const ilvlEl = findFirstChild(numPr, "ilvl");
        const numIdEl = findFirstChild(numPr, "numId");
        const level = Math.min(
          4,
          Math.max(0, Number(ilvlEl ? attrByLocal(ilvlEl, "val") : 0) || 0),
        );
        const numId = numIdEl ? (attrByLocal(numIdEl, "val") ?? "") : "";
        const ordered = orderedNumIds.has(numId);
        if (pendingList && pendingList.ordered !== ordered) {
          flushList(pendingList);
          pendingList = null;
        }
        pendingList ??= { ordered, items: [] };
        pendingList.items.push({ level, runs });
      } else {
        flushList(pendingList);
        pendingList = null;

        let headingLevel = styleHeadings.get(styleVal);
        if (!headingLevel && /^(?:Heading|标题)([1-6])$/i.test(styleVal)) {
          headingLevel = Number(styleVal.slice(-1)) as 1 | 2 | 3 | 4 | 5 | 6;
        }
        if (headingLevel && text) {
          blocks.push({ kind: "heading", level: headingLevel, runs });
        } else if (/quote/i.test(styleVal) && text) {
          blocks.push({ kind: "quote", runs });
        } else if (text) {
          const align =
            jcVal === "center"
              ? "center"
              : jcVal === "right" || jcVal === "end"
                ? "right"
                : undefined;
          blocks.push({
            kind: "paragraph",
            runs,
            ...(align ? { align } : {}),
          });
        } else if (hasBottomBorder) {
          blocks.push({ kind: "hr" });
        }
      }

      for (const mediaKey of images) {
        flushList(pendingList);
        pendingList = null;
        blocks.push({ kind: "image", mediaKey });
      }
    } else if (tag === "tbl") {
      flushList(pendingList);
      pendingList = null;
      const rows: RichDocumentTableCell[][] = [];
      const trList = childElements(node, "tr");
      trList.forEach((tr, rowIndex) => {
        const trPr = findFirstChild(tr, "trPr");
        const isHeaderRow =
          rowIndex === 0 || Boolean(trPr && findFirstChild(trPr, "tblHeader"));
        const cells: RichDocumentTableCell[] = [];
        for (const tc of childElements(tr, "tc")) {
          const tcPr = findFirstChild(tc, "tcPr");
          const gridSpanEl = tcPr ? findFirstChild(tcPr, "gridSpan") : null;
          const colSpan = gridSpanEl
            ? Number(attrByLocal(gridSpanEl, "val"))
            : undefined;
          const cellRuns: RichTextRun[] = [];
          const paras = childElements(tc, "p");
          paras.forEach((p, pIdx) => {
            const extracted = extractParagraphContent(p);
            if (pIdx > 0 && cellRuns.length > 0 && extracted.runs.length > 0) {
              cellRuns.push({ text: "\n" });
            }
            cellRuns.push(...extracted.runs);
          });
          cells.push({
            runs: cellRuns,
            ...(colSpan && colSpan > 1 ? { colSpan } : {}),
            ...(isHeaderRow ? { header: true } : {}),
          });
        }
        if (cells.length > 0) rows.push(cells);
      });
      if (rows.length > 0) blocks.push({ kind: "table", rows });
    }
  }
  flushList(pendingList);

  const plainText = blocksToPlainText(blocks);
  return {
    blocks,
    media,
    plainText,
    wordCount: countWords(plainText),
  };
}

export async function parseOdtPreview(
  buffer: ArrayBuffer,
): Promise<ParsedRichDocument> {
  const entries = await readZipArchiveEntries(buffer);
  const contentBytes = entries.get("content.xml");
  if (!contentBytes) throw new Error("Missing content.xml");
  const doc = parseXml(utf8.decode(contentBytes));
  const media = new Map<string, EmbeddedMediaBlob>();
  const blocks: RichDocumentBlock[] = [];

  const bodyEl = doc.getElementsByTagName("*")[0]
    ? Array.from(doc.getElementsByTagName("*")).find(
        (el) =>
          localTag(el) === "text" &&
          el.parentElement &&
          localTag(el.parentElement) === "body",
      )
    : null;
  if (!bodyEl) throw new Error("Missing ODT text body");

  const extractOdtRuns = (el: Element): RichTextRun[] => {
    const text = el.textContent ?? "";
    return text ? [{ text }] : [];
  };

  for (const child of childElements(bodyEl)) {
    const tag = localTag(child);
    if (tag === "h") {
      const lvl = Math.min(
        6,
        Math.max(1, Number(attrByLocal(child, "outline-level")) || 2),
      ) as 1 | 2 | 3 | 4 | 5 | 6;
      const runs = extractOdtRuns(child);
      if (runsToText(runs).trim())
        blocks.push({ kind: "heading", level: lvl, runs });
    } else if (tag === "p") {
      for (const img of Array.from(child.getElementsByTagName("*"))) {
        if (localTag(img) === "image") {
          const href = attrByLocal(img, "href");
          if (href && !href.includes("..")) {
            const bytes = entries.get(href);
            const mime = mimeTypeForFilename(href);
            if (
              bytes &&
              bytes.byteLength <= MAX_EMBEDDED_MEDIA_BYTES &&
              mime.startsWith("image/")
            ) {
              media.set(href, { mimeType: mime, bytes });
              blocks.push({ kind: "image", mediaKey: href });
            }
          }
        }
      }
      const runs = extractOdtRuns(child);
      if (runsToText(runs).trim()) blocks.push({ kind: "paragraph", runs });
    } else if (tag === "list") {
      const items: RichDocumentListItem[] = [];
      for (const li of childElements(child, "list-item")) {
        const text = (li.textContent ?? "").trim();
        if (text) items.push({ level: 0, runs: [{ text }] });
      }
      if (items.length) blocks.push({ kind: "list", ordered: false, items });
    } else if (tag === "table") {
      const rows: RichDocumentTableCell[][] = [];
      childElements(child, "table-row").forEach((tr, rIdx) => {
        const cells = childElements(tr, "table-cell").map((tc) => ({
          runs: [{ text: (tc.textContent ?? "").trim() }],
          ...(rIdx === 0 ? { header: true } : {}),
        }));
        if (cells.length) rows.push(cells);
      });
      if (rows.length) blocks.push({ kind: "table", rows });
    }
  }
  const plainText = blocksToPlainText(blocks);
  return { blocks, media, plainText, wordCount: countWords(plainText) };
}

export function parseRtfPreview(rtfSource: string): ParsedRichDocument {
  // Strip ignored RTF destination groups (\fonttbl, \colortbl, \stylesheet, \pict, \info)
  let out = "";
  const paragraphs: string[] = [];
  let depth = 0;
  let skipDepth: number | null = null;
  let idx = 0;
  const skipDestinations = new Set([
    "fonttbl",
    "colortbl",
    "stylesheet",
    "info",
    "pict",
    "header",
    "footer",
    "xmlnstbl",
    "listtable",
    "listoverridetable",
  ]);

  while (idx < rtfSource.length) {
    const ch = rtfSource[idx];
    if (ch === "{") {
      depth += 1;
      if (rtfSource[idx + 1] === "\\" && rtfSource[idx + 2] === "*") {
        skipDepth ??= depth;
      }
      idx += 1;
      continue;
    }
    if (ch === "}") {
      if (skipDepth !== null && depth <= skipDepth) skipDepth = null;
      depth = Math.max(0, depth - 1);
      idx += 1;
      continue;
    }
    if (ch === "\\") {
      const next = rtfSource[idx + 1];
      if (next === "\\" || next === "{" || next === "}") {
        if (skipDepth === null) out += next;
        idx += 2;
        continue;
      }
      if (next === "'") {
        const hex = rtfSource.slice(idx + 2, idx + 4);
        if (skipDepth === null && /^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
        }
        idx += 4;
        continue;
      }
      const wordMatch = /^\\([a-zA-Z]+)(-?\d+)? ?/.exec(rtfSource.slice(idx));
      if (wordMatch) {
        const word = wordMatch[1];
        const num = wordMatch[2];
        if (skipDestinations.has(word)) {
          skipDepth ??= depth;
        } else if (skipDepth === null) {
          if (word === "par" || word === "pard" || word === "sect") {
            if (word === "par" || word === "sect") {
              paragraphs.push(out);
              out = "";
            }
          } else if (word === "line") {
            out += "\n";
          } else if (word === "tab") {
            out += "\t";
          } else if (word === "u" && num !== undefined) {
            const codePoint = Number(num);
            const normalized = codePoint < 0 ? codePoint + 65536 : codePoint;
            out += String.fromCodePoint(normalized);
            idx += wordMatch[0].length;
            if (rtfSource[idx] === "?") idx += 1;
            continue;
          }
        }
        idx += wordMatch[0].length;
        continue;
      }
      idx += 1;
      continue;
    }
    if (skipDepth === null && ch !== "\r" && ch !== "\n") {
      out += ch;
    }
    idx += 1;
  }
  if (out.trim()) paragraphs.push(out);

  const blocks: RichDocumentBlock[] = paragraphs
    .map((p) => p.trim())
    .filter(Boolean)
    .map((text) => ({ kind: "paragraph", runs: [{ text }] }));
  const plainText = blocksToPlainText(blocks);
  return {
    blocks,
    media: new Map(),
    plainText,
    wordCount: countWords(plainText),
  };
}

// ============================================================================
// 2. XLSX / ODS Multi-Sheet Workbook Parser
// ============================================================================

function colLettersToIndex(cellRef: string): number {
  const letters = /^[A-Za-z]+/.exec(cellRef)?.[0] ?? "";
  let col = 0;
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.toUpperCase().charCodeAt(i) - 64);
  }
  return Math.max(0, col - 1);
}

function formatExcelDateSerial(serial: number): string | null {
  if (!Number.isFinite(serial) || serial < 1 || serial > 2958465) return null;
  const utcDays = Math.floor(serial - 25569);
  const date = new Date(utcDays * 86_400_000);
  if (Number.isNaN(date.getTime())) return null;
  const iso = date.toISOString();
  const frac = serial - Math.floor(serial);
  if (frac > 1e-6) {
    const totalSeconds = Math.round(frac * 86_400);
    const hh = String(Math.floor(totalSeconds / 3600)).padStart(2, "0");
    const mm = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, "0");
    return `${iso.slice(0, 10)} ${hh}:${mm}`;
  }
  return iso.slice(0, 10);
}

function parseXlsxDateStyleIndices(
  entries: Map<string, Uint8Array<ArrayBuffer>>,
): Set<number> {
  const dateStyles = new Set<number>();
  const raw = entries.get("xl/styles.xml");
  if (!raw) return dateStyles;
  const doc = parseXml(utf8.decode(raw));
  const root = doc.documentElement;
  if (!root) return dateStyles;

  const customDateNumFmts = new Set<number>();
  const numFmts = findFirstChild(root, "numFmts");
  if (numFmts) {
    for (const fmt of childElements(numFmts, "numFmt")) {
      const id = Number(fmt.getAttribute("numFmtId"));
      const code = (fmt.getAttribute("formatCode") ?? "").replace(
        /\[[^\]]*\]/g,
        "",
      );
      if (Number.isFinite(id) && /[ymdhs]/i.test(code) && !/[#0]/.test(code)) {
        customDateNumFmts.add(id);
      }
    }
  }

  const isDateFmt = (id: number) =>
    (id >= 14 && id <= 22) ||
    (id >= 45 && id <= 47) ||
    customDateNumFmts.has(id);

  const cellXfs = findFirstChild(root, "cellXfs");
  if (cellXfs) {
    childElements(cellXfs, "xf").forEach((xf, idx) => {
      const numFmtId = Number(xf.getAttribute("numFmtId"));
      if (Number.isFinite(numFmtId) && isDateFmt(numFmtId)) {
        dateStyles.add(idx);
      }
    });
  }
  return dateStyles;
}

export async function parseSpreadsheetPreview(
  buffer: ArrayBuffer,
  name: string,
): Promise<ParsedSpreadsheet> {
  const entries = await readZipArchiveEntries(buffer);
  if (name.toLowerCase().endsWith(".ods") || entries.has("content.xml")) {
    const raw = entries.get("content.xml");
    if (!raw) throw new Error("Missing ODS content.xml");
    const doc = parseXml(utf8.decode(raw));
    const sheets: SpreadsheetSheetPreview[] = [];
    for (const tbl of Array.from(doc.getElementsByTagName("*")).filter(
      (el) => localTag(el) === "table",
    )) {
      const sheetName =
        attrByLocal(tbl, "name") || `Sheet ${sheets.length + 1}`;
      const allRows = childElements(tbl, "table-row");
      const rows: string[][] = [];
      let truncatedColumns = false;
      for (const tr of allRows.slice(0, MAX_SHEET_ROWS)) {
        const cells: string[] = [];
        for (const tc of childElements(tr, "table-cell")) {
          const repeat = Math.min(
            64,
            Math.max(
              1,
              Number(attrByLocal(tc, "number-columns-repeated")) || 1,
            ),
          );
          const val = (tc.textContent ?? "").trim();
          for (let r = 0; r < repeat; r += 1) {
            if (cells.length >= MAX_SHEET_COLUMNS) {
              if (val) truncatedColumns = true;
              break;
            }
            cells.push(val);
          }
        }
        // Trim trailing empty cells
        while (cells.length > 0 && cells.at(-1) === "") cells.pop();
        if (cells.length > 0) rows.push(cells);
      }
      if (rows.length > 0) {
        sheets.push({
          name: sheetName,
          rows,
          truncatedRows: allRows.length > MAX_SHEET_ROWS,
          truncatedColumns,
        });
      }
    }
    return { sheets };
  }

  const wbBytes = entries.get("xl/workbook.xml");
  if (!wbBytes) throw new Error("Missing xl/workbook.xml");

  const sharedStrings: string[] = [];
  const ssBytes = entries.get("xl/sharedStrings.xml");
  if (ssBytes) {
    const ssDoc = parseXml(utf8.decode(ssBytes));
    if (ssDoc.documentElement) {
      for (const si of childElements(ssDoc.documentElement, "si")) {
        const directT = findFirstChild(si, "t");
        if (directT) {
          sharedStrings.push(directT.textContent ?? "");
        } else {
          const joined = childElements(si, "r")
            .map((r) => findFirstChild(r, "t")?.textContent ?? "")
            .join("");
          sharedStrings.push(joined);
        }
      }
    }
  }

  const dateStyles = parseXlsxDateStyleIndices(entries);
  const rels = parseOoxmlRelationships(
    entries,
    "xl/_rels/workbook.xml.rels",
    "xl",
  );
  const wbDoc = parseXml(utf8.decode(wbBytes));
  const sheetsContainer = wbDoc.documentElement
    ? findFirstChild(wbDoc.documentElement, "sheets")
    : null;
  const sheetDefs = sheetsContainer
    ? childElements(sheetsContainer, "sheet")
    : [];

  const sheets: SpreadsheetSheetPreview[] = [];
  for (const [idx, sheetEl] of sheetDefs.entries()) {
    const sheetName = sheetEl.getAttribute("name") || `Sheet ${idx + 1}`;
    const rId = attrByLocal(sheetEl, "id");
    const targetPath =
      (rId ? rels.get(rId)?.target : undefined) ??
      `xl/worksheets/sheet${idx + 1}.xml`;
    const sheetBytes = entries.get(targetPath);
    if (!sheetBytes) continue;

    const sheetDoc = parseXml(utf8.decode(sheetBytes));
    const sheetData = sheetDoc.documentElement
      ? findFirstChild(sheetDoc.documentElement, "sheetData")
      : null;
    if (!sheetData) continue;

    const rowEls = childElements(sheetData, "row");
    const rows: string[][] = [];
    let truncatedRows = false;
    let truncatedColumns = false;

    for (const rowEl of rowEls) {
      if (rows.length >= MAX_SHEET_ROWS) {
        truncatedRows = true;
        break;
      }
      const rowCells: string[] = [];
      let nextCol = 0;
      for (const cEl of childElements(rowEl, "c")) {
        const ref = cEl.getAttribute("r");
        const colIdx = ref ? colLettersToIndex(ref) : nextCol;
        nextCol = colIdx + 1;
        if (colIdx >= MAX_SHEET_COLUMNS) {
          truncatedColumns = true;
          continue;
        }
        while (rowCells.length < colIdx) rowCells.push("");

        const cellType = cEl.getAttribute("t") ?? "";
        const styleIdx = Number(cEl.getAttribute("s"));
        let val = "";
        if (cellType === "inlineStr") {
          const isEl = findFirstChild(cEl, "is");
          val = isEl?.textContent ?? "";
        } else {
          const rawV = findFirstChild(cEl, "v")?.textContent ?? "";
          if (cellType === "s") {
            val = sharedStrings[Number(rawV)] ?? "";
          } else if (cellType === "b") {
            val = rawV === "1" ? "TRUE" : "FALSE";
          } else if (
            !cellType &&
            rawV !== "" &&
            Number.isFinite(Number(rawV)) &&
            dateStyles.has(styleIdx)
          ) {
            val = formatExcelDateSerial(Number(rawV)) ?? rawV;
          } else {
            val = rawV;
          }
        }
        rowCells[colIdx] = val;
      }
      while (rowCells.length > 0 && rowCells.at(-1) === "") rowCells.pop();
      if (rowCells.length > 0) rows.push(rowCells);
    }

    sheets.push({
      name: sheetName,
      rows,
      truncatedRows,
      truncatedColumns,
    });
  }

  return { sheets };
}

// ============================================================================
// 3. PPTX / ODP Presentation Slide Deck Parser
// ============================================================================

export async function parsePresentationPreview(
  buffer: ArrayBuffer,
  name: string,
): Promise<ParsedPresentation> {
  const entries = await readZipArchiveEntries(buffer);
  const media = new Map<string, EmbeddedMediaBlob>();

  if (name.toLowerCase().endsWith(".odp") || entries.has("content.xml")) {
    const raw = entries.get("content.xml");
    if (!raw) throw new Error("Missing ODP content.xml");
    const doc = parseXml(utf8.decode(raw));
    const slides: SlidePreview[] = [];
    const pages = Array.from(doc.getElementsByTagName("*")).filter(
      (el) => localTag(el) === "page",
    );
    pages.forEach((page, idx) => {
      const blocks: RichDocumentBlock[] = [];
      const texts = Array.from(page.getElementsByTagName("*"))
        .filter((el) => localTag(el) === "p")
        .map((el) => (el.textContent ?? "").trim())
        .filter(Boolean);
      const title = attrByLocal(page, "name") || texts[0] || `Slide ${idx + 1}`;
      for (const line of texts.slice(texts[0] === title ? 1 : 0)) {
        blocks.push({ kind: "paragraph", runs: [{ text: line }] });
      }
      slides.push({ index: idx + 1, title, blocks });
    });
    const plainText = slides
      .map((s) => `# ${s.title}\n${blocksToPlainText(s.blocks)}`)
      .join("\n\n");
    return { slides, media, plainText };
  }

  const presBytes = entries.get("ppt/presentation.xml");
  const slidePaths: string[] = [];
  if (presBytes) {
    const presRels = parseOoxmlRelationships(
      entries,
      "ppt/_rels/presentation.xml.rels",
      "ppt",
    );
    const presDoc = parseXml(utf8.decode(presBytes));
    const sldIdLst = presDoc.documentElement
      ? findFirstChild(presDoc.documentElement, "sldIdLst")
      : null;
    if (sldIdLst) {
      for (const sldId of childElements(sldIdLst, "sldId")) {
        const rId = attrByLocal(sldId, "id");
        const target = rId ? presRels.get(rId)?.target : undefined;
        if (target && entries.has(target)) slidePaths.push(target);
      }
    }
  }
  if (slidePaths.length === 0) {
    slidePaths.push(
      ...[...entries.keys()]
        .filter((key) => /^ppt\/slides\/slide\d+\.xml$/i.test(key))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
    );
  }
  if (!presBytes && slidePaths.length === 0) {
    throw new Error("Missing ppt/presentation.xml");
  }

  const slides: SlidePreview[] = [];
  for (const [idx, slidePath] of slidePaths.entries()) {
    const slideBytes = entries.get(slidePath);
    if (!slideBytes) continue;
    const slideFile = slidePath.split("/").pop() ?? "";
    const slideRels = parseOoxmlRelationships(
      entries,
      `ppt/slides/_rels/${slideFile}.rels`,
      "ppt/slides",
    );
    const slideDoc = parseXml(utf8.decode(slideBytes));
    const cSld = slideDoc.documentElement
      ? findFirstChild(slideDoc.documentElement, "cSld")
      : null;
    const spTree = cSld ? findFirstChild(cSld, "spTree") : null;

    let title = "";
    const blocks: RichDocumentBlock[] = [];

    if (spTree) {
      for (const shape of childElements(spTree)) {
        const shapeTag = localTag(shape);
        if (shapeTag === "sp") {
          const nvSpPr = findFirstChild(shape, "nvSpPr");
          const nvPr = nvSpPr ? findFirstChild(nvSpPr, "nvPr") : null;
          const ph = nvPr ? findFirstChild(nvPr, "ph") : null;
          const phType = ph ? (ph.getAttribute("type") ?? "") : "";
          const isTitle = phType === "title" || phType === "ctrTitle";

          const txBody = findFirstChild(shape, "txBody");
          if (!txBody) continue;
          const items: RichDocumentListItem[] = [];
          for (const aP of childElements(txBody, "p")) {
            const pPr = findFirstChild(aP, "pPr");
            const lvl = Math.min(
              4,
              Math.max(0, Number(pPr?.getAttribute("lvl") ?? 0) || 0),
            );
            const runs: RichTextRun[] = [];
            for (const aR of childElements(aP)) {
              const rTag = localTag(aR);
              if (rTag === "r") {
                const rPr = findFirstChild(aR, "rPr");
                const bold = rPr?.getAttribute("b") === "1";
                const italic = rPr?.getAttribute("i") === "1";
                const tText = findFirstChild(aR, "t")?.textContent ?? "";
                if (tText) {
                  runs.push({
                    text: tText,
                    ...(bold ? { bold: true } : {}),
                    ...(italic ? { italic: true } : {}),
                  });
                }
              } else if (rTag === "br") {
                runs.push({ text: "\n" });
              }
            }
            const lineText = runsToText(runs).trim();
            if (!lineText) continue;
            if (isTitle && !title) {
              title = lineText;
            } else if (phType === "subTitle") {
              blocks.push({ kind: "paragraph", runs });
            } else {
              items.push({ level: lvl, runs });
            }
          }
          if (items.length === 1 && items[0].level === 0 && !ph) {
            blocks.push({ kind: "paragraph", runs: items[0].runs });
          } else if (items.length > 0) {
            blocks.push({ kind: "list", ordered: false, items });
          }
        } else if (shapeTag === "graphicFrame") {
          const tables = Array.from(shape.getElementsByTagName("*")).filter(
            (el) => localTag(el) === "tbl",
          );
          for (const tbl of tables) {
            const rows: RichDocumentTableCell[][] = [];
            childElements(tbl, "tr").forEach((tr, rIdx) => {
              const cells = childElements(tr, "tc").map((tc) => ({
                runs: [{ text: (tc.textContent ?? "").trim() }],
                ...(rIdx === 0 ? { header: true } : {}),
              }));
              if (cells.length) rows.push(cells);
            });
            if (rows.length) blocks.push({ kind: "table", rows });
          }
        } else if (shapeTag === "pic") {
          const blips = Array.from(shape.getElementsByTagName("*")).filter(
            (el) => localTag(el) === "blip",
          );
          for (const blip of blips) {
            const rId = attrByLocal(blip, "embed");
            const rel = rId ? slideRels.get(rId) : undefined;
            if (rel && !rel.external) {
              const imgBytes = entries.get(rel.target);
              const mime = mimeTypeForFilename(rel.target);
              if (
                imgBytes &&
                imgBytes.byteLength <= MAX_EMBEDDED_MEDIA_BYTES &&
                mime.startsWith("image/")
              ) {
                media.set(rel.target, { mimeType: mime, bytes: imgBytes });
                blocks.push({ kind: "image", mediaKey: rel.target });
              }
            }
          }
        }
      }
    }

    // Speaker notes if present
    let notes: string | undefined;
    for (const rel of slideRels.values()) {
      if (
        !rel.external &&
        /notesSlides\/notesSlide\d+\.xml$/i.test(rel.target)
      ) {
        const notesBytes = entries.get(rel.target);
        if (notesBytes) {
          const notesDoc = parseXml(utf8.decode(notesBytes));
          const noteLines = Array.from(notesDoc.getElementsByTagName("*"))
            .filter((el) => localTag(el) === "p")
            .map((el) => (el.textContent ?? "").trim())
            .filter((line) => line && !/^\d+$/.test(line));
          if (noteLines.length > 0) notes = noteLines.join("\n");
        }
      }
    }

    slides.push({
      index: idx + 1,
      title: title || `#${idx + 1}`,
      blocks,
      ...(notes ? { notes } : {}),
    });
  }

  const plainText = slides
    .map(
      (slide) =>
        `## ${slide.index}. ${slide.title}\n${blocksToPlainText(slide.blocks)}${slide.notes ? `\n\n> ${slide.notes}` : ""}`,
    )
    .join("\n\n");

  return { slides, media, plainText };
}

// ============================================================================
// 4. Jupyter Notebook (.ipynb), Structured Logs/Data (.jsonl, .eml, .ics, .vcf) & Safe HTML
// ============================================================================

const ANSI_ESCAPE = new RegExp(
  `${String.fromCharCode(27)}\\[[0-9;]*[a-zA-Z]`,
  "g",
);

function joinNotebookField(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string")
      .join("");
  }
  return "";
}

export function parseNotebookPreview(rawJson: string): ParsedNotebook {
  const parsed = JSON.parse(rawJson) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.cells)) {
    throw new Error("Invalid Jupyter Notebook");
  }
  const metadata =
    parsed.metadata && typeof parsed.metadata === "object"
      ? (parsed.metadata as Record<string, unknown>)
      : {};
  const kernelspec =
    metadata.kernelspec && typeof metadata.kernelspec === "object"
      ? (metadata.kernelspec as Record<string, unknown>)
      : {};
  const languageInfo =
    metadata.language_info && typeof metadata.language_info === "object"
      ? (metadata.language_info as Record<string, unknown>)
      : {};
  const language =
    (typeof kernelspec.language === "string" && kernelspec.language) ||
    (typeof languageInfo.name === "string" && languageInfo.name) ||
    "python";

  const cells: NotebookCellPreview[] = parsed.cells.flatMap((entry, idx) => {
    if (!entry || typeof entry !== "object") return [];
    const cell = entry as Record<string, unknown>;
    const cellType =
      cell.cell_type === "markdown" ||
      cell.cell_type === "code" ||
      cell.cell_type === "raw"
        ? cell.cell_type
        : "raw";
    const source = joinNotebookField(cell.source);
    const executionCount =
      typeof cell.execution_count === "number" ? cell.execution_count : null;
    const rawOutputs = Array.isArray(cell.outputs) ? cell.outputs : [];
    const outputs: NotebookCellOutput[] = [];

    for (const out of rawOutputs) {
      if (!out || typeof out !== "object") continue;
      const record = out as Record<string, unknown>;
      const outType = record.output_type;
      if (outType === "stream") {
        const text = joinNotebookField(record.text).replace(ANSI_ESCAPE, "");
        if (text) outputs.push({ kind: "text", text });
      } else if (outType === "error") {
        const tb = Array.isArray(record.traceback)
          ? record.traceback
              .filter((line): line is string => typeof line === "string")
              .join("\n")
              .replace(ANSI_ESCAPE, "")
          : `${String(record.ename ?? "Error")}: ${String(record.evalue ?? "")}`;
        if (tb) outputs.push({ kind: "text", text: tb, isError: true });
      } else if (outType === "execute_result" || outType === "display_data") {
        const data =
          record.data && typeof record.data === "object"
            ? (record.data as Record<string, unknown>)
            : {};
        if (typeof data["image/png"] === "string") {
          outputs.push({
            kind: "image",
            mimeType: "image/png",
            base64: data["image/png"].replace(/\s+/g, ""),
          });
        } else if (typeof data["image/jpeg"] === "string") {
          outputs.push({
            kind: "image",
            mimeType: "image/jpeg",
            base64: data["image/jpeg"].replace(/\s+/g, ""),
          });
        } else if (data["text/markdown"] !== undefined) {
          const md = joinNotebookField(data["text/markdown"]);
          if (md) outputs.push({ kind: "markdown", text: md });
        } else if (data["text/plain"] !== undefined) {
          const txt = joinNotebookField(data["text/plain"]).replace(
            ANSI_ESCAPE,
            "",
          );
          if (txt) outputs.push({ kind: "text", text: txt });
        }
      }
    }

    return [
      {
        id: typeof cell.id === "string" ? cell.id : `cell-${idx + 1}`,
        cellType,
        source,
        executionCount,
        outputs,
      },
    ];
  });

  return { language, cells, rawJson };
}

export function parseStructuredFilePreview(
  rawText: string,
  name: string,
  mimeType = "",
): ParsedStructuredFile | null {
  const lower = name.toLowerCase();
  const mime = mimeType.toLowerCase();

  // JSONL / NDJSON -> table view
  if (
    lower.endsWith(".jsonl") ||
    lower.endsWith(".ndjson") ||
    mime.includes("ndjson")
  ) {
    const lines = rawText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const objects: Record<string, unknown>[] = [];
    const columnSet = new Set<string>();
    let truncatedColumns = false;
    for (const line of lines.slice(0, MAX_SHEET_ROWS)) {
      try {
        const parsed: unknown = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return null;
        }
        const obj = parsed as Record<string, unknown>;
        objects.push(obj);
        for (const key of Object.keys(obj)) {
          if (columnSet.size < MAX_SHEET_COLUMNS) columnSet.add(key);
          else if (!columnSet.has(key)) truncatedColumns = true;
        }
      } catch {
        return null;
      }
    }
    if (objects.length === 0 || columnSet.size === 0) return null;
    const headers = [...columnSet];
    const rows: string[][] = [
      headers,
      ...objects.map((obj) =>
        headers.map((key) => {
          const val = obj[key];
          if (val === undefined || val === null) return "";
          if (typeof val === "object") return JSON.stringify(val);
          return String(val);
        }),
      ),
    ];
    return {
      variant: "table",
      sheet: {
        name: "JSONL",
        rows,
        truncatedRows: lines.length > MAX_SHEET_ROWS,
        truncatedColumns,
      },
      rawText,
    };
  }

  // EML (RFC 822 Email)
  if (lower.endsWith(".eml") || mime.includes("rfc822")) {
    const normalized = rawText.replace(/\r\n/g, "\n");
    const splitIdx = normalized.indexOf("\n\n");
    const headerPart =
      splitIdx >= 0 ? normalized.slice(0, splitIdx) : normalized;
    const bodyPart = splitIdx >= 0 ? normalized.slice(splitIdx + 2).trim() : "";
    const unfolded = headerPart.replace(/\n[ \t]+/g, " ");
    const headerMap = new Map<string, string>();
    for (const line of unfolded.split("\n")) {
      const colon = line.indexOf(":");
      if (colon > 0) {
        const key = line.slice(0, colon).trim().toLowerCase();
        const val = line.slice(colon + 1).trim();
        if (!headerMap.has(key)) headerMap.set(key, val);
      }
    }
    const wanted: Array<[string, string]> = [
      ["from", "From"],
      ["to", "To"],
      ["cc", "Cc"],
      ["date", "Date"],
    ];
    const fields: StructuredRecordField[] = wanted.flatMap(([key, label]) => {
      const val = headerMap.get(key);
      return val ? [{ label, value: val }] : [];
    });
    return {
      variant: "cards",
      title: headerMap.get("subject") || name,
      cards: [
        {
          heading: headerMap.get("subject") || "Email",
          fields,
          body: bodyPart.slice(0, 50_000),
        },
      ],
      rawText,
    };
  }

  // ICS (iCalendar) & VCF (vCard)
  if (
    lower.endsWith(".ics") ||
    lower.endsWith(".vcf") ||
    mime.includes("calendar") ||
    mime.includes("vcard")
  ) {
    const unfolded = rawText.replace(/\r?\n[ \t]/g, "");
    const isCalendar = lower.endsWith(".ics") || mime.includes("calendar");
    const blockTag = isCalendar ? "VEVENT" : "VCARD";
    const pattern = new RegExp(
      `BEGIN:${blockTag}([\\s\\S]*?)END:${blockTag}`,
      "gi",
    );
    const cards: Array<{
      heading: string;
      fields: StructuredRecordField[];
      body?: string;
    }> = [];
    for (const match of unfolded.matchAll(pattern)) {
      const props = new Map<string, string>();
      for (const line of match[1].split(/\r?\n/)) {
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        const propName = line
          .slice(0, colon)
          .split(";")[0]
          .trim()
          .toUpperCase();
        const val = line
          .slice(colon + 1)
          .trim()
          .replace(/\\n/gi, "\n")
          .replace(/\\,/g, ",");
        if (propName && val && !props.has(propName)) props.set(propName, val);
      }
      const pushProp = (
        target: StructuredRecordField[],
        key: string,
        label: string,
      ) => {
        const value = props.get(key);
        if (value) target.push({ label, value });
      };
      if (isCalendar) {
        const heading = props.get("SUMMARY") || "Event";
        const fields: StructuredRecordField[] = [];
        pushProp(fields, "DTSTART", "Start");
        pushProp(fields, "DTEND", "End");
        pushProp(fields, "LOCATION", "Location");
        pushProp(fields, "ORGANIZER", "Organizer");
        cards.push({
          heading,
          fields,
          body: props.get("DESCRIPTION"),
        });
      } else {
        const heading = props.get("FN") || props.get("N") || "Contact";
        const fields: StructuredRecordField[] = [];
        pushProp(fields, "ORG", "Organization");
        pushProp(fields, "TITLE", "Title");
        pushProp(fields, "EMAIL", "Email");
        pushProp(fields, "TEL", "Phone");
        cards.push({ heading, fields, body: props.get("NOTE") });
      }
    }
    if (cards.length > 0) {
      return { variant: "cards", cards, rawText };
    }
  }

  return null;
}

/**
 * Produces an isolated, zero-script HTML Blob suitable for `<iframe sandbox="">`.
 */
export function buildSafeHtmlPreviewBlob(rawHtml: string, dark: boolean): Blob {
  const doc = new DOMParser().parseFromString(rawHtml, "text/html");
  for (const selector of [
    "script",
    "iframe",
    "frame",
    "frameset",
    "object",
    "embed",
    "applet",
    "base",
    "meta[http-equiv]",
    'link[rel="stylesheet"]',
    'link[rel="preload"]',
  ]) {
    for (const el of Array.from(doc.querySelectorAll(selector))) {
      el.remove();
    }
  }
  for (const el of Array.from(doc.querySelectorAll("*"))) {
    for (const attr of Array.from(el.attributes)) {
      const lower = attr.name.toLowerCase();
      if (lower.startsWith("on") || lower === "srcdoc") {
        el.removeAttribute(attr.name);
        continue;
      }
      if (
        (lower === "href" || lower === "src" || lower === "action") &&
        /^\s*(?:javascript|vbscript):/i.test(attr.value)
      ) {
        el.removeAttribute(attr.name);
      }
    }
  }

  const baseStyle = doc.createElement("style");
  baseStyle.textContent = `
    :root {
      color-scheme: ${dark ? "dark" : "light"};
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      line-height: 1.6;
    }
    body {
      margin: 0;
      padding: 20px 24px;
      color: ${dark ? "#e5e7eb" : "#111827"};
      background: ${dark ? "#161618" : "#ffffff"};
      word-break: break-word;
    }
    img, svg, video, canvas { max-width: 100%; height: auto; }
    table { border-collapse: collapse; width: 100%; margin: 12px 0; }
    th, td { border: 1px solid ${dark ? "#2e2e32" : "#e5e7eb"}; padding: 8px 10px; text-align: left; }
    pre, code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    pre { overflow-x: auto; padding: 12px; border-radius: 8px; background: ${dark ? "#202024" : "#f3f4f6"}; }
    a { color: ${dark ? "#60a5fa" : "#2563eb"}; }
  `;
  doc.head.prepend(baseStyle);

  return new Blob([`<!DOCTYPE html>\n${doc.documentElement.outerHTML}`], {
    type: "text/html;charset=utf-8",
  });
}
