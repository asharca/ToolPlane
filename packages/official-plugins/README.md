# ToolPlane Official Plugin Packs

Curated official `pi-package` plugin templates indexed exclusively from pinned GitHub commits via `GithubResourceRegistry` (`registry.json` `schemaVersion: 3`).

## Included Packs

- `github-ops` — GitHub issue triage, PR review, and release checks (supports platform preset via HTTP proxy)
- `postgres-readonly` — Read-only PostgreSQL schema and query diagnostics
- `docs-researcher` — Primary-source technical documentation search and citations
- `modalplane-cli` — Document parsing, OCR, Excel, and PowerPoint extraction (supports platform preset)

These manifests are validated with `parsePiPackageReleaseManifest` and `scanPiPackageReleaseManifest` in `src/lib/plugins/official-packs.ts` and contain no direct catalog-publish or non-GitHub intake paths.
