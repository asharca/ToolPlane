import {
  DEFAULT_SKILL_IMPORT_SKILLS,
  MAX_SKILL_BUNDLE_BYTES,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_FILES,
  MAX_SKILL_IMPORT_BYTES,
  MAX_SKILL_IMPORT_FILES,
  TEXT_SKILL_EXTENSION_SET,
} from "./limits";
import { parseSkillFrontmatter } from "./frontmatter";
export {
  DEFAULT_SKILL_IMPORT_SKILLS,
  MAX_SKILL_BUNDLE_BYTES,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_FILES,
  MAX_SKILL_IMPORT_BYTES,
  MAX_SKILL_IMPORT_FILES,
} from "./limits";
export { MAX_SKILL_IMPORT_SKILLS } from "./limits";

export type SkillBundleFile = {
  path: string;
  content: string;
  encoding?: "base64";
};

const GITHUB_SHORT = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/(.+))?$/;
const GITHUB_URL =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/(?:(tree|blob)\/([^/]+)\/?)?(.*))?$/;

export type ParsedGithubSkillSource = {
  owner: string;
  repo: string;
  ref: string;
  path: string;
  normalized: string;
};

export type SkillBundle = {
  slugHint: string;
  name: string;
  description: string | null;
  author: string | null;
  source: ParsedGithubSkillSource;
  content: string;
  files: SkillBundleFile[];
};

export type UploadedSkillBundle = Omit<SkillBundle, "source"> & {
  rootPath: string | null;
};

function stripSlash(raw: string): string {
  return raw.replace(/^\/+|\/+$/g, "");
}

export function parseGithubSkillSource(raw: string): ParsedGithubSkillSource {
  const input = raw.trim().replace(/\/$/, "");
  const url = GITHUB_URL.exec(input);
  if (url) {
    const [, owner, repo, mode, refFromUrl, rest = ""] = url;
    const ref = mode ? refFromUrl || "HEAD" : "HEAD";
    const path = stripSlash(
      mode ? rest : [refFromUrl, rest].filter(Boolean).join("/"),
    );
    return {
      owner,
      repo,
      ref,
      path,
      normalized: path
        ? `https://github.com/${owner}/${repo}/tree/${ref}/${path}`
        : `https://github.com/${owner}/${repo}`,
    };
  }

  const short = GITHUB_SHORT.exec(input);
  if (!short)
    throw new Error(
      "Format must be owner/repo, owner/repo/path, or a GitHub tree URL.",
    );
  const [, owner, repo, rest = ""] = short;
  const path = stripSlash(rest);
  return {
    owner,
    repo,
    ref: "HEAD",
    path,
    normalized: path ? `${owner}/${repo}/${path}` : `${owner}/${repo}`,
  };
}

export { parseSkillFrontmatter } from "./frontmatter";

export function safeSkillFilePath(raw: string): string | null {
  const path = raw
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .trim();
  if (!path || path.startsWith("/") || path.includes("\0")) return null;
  const parts = path.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return null;
  if (parts.some((p) => p.startsWith("._") || p === "__MACOSX")) return null;
  if (parts.some((p) => /[<>:"|?*]|[^\x20-\uFFFF]/.test(p) || /[ .]$/.test(p)))
    return null;
  if (
    parts.some((p) =>
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(p),
    )
  )
    return null;
  if (parts.includes(".git") || parts.includes("node_modules")) return null;
  if (path.length > 240) return null;
  return path;
}

export function normalizeSkillFiles(
  files: SkillBundleFile[],
): SkillBundleFile[] {
  const out: SkillBundleFile[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  for (const file of files) {
    if (
      !file ||
      typeof file.path !== "string" ||
      typeof file.content !== "string"
    )
      continue;
    const path = safeSkillFilePath(file.path);
    if (!path || /^SKILL\.md$/i.test(path)) continue;
    const portableKey = path.normalize("NFC").toLowerCase();
    if (seen.has(portableKey)) continue;

    const encoding = file.encoding === "base64" ? "base64" : undefined;
    const bytes =
      encoding === "base64"
        ? Buffer.byteLength(file.content, "base64")
        : Buffer.byteLength(file.content, "utf8");
    if (bytes > MAX_SKILL_FILE_BYTES) {
      throw new Error(`File too large: ${path}`);
    }
    totalBytes += bytes;
    if (totalBytes > MAX_SKILL_BUNDLE_BYTES) {
      throw new Error("Skill bundle is too large.");
    }

    seen.add(portableKey);
    // Postgres jsonb rejects NUL characters, which can appear in text payloads.
    const content =
      encoding === "base64" ? file.content : file.content.replaceAll("\0", "");
    out.push({ path, content, ...(encoding ? { encoding } : {}) });
    if (out.length > MAX_SKILL_FILES - 1) {
      throw new Error(
        `Skill bundle has too many files; max ${MAX_SKILL_FILES}.`,
      );
    }
  }

  return out;
}

export function isTextSkillFile(filePath: string, contentType = ""): boolean {
  const ext = filePath.includes(".")
    ? filePath.slice(filePath.lastIndexOf(".")).toLowerCase()
    : "";
  const normalizedType = contentType.toLowerCase();
  return (
    /^SKILL\.md$/i.test(filePath.split("/").pop() ?? filePath) ||
    normalizedType.startsWith("text/") ||
    normalizedType.includes("json") ||
    normalizedType.includes("xml") ||
    normalizedType.includes("yaml") ||
    TEXT_SKILL_EXTENSION_SET.has(ext)
  );
}

export function encodeSkillFile(
  buffer: Buffer,
  filePath: string,
  contentType = "",
): Pick<SkillBundleFile, "content" | "encoding"> {
  const text = buffer.toString("utf8");
  if (
    isTextSkillFile(filePath, contentType) &&
    !text.includes("\0") &&
    Buffer.from(text).equals(buffer)
  )
    return { content: text };
  return { content: buffer.toString("base64"), encoding: "base64" };
}

function directoryName(filePath: string): string | null {
  const idx = filePath.lastIndexOf("/");
  return idx === -1 ? null : filePath.slice(0, idx);
}

function rootDepth(root: string | null): number {
  return root ? root.split("/").length : 0;
}

function rootContains(root: string | null, filePath: string): boolean {
  if (!root) return true;
  return filePath.startsWith(`${root}/`);
}

function nearestSkillRoot(
  filePath: string,
  roots: (string | null)[],
): string | null | undefined {
  return roots
    .filter((root) => rootContains(root, filePath))
    .sort((a, b) => rootDepth(b) - rootDepth(a))[0];
}

function stripRoot(path: string, root: string | null): string | null {
  if (!root) return path;
  if (path === root) return null;
  if (!path.startsWith(`${root}/`)) return null;
  return path.slice(root.length + 1);
}

function safeUploadedSkillFiles(
  rawFiles: SkillBundleFile[],
): SkillBundleFile[] {
  return rawFiles
    .map((file) => {
      if (
        !file ||
        typeof file.path !== "string" ||
        typeof file.content !== "string"
      )
        return null;
      const path = safeSkillFilePath(file.path);
      if (!path) return null;
      const encoding = file.encoding === "base64" ? "base64" : undefined;
      return { path, content: file.content, ...(encoding ? { encoding } : {}) };
    })
    .filter((file): file is SkillBundleFile => Boolean(file));
}

function buildUploadedSkillBundle(
  safeFiles: SkillBundleFile[],
  rootPath: string | null,
  roots: (string | null)[],
  fallbackName = "",
): UploadedSkillBundle {
  const rootFiles = safeFiles
    .filter((file) => nearestSkillRoot(file.path, roots) === rootPath)
    .map((file) => {
      const path = stripRoot(file.path, rootPath);
      if (!path) return null;
      return { ...file, path };
    })
    .filter((file): file is SkillBundleFile => Boolean(file));

  const skillMd = rootFiles.find((file) => /^SKILL\.md$/i.test(file.path));
  if (!skillMd) throw new Error("SKILL.md not found in the uploaded folder.");
  if (skillMd.encoding === "base64")
    throw new Error("SKILL.md must be a text file.");
  if (Buffer.byteLength(skillMd.content, "utf8") > MAX_SKILL_FILE_BYTES) {
    throw new Error("SKILL.md is too large.");
  }

  const fm = parseSkillFrontmatter(skillMd.content);
  const rootName = rootPath?.split("/").pop();
  const inferredName = fallbackName.trim() || rootName || "Uploaded skill";
  return {
    slugHint: fm.name || inferredName,
    name: fm.name || inferredName,
    description: fm.description || null,
    author: fm.author || null,
    rootPath,
    content: skillMd.content,
    files: normalizeSkillFiles(rootFiles),
  };
}

export function parseUploadedSkillBundles(
  rawFiles: SkillBundleFile[],
  fallbackName = "",
  maxSkills = DEFAULT_SKILL_IMPORT_SKILLS,
): UploadedSkillBundle[] {
  const safeFiles = safeUploadedSkillFiles(rawFiles);
  if (safeFiles.length === 0) throw new Error("Skill folder is empty.");
  const roots = Array.from(
    new Set(
      safeFiles
        .filter((file) => /(^|\/)SKILL\.md$/i.test(file.path))
        .map((file) => directoryName(file.path)),
    ),
  ).sort(
    (a, b) =>
      rootDepth(a) - rootDepth(b) ||
      String(a ?? "").localeCompare(String(b ?? "")),
  );

  if (roots.length === 0)
    throw new Error("SKILL.md not found in the uploaded folder.");
  if (roots.length > maxSkills) {
    throw new Error(`Skill import has too many skills; max ${maxSkills}.`);
  }

  return roots.map((rootPath) =>
    buildUploadedSkillBundle(
      safeFiles,
      rootPath,
      roots,
      roots.length === 1 ? fallbackName : "",
    ),
  );
}

export function parseUploadedSkillBundle(
  rawFiles: SkillBundleFile[],
  fallbackName = "",
  maxSkills = DEFAULT_SKILL_IMPORT_SKILLS,
): UploadedSkillBundle {
  return parseUploadedSkillBundles(rawFiles, fallbackName, maxSkills)[0];
}

export class GithubImportError extends Error {
  constructor(
    readonly reason: "notFound" | "rateLimited" | "noSkill",
    message: string,
  ) {
    super(message);
  }
}

type GithubTreeEntry = {
  type: "blob" | "tree" | string;
  path: string;
  size?: number;
};

type GithubTreeResponse = {
  tree?: GithubTreeEntry[];
  truncated?: boolean;
};

const GITHUB_REQUEST_TIMEOUT_MS = 15_000;
const GITHUB_FETCH_ATTEMPTS = 3;

async function githubFetch(
  url: string,
  extraHeaders: Record<string, string>,
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= GITHUB_FETCH_ATTEMPTS; attempt += 1) {
    try {
      const token =
        process.env.GITHUB_TOKEN || process.env.TOOLPLANE_GITHUB_TOKEN;
      return await fetch(url, {
        headers: {
          "user-agent": "toolplane-skill-import",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...extraHeaders,
        },
        cache: "no-store",
        signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      lastError = error;
      if (attempt === GITHUB_FETCH_ATTEMPTS) break;
      await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
    }
  }
  throw lastError;
}

async function fetchJson(url: string): Promise<unknown> {
  const res = await githubFetch(url, { accept: "application/vnd.github+json" });
  if (!res.ok) {
    const rateLimited =
      res.status === 429 ||
      (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0");
    const message = `GitHub request failed (${res.status})${rateLimited ? ": API rate limit exceeded" : ""}.`;
    if (rateLimited) throw new GithubImportError("rateLimited", message);
    // 422 is GitHub's answer for a branch or commit that does not exist.
    if (res.status === 404 || res.status === 422)
      throw new GithubImportError("notFound", message);
    throw new Error(message);
  }
  return res.json();
}

async function fetchFile(
  url: string,
  filePath: string,
): Promise<Pick<SkillBundleFile, "content" | "encoding">> {
  const res = await githubFetch(url, {});
  if (!res.ok) throw new Error(`GitHub file download failed (${res.status}).`);
  const buffer = Buffer.from(await res.arrayBuffer());
  return encodeSkillFile(
    buffer,
    filePath,
    res.headers.get("content-type") ?? "",
  );
}

function githubTreeUrl(source: ParsedGithubSkillSource): string {
  return `https://api.github.com/repos/${source.owner}/${source.repo}/git/trees/${encodeURIComponent(source.ref)}?recursive=1`;
}

function rawGithubFileUrl(
  source: ParsedGithubSkillSource,
  path: string,
): string {
  const encodedPath = path
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
  return `https://raw.githubusercontent.com/${source.owner}/${source.repo}/${encodeURIComponent(source.ref)}/${encodedPath}`;
}

function relativeGithubPath(
  source: ParsedGithubSkillSource,
  filePath: string,
): string | null {
  if (!source.path) return safeSkillFilePath(filePath);
  if (filePath === source.path) {
    return safeSkillFilePath(filePath.split("/").pop() ?? filePath);
  }
  const prefix = `${source.path}/`;
  if (!filePath.startsWith(prefix)) return null;
  return safeSkillFilePath(filePath.slice(prefix.length));
}

function githubSourceAtRoot(
  source: ParsedGithubSkillSource,
  relativeRoot: string | null,
): ParsedGithubSkillSource {
  if (!relativeRoot) return source;
  const path = [source.path, relativeRoot].filter(Boolean).join("/");
  const normalized = source.normalized.startsWith("https://github.com/")
    ? `https://github.com/${source.owner}/${source.repo}/tree/${source.ref}/${path}`
    : `${source.owner}/${source.repo}/${path}`;
  return { ...source, path, normalized };
}

export async function fetchGithubSkillBundles(
  rawSource: string,
  maxSkills = DEFAULT_SKILL_IMPORT_SKILLS,
): Promise<SkillBundle[]> {
  const parsed = parseGithubSkillSource(rawSource);
  const commit = (await fetchJson(
    `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/commits/${encodeURIComponent(parsed.ref)}`,
  )) as { sha?: string };
  if (!commit.sha || !/^[a-f0-9]{40}$/i.test(commit.sha))
    throw new Error("GitHub returned an invalid commit.");
  const source = {
    ...parsed,
    ref: commit.sha,
    normalized: `https://github.com/${parsed.owner}/${parsed.repo}/tree/${commit.sha}${parsed.path ? `/${parsed.path}` : ""}`,
  };
  const data = (await fetchJson(githubTreeUrl(source))) as GithubTreeResponse;
  if (!Array.isArray(data.tree))
    throw new Error("GitHub returned an invalid repository tree.");
  if (data.truncated) {
    throw new Error(
      "GitHub repository tree is too large. Select a folder that contains fewer files.",
    );
  }

  const candidates: { entry: GithubTreeEntry; path: string; url: string }[] =
    [];
  for (const entry of data.tree) {
    if (entry.type !== "blob") continue;
    const path = relativeGithubPath(source, entry.path);
    if (!path) continue;
    candidates.push({ entry, path, url: rawGithubFileUrl(source, entry.path) });
  }

  const roots = Array.from(
    new Set(
      candidates
        .filter(({ path }) => /(^|\/)SKILL\.md$/i.test(path))
        .map(({ path }) => directoryName(path)),
    ),
  ).sort(
    (a, b) =>
      rootDepth(a) - rootDepth(b) ||
      String(a ?? "").localeCompare(String(b ?? "")),
  );
  if (roots.length === 0)
    throw new GithubImportError(
      "noSkill",
      "SKILL.md not found in that GitHub folder.",
    );
  if (roots.length > maxSkills) {
    throw new Error(`Skill import has too many skills; max ${maxSkills}.`);
  }

  const selected = candidates.filter(
    ({ path }) => nearestSkillRoot(path, roots) !== undefined,
  );
  if (selected.length > MAX_SKILL_IMPORT_FILES) {
    throw new Error(
      `Skill import has too many files; max ${MAX_SKILL_IMPORT_FILES}.`,
    );
  }
  for (const { entry, path } of selected) {
    if (entry.size != null && entry.size > MAX_SKILL_FILE_BYTES) {
      throw new Error(`File too large: ${path}`);
    }
  }
  const declaredBytes = selected.reduce(
    (total, { entry }) => total + (entry.size ?? 0),
    0,
  );
  if (declaredBytes > MAX_SKILL_IMPORT_BYTES)
    throw new Error("Skill import is too large.");

  const files: SkillBundleFile[] = [];
  let totalBytes = 0;
  const batchSize = 8;
  for (let i = 0; i < selected.length; i += batchSize) {
    const batch = await Promise.all(
      selected.slice(i, i + batchSize).map(async ({ path, url }) => {
        const file = await fetchFile(url, path);
        const bytes =
          file.encoding === "base64"
            ? Buffer.byteLength(file.content, "base64")
            : Buffer.byteLength(file.content, "utf8");
        return { path, file, bytes };
      }),
    );
    for (const downloaded of batch) {
      totalBytes += downloaded.bytes;
      if (totalBytes > MAX_SKILL_IMPORT_BYTES)
        throw new Error("Skill import is too large.");
      files.push({ path: downloaded.path, ...downloaded.file });
    }
  }

  return parseUploadedSkillBundles(files, "", maxSkills).map((bundle) => ({
    slugHint: bundle.slugHint,
    name: bundle.name,
    description: bundle.description,
    author: bundle.author || source.owner,
    source: githubSourceAtRoot(source, bundle.rootPath),
    content: bundle.content,
    files: bundle.files,
  }));
}

export async function fetchGithubSkillBundle(
  rawSource: string,
  maxSkills = DEFAULT_SKILL_IMPORT_SKILLS,
): Promise<SkillBundle> {
  const bundles = await fetchGithubSkillBundles(rawSource, maxSkills);
  if (bundles.length > 1) {
    throw new Error(
      "Multiple skills found. Select a GitHub folder that contains one SKILL.md.",
    );
  }
  return bundles[0];
}
