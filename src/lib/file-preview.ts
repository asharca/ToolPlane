import type { AgentCodeLanguage } from "@/components/agents/agent-code";

export type FilePreviewKind =
  | "text"
  | "markdown"
  | "table"
  | "spreadsheet"
  | "document"
  | "presentation"
  | "notebook"
  | "html"
  | "diagram"
  | "structured"
  | "image"
  | "pdf"
  | "audio"
  | "video"
  | "archive"
  | "unsupported";

export type FileVisualCategory =
  | "word"
  | "sheet"
  | "slide"
  | "pdf"
  | "markdown"
  | "code"
  | "data"
  | "web"
  | "notebook"
  | "image"
  | "audio"
  | "video"
  | "archive"
  | "file";

export type FileVisualMeta = {
  badge: string;
  category: FileVisualCategory;
  codeLanguage: AgentCodeLanguage;
};

const imageTypes: Record<string, string> = {
  avif: "image/avif",
  bmp: "image/bmp",
  gif: "image/gif",
  ico: "image/x-icon",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  svg: "image/svg+xml",
  webp: "image/webp",
};

const audioTypes: Record<string, string> = {
  aac: "audio/aac",
  flac: "audio/flac",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  oga: "audio/ogg",
  ogg: "audio/ogg",
  opus: "audio/opus",
  wav: "audio/wav",
};

const videoTypes: Record<string, string> = {
  m4v: "video/mp4",
  mov: "video/quicktime",
  mp4: "video/mp4",
  ogv: "video/ogg",
  webm: "video/webm",
};

/** Archives are explicitly excluded from preview and remain download-only. */
const archiveExtensions: ReadonlySet<string> = new Set([
  "7z",
  "apk",
  "ar",
  "bz2",
  "cab",
  "cpio",
  "deb",
  "dmg",
  "egg",
  "gz",
  "iso",
  "jar",
  "lz",
  "lz4",
  "lzma",
  "par",
  "rar",
  "rpm",
  "tar",
  "tbz",
  "tbz2",
  "tgz",
  "txz",
  "tzst",
  "war",
  "whl",
  "xz",
  "z",
  "zip",
  "zst",
]);

const archiveMimeTypes: ReadonlySet<string> = new Set([
  "application/gzip",
  "application/java-archive",
  "application/vnd.rar",
  "application/x-7z-compressed",
  "application/x-bzip",
  "application/x-bzip2",
  "application/x-compressed",
  "application/x-gzip",
  "application/x-rar-compressed",
  "application/x-tar",
  "application/x-xz",
  "application/zip",
  "application/zstd",
]);

const documentExtensions: ReadonlySet<string> = new Set(["docx", "odt", "rtf"]);
const documentMimeTypes: ReadonlySet<string> = new Set([
  "application/rtf",
  "application/vnd.oasis.opendocument.text",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/rtf",
]);

const spreadsheetExtensions: ReadonlySet<string> = new Set(["xlsx", "ods"]);
const spreadsheetMimeTypes: ReadonlySet<string> = new Set([
  "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

const presentationExtensions: ReadonlySet<string> = new Set(["pptx", "odp"]);
const presentationMimeTypes: ReadonlySet<string> = new Set([
  "application/vnd.oasis.opendocument.presentation",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

const codeLanguages: Record<string, AgentCodeLanguage> = {
  astro: "html",
  bash: "bash",
  bat: "bash",
  c: "c",
  cc: "cpp",
  cfg: "toml",
  cjs: "javascript",
  cmd: "bash",
  conf: "toml",
  cpp: "cpp",
  cs: "java",
  css: "css",
  cts: "typescript",
  cxx: "cpp",
  dart: "java",
  diff: "diff",
  dockerfile: "dockerfile",
  env: "bash",
  fish: "bash",
  go: "go",
  gql: "graphql",
  graphql: "graphql",
  h: "c",
  hcl: "toml",
  hpp: "cpp",
  htm: "html",
  html: "html",
  ini: "toml",
  java: "java",
  js: "javascript",
  json: "json",
  json5: "json",
  jsonc: "json",
  jsonl: "json",
  jsx: "jsx",
  kt: "kotlin",
  kts: "kotlin",
  less: "css",
  log: "text",
  lua: "python",
  makefile: "bash",
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  mjs: "javascript",
  mk: "bash",
  mts: "typescript",
  ndjson: "json",
  patch: "diff",
  php: "javascript",
  plist: "xml",
  prisma: "graphql",
  properties: "toml",
  proto: "java",
  ps1: "bash",
  py: "python",
  pyi: "python",
  r: "python",
  rb: "ruby",
  rs: "rust",
  scala: "java",
  scss: "css",
  sh: "bash",
  sql: "sql",
  svg: "xml",
  svelte: "html",
  swift: "swift",
  tf: "toml",
  toml: "toml",
  ts: "typescript",
  tsx: "tsx",
  txt: "text",
  vue: "html",
  xhtml: "html",
  xml: "xml",
  yaml: "yaml",
  yml: "yaml",
  zsh: "bash",
};

const extraTextExtensions: ReadonlySet<string> = new Set([
  "adoc",
  "asciidoc",
  "bib",
  "cite",
  "cmake",
  "editorconfig",
  "eml",
  "erl",
  "ex",
  "exs",
  "gitignore",
  "gitattributes",
  "gradle",
  "groovy",
  "hs",
  "ics",
  "jl",
  "mermaid",
  "mmd",
  "nix",
  "npmrc",
  "nvmrc",
  "org",
  "psv",
  "rst",
  "sol",
  "tex",
  "vcf",
  "zig",
]);

const fileMimeTypes: Record<string, string> = {
  ...imageTypes,
  ...audioTypes,
  ...videoTypes,
  pdf: "application/pdf",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  md: "text/markdown",
  mdx: "text/markdown",
  txt: "text/plain",
  json: "application/json",
  jsonl: "application/x-ndjson",
  ndjson: "application/x-ndjson",
  ipynb: "application/x-ipynb+json",
  html: "text/html",
  htm: "text/html",
  xml: "application/xml",
  yaml: "application/yaml",
  yml: "application/yaml",
  toml: "application/toml",
  sql: "application/sql",
  rtf: "application/rtf",
  eml: "message/rfc822",
  ics: "text/calendar",
  vcf: "text/vcard",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  tgz: "application/gzip",
  "7z": "application/x-7z-compressed",
  rar: "application/vnd.rar",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
  odt: "application/vnd.oasis.opendocument.text",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ppt: "application/vnd.ms-powerpoint",
  odp: "application/vnd.oasis.opendocument.presentation",
};

function normalizedMime(mimeType: string): string {
  return mimeType.split(";")[0].trim().toLowerCase();
}

export function fileExtension(name: string): string {
  const filename = (name.split(/[\\/]/).pop() ?? "").trim();
  const lower = filename.toLowerCase();
  if (lower === "dockerfile" || lower.startsWith("dockerfile."))
    return "dockerfile";
  if (lower === "makefile" || lower === "gnumakefile") return "makefile";
  return filename.includes(".")
    ? filename.slice(filename.lastIndexOf(".") + 1).toLowerCase()
    : "";
}

export function tableDelimiter(name: string, mimeType = ""): "," | "\t" | "|" {
  const mime = normalizedMime(mimeType);
  const extension = fileExtension(name);
  if (extension === "tsv" || mime === "text/tab-separated-values") return "\t";
  if (extension === "psv") return "|";
  return ",";
}

export function mimeTypeForFilename(name: string): string {
  const extension = fileExtension(name);
  return Object.hasOwn(fileMimeTypes, extension)
    ? fileMimeTypes[extension]
    : "application/octet-stream";
}

export function codeLanguageForFilename(
  name: string,
  mimeType = "",
): AgentCodeLanguage {
  const ext = fileExtension(name);
  if (Object.hasOwn(codeLanguages, ext)) return codeLanguages[ext];
  const mime = normalizedMime(mimeType);
  if (mime === "application/json" || mime.endsWith("+json")) return "json";
  if (
    mime === "application/xml" ||
    mime.endsWith("+xml") ||
    mime === "text/xml"
  )
    return "xml";
  if (mime === "application/yaml" || mime === "text/yaml") return "yaml";
  if (mime === "text/html") return "html";
  if (mime === "text/css") return "css";
  if (mime === "application/javascript" || mime === "text/javascript")
    return "javascript";
  if (mime === "application/sql") return "sql";
  return "text";
}

/**
 * Classifies files into rich preview modes. Archives stay download-only;
 * CSV/TSV keep `table` for backward compatibility.
 */
export function previewType(
  name: string,
  mimeType = "",
): { kind: FilePreviewKind; mimeType?: string } {
  const mime = normalizedMime(mimeType);
  const extension = fileExtension(name);

  if (archiveExtensions.has(extension) || archiveMimeTypes.has(mime)) {
    return { kind: "archive" };
  }

  if (Object.values(imageTypes).includes(mime))
    return { kind: "image", mimeType: mime };
  if (Object.hasOwn(imageTypes, extension))
    return { kind: "image", mimeType: imageTypes[extension] };

  if (mime === "application/pdf" || extension === "pdf")
    return { kind: "pdf", mimeType: "application/pdf" };

  if (Object.values(audioTypes).includes(mime) || mime.startsWith("audio/"))
    return { kind: "audio", mimeType: mime || audioTypes[extension] };
  if (Object.hasOwn(audioTypes, extension))
    return { kind: "audio", mimeType: audioTypes[extension] };

  if (Object.values(videoTypes).includes(mime) || mime.startsWith("video/"))
    return { kind: "video", mimeType: mime || videoTypes[extension] };
  if (Object.hasOwn(videoTypes, extension))
    return { kind: "video", mimeType: videoTypes[extension] };

  if (documentExtensions.has(extension) || documentMimeTypes.has(mime))
    return { kind: "document" };

  if (spreadsheetExtensions.has(extension) || spreadsheetMimeTypes.has(mime))
    return { kind: "spreadsheet" };

  if (presentationExtensions.has(extension) || presentationMimeTypes.has(mime))
    return { kind: "presentation" };

  if (extension === "ipynb" || mime === "application/x-ipynb+json")
    return { kind: "notebook" };

  if (
    extension === "md" ||
    extension === "mdx" ||
    extension === "markdown" ||
    mime === "text/markdown"
  )
    return { kind: "markdown" };

  if (extension === "mmd" || extension === "mermaid")
    return { kind: "diagram" };

  if (
    extension === "csv" ||
    extension === "tsv" ||
    extension === "psv" ||
    mime === "text/csv" ||
    mime === "text/tab-separated-values"
  )
    return { kind: "table" };

  if (
    extension === "html" ||
    extension === "htm" ||
    extension === "xhtml" ||
    mime === "text/html" ||
    mime === "application/xhtml+xml"
  )
    return { kind: "html" };

  if (
    extension === "eml" ||
    extension === "ics" ||
    extension === "vcf" ||
    extension === "jsonl" ||
    extension === "ndjson" ||
    mime === "message/rfc822" ||
    mime === "text/calendar" ||
    mime === "text/vcard" ||
    mime === "application/x-ndjson"
  )
    return { kind: "structured" };

  if (
    mime.startsWith("text/") ||
    [
      "application/json",
      "application/ld+json",
      "application/xml",
      "application/yaml",
      "application/toml",
      "application/sql",
      "application/javascript",
      "application/typescript",
      "application/graphql",
    ].includes(mime) ||
    !extension ||
    Object.hasOwn(codeLanguages, extension) ||
    extraTextExtensions.has(extension)
  )
    return { kind: "text" };

  return { kind: "unsupported" };
}

export function fileVisualMeta(name: string, mimeType = ""): FileVisualMeta {
  const ext = fileExtension(name);
  const { kind } = previewType(name, mimeType);
  const codeLanguage = codeLanguageForFilename(name, mimeType);
  const upperExt = ext ? ext.slice(0, 6).toUpperCase() : "";

  switch (kind) {
    case "document":
      return {
        badge: upperExt || "DOCX",
        category: "word",
        codeLanguage,
      };
    case "spreadsheet":
    case "table":
      return {
        badge: upperExt || "CSV",
        category: "sheet",
        codeLanguage,
      };
    case "presentation":
      return {
        badge: upperExt || "PPTX",
        category: "slide",
        codeLanguage,
      };
    case "pdf":
      return { badge: "PDF", category: "pdf", codeLanguage };
    case "markdown":
    case "diagram":
      return {
        badge: ext === "mmd" || ext === "mermaid" ? "MERMAID" : "MD",
        category: "markdown",
        codeLanguage: "markdown",
      };
    case "notebook":
      return { badge: "IPYNB", category: "notebook", codeLanguage: "json" };
    case "html":
      return { badge: "HTML", category: "web", codeLanguage: "html" };
    case "structured":
      return {
        badge: upperExt || "DATA",
        category: "data",
        codeLanguage,
      };
    case "image":
      return { badge: upperExt || "IMG", category: "image", codeLanguage };
    case "audio":
      return { badge: upperExt || "AUDIO", category: "audio", codeLanguage };
    case "video":
      return { badge: upperExt || "VIDEO", category: "video", codeLanguage };
    case "archive":
      return { badge: upperExt || "ZIP", category: "archive", codeLanguage };
    case "text": {
      const isData = ["json", "yaml", "toml", "xml"].includes(codeLanguage);
      return {
        badge:
          upperExt ||
          (codeLanguage === "text" ? "TXT" : codeLanguage.toUpperCase()),
        category: isData ? "data" : "code",
        codeLanguage,
      };
    }
    default:
      return {
        badge: upperExt || "FILE",
        category: "file",
        codeLanguage,
      };
  }
}
