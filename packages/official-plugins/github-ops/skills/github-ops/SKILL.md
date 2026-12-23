---
name: github-ops
description: Triage GitHub issues, inspect pull requests, and summarize CI readiness without mutating repository settings.
---

# GitHub Ops

Use the bound `github` MCP tools to inspect pull requests, commits, and open issues before proposing changes.

## Workflow

1. Read PR metadata, changed files, and check runs first.
2. Summarize blockers, failing checks, and actionable next steps concisely.
3. Require explicit user confirmation before posting external comments or modifying issue state.
