import { gt } from "semver";
import { describe, expect, it } from "vitest";
import {
  nextVersion,
  publicationPlan,
  readVersion,
  releaseNotes,
} from "../../scripts/release-calver.mjs";

const date = new Date("2026-12-31T23:59:59Z");
const candidate = {
  previous: "0.49.0",
  version: "2026.12.0",
  tag: "v2026.12.0",
  release: null,
  date,
};

describe("calendar releases", () => {
  it.each([
    ["0.49.0", "2026-12-01T00:00:00Z", "2026.12.0"],
    ["2026.12.0", "2026-12-01T00:01:00Z", "2026.12.1"],
    ["2026.12.9", "2026-12-01T00:02:00Z", "2026.12.10"],
    ["2026.9.42", "2026-09-30T17:00:00-07:00", "2026.10.0"],
    ["2026.12.10", "2027-01-01T07:59:59+08:00", "2026.12.11"],
    ["2026.12.11", "2027-01-01T08:00:00+08:00", "2027.1.0"],
  ])("advances %s at %s to %s", (previous, time, expected) => {
    const next = nextVersion(previous, new Date(time));
    expect(next).toBe(expected);
    expect(gt(next, previous)).toBe(true);
  });

  it.each(["2027.1.0", "2026.0.0", "2026.09.1", "2026.13.0", "2026.12.01"])(
    "refuses invalid or future versions like %s",
    (version) => {
      expect(() => nextVersion(version, date)).toThrow();
    },
  );

  it("rejects mismatched metadata and stale or skipped releases", () => {
    expect(() =>
      readVersion((path: string) =>
        path === "package.json" ? '{"version":"0.49.0"}' : '{".":"2026.12.0"}',
      ),
    ).toThrow(/must agree/);
    expect(() =>
      publicationPlan({ ...candidate, tag: "v2026.12.1" }),
    ).toThrow();
    expect(() =>
      publicationPlan({ ...candidate, date: new Date("2027-01-01Z") }),
    ).toThrow();
    expect(() =>
      publicationPlan({
        ...candidate,
        version: "2026.12.2",
        tag: "v2026.12.2",
      }),
    ).toThrow();
  });

  it("resumes drafts across midnight and never republishes completed releases", () => {
    expect(publicationPlan(candidate)).toBe("create");
    const retry = { ...candidate, date: new Date("2027-01-01Z") };
    const release = { draft: true, created_at: date.toISOString() };
    expect(publicationPlan({ ...retry, release })).toBe("resume");
    expect(
      publicationPlan({
        ...retry,
        previous: candidate.version,
        release: { ...release, draft: false },
      }),
    ).toBe("skip");
  });

  it("keeps breaking changes and migrations scoped to the release being built", () => {
    const changelog = `# Changelog

## [2026.12.0](compare)
### BREAKING CHANGES
* Removed old API
### Migrations
* Change clients to /v2

## [0.49.0](old)
* Obsolete instructions`;
    const notes = releaseNotes(
      changelog,
      candidate.version,
      candidate.previous,
    );
    expect(notes).toContain("Removed old API");
    expect(notes).toContain("Change clients to /v2");
    expect(notes).not.toContain("Obsolete instructions");
    expect(() => releaseNotes(changelog, "2026.12.1", "2026.12.0")).toThrow();
  });
});
