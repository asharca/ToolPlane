import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const manifestPath = ".release-please-manifest.json";
const legacy = /^0\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const calendar = /^([1-9]\d{3})\.([1-9]|1[0-2])\.(0|[1-9]\d*)$/;

export function nextVersion(previous, date = new Date()) {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1;
  const first = `${year}.${month}.0`;
  if (legacy.test(previous)) return first;
  const parts = calendar.exec(previous);
  if (!parts) throw new Error(`Invalid previous version: ${previous}`);
  const delta = (year - Number(parts[1])) * 12 + month - Number(parts[2]);
  if (delta < 0)
    throw new Error(`Previous version ${previous} is in the future`);
  if (delta > 0) return first;
  const micro = Number(parts[3]) + 1;
  if (!Number.isSafeInteger(micro)) throw new Error("Invalid release counter");
  return `${year}.${month}.${micro}`;
}

export function readVersion(read) {
  const version = JSON.parse(read(manifestPath))["."];
  if (
    typeof version !== "string" ||
    JSON.parse(read("package.json")).version !== version
  ) {
    throw new Error(`package.json and ${manifestPath} must agree`);
  }
  return version;
}

export function releaseNotes(changelog, version, previous) {
  const [, current] = changelog.split(/^## /m, 2);
  if (!current?.startsWith(`[${version}](`)) {
    throw new Error(`Expected a generated changelog for ${version}`);
  }
  const migration = legacy.test(previous)
    ? "从 v0.x 升级时，请将固定的镜像标签和版本筛选规则改为 YYYY.MM.MICRO（月不补零）。历史标签和制品保留。\n\n"
    : "";
  return `## 兼容性与迁移\n\n日历版本号不表示兼容性。升级前请查看下方的 BREAKING CHANGES 与 Migrations 条目。\n\n${migration}## ${current.trim()}\n`;
}

export function publicationPlan({ version, previous, tag, release, date }) {
  if (!calendar.test(version) || tag !== `v${version}`) {
    throw new Error(`Expected a matching CalVer tag for ${version}`);
  }
  if (release && !release.draft) return "skip";
  // A build that failed after drafting can resume even across a UTC rollover.
  const expected = nextVersion(
    previous,
    release ? new Date(release.created_at) : date,
  );
  if (version !== expected) {
    throw new Error(
      `Expected ${expected}. Refresh the release PR before merging.`,
    );
  }
  return release ? "resume" : "create";
}

function api(path, ...args) {
  return execFileSync("gh", ["api", `repos/{owner}/{repo}/${path}`, ...args], {
    encoding: "utf8",
  }).trim();
}

// Treat release PR files as data. pull_request_target only runs the base script.
function atRef(ref) {
  return (path) =>
    api(
      `contents/${path}`,
      "--method",
      "GET",
      "-f",
      `ref=${ref}`,
      "-H",
      "Accept: application/vnd.github.raw+json",
    );
}

function local(path) {
  return readFileSync(path, "utf8");
}

function latestVersion() {
  const tag = api("releases/latest", "--jq", ".tag_name");
  if (!tag.startsWith("v")) throw new Error(`Invalid latest release: ${tag}`);
  return tag.slice(1);
}

function checkTitle(title, version) {
  if (title !== `chore(main): release ${version}`) {
    throw new Error(`Release PR title must match ${version}`);
  }
}

function preparePublication() {
  const version = readVersion(local);
  const branch = process.env.GITHUB_REF_TYPE === "branch";
  if (branch) {
    const before = execFileSync("git", ["show", `HEAD^:${manifestPath}`], {
      encoding: "utf8",
    });
    if (JSON.parse(before)["."] === version) return;
  }
  const tag = branch ? `v${version}` : process.env.GITHUB_REF_NAME;
  if (!calendar.test(version)) throw new Error(`Invalid CalVer: ${version}`);
  const existing = api(
    "releases?per_page=100",
    "--paginate",
    "--jq",
    `.[] | select(.tag_name == "v${version}") | {draft, created_at}`,
  );
  const release = existing ? JSON.parse(existing) : null;
  const previous = latestVersion();
  const plan = publicationPlan({ version, previous, tag, release });
  if (plan === "skip") return;
  if (branch) {
    const title = api(
      `commits/${process.env.GITHUB_SHA}/pulls`,
      "--jq",
      '.[] | select(.merged_at and (.head.ref | startswith("release-please--branches--"))) | .title',
    );
    checkTitle(title, version);
  }
  const notes = releaseNotes(local("CHANGELOG.md"), version, previous);
  writeFileSync(join(process.env.RUNNER_TEMP, "release-notes.md"), notes);
  const [year, month] = version.split(".");
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `plan=${plan}\ntag=${tag}\nversion=${version}\nyear=${year}\nmonth=${month}\n`,
  );
}

if (import.meta.main) {
  switch (process.argv[2]) {
    case "next": {
      const previous = readVersion(atRef(process.env.TARGET_BRANCH));
      if (previous !== latestVersion()) {
        throw new Error("Resolve the pending release before preparing another");
      }
      console.log(nextVersion(previous));
      break;
    }
    case "check-pr": {
      const pr = JSON.parse(local(process.env.GITHUB_EVENT_PATH)).pull_request;
      const read = atRef(pr.head.sha);
      const previous = readVersion(local);
      const version = readVersion(read);
      checkTitle(pr.title, version);
      publicationPlan({ version, previous, tag: `v${version}` });
      releaseNotes(read("CHANGELOG.md"), version, previous);
      break;
    }
    case "publish":
      preparePublication();
      break;
    default:
      throw new Error("Expected next, check-pr or publish");
  }
}
