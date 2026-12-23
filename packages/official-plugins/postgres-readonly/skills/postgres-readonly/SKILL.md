---
name: postgres-readonly
description: Inspect PostgreSQL schemas, indexes, and query plans safely using read-only queries.
---

# Postgres Read-Only

Only issue `SELECT` or `EXPLAIN` statements through the bound `postgres` MCP server.

## Guardrails

1. Inspect `information_schema` or table definitions before querying large tables.
2. Always include explicit `LIMIT` clauses on exploratory queries.
3. Never attempt DDL, DML, or credential inspection.
