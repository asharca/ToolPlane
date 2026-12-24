import "server-only";

import { createHash, createHmac } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { runtimeEnv } from "@/lib/runtime-env";
import {
  parseMcpToolCatalogResult,
  type McpToolDefinition,
} from "./mcp-tool-catalog";
import type { SpawnSpec } from "./spawn-spec";
import { mcpRuntimeCredentialMaterial } from "./supervisor";
import { indexSessionToolCatalog } from "./mcp-tool-discovery";

/**
 * Everything that fixes a session MCP server's tool list: its pinned
 * definition, image (bridge) or endpoint (remote), runtime files, credentials
 * and placement.
 */
export type SessionToolCatalogIdentity = {
  deploymentId: string;
  definitionChecksum: string;
  runtimeImageDigest: string | null;
  runtimeFilesChecksum: string | null | undefined;
  spec: SpawnSpec;
  inAgentSandbox: boolean;
};

const MEMORY_LIMIT = 256;
const STALE_MS = 30 * 86_400_000;

const g = globalThis as typeof globalThis & {
  __toolplaneSessionMcpToolCatalogs?: Map<string, McpToolDefinition[]>;
};

function memory() {
  g.__toolplaneSessionMcpToolCatalogs ??= new Map();
  return g.__toolplaneSessionMcpToolCatalogs;
}

/** Stable across restarts so a persisted catalog survives them; credentials enter only the MAC. */
function catalogKey(identity: SessionToolCatalogIdentity): string {
  const secret =
    runtimeEnv("AUTH_SECRET") ||
    (process.env.NODE_ENV === "test" ? "test-secret" : "");
  if (!secret) throw new Error("AUTH_SECRET environment variable is not set");
  const key = createHash("sha256")
    .update(`toolplane:session-mcp-tool-catalog:${secret}`)
    .digest();
  return createHmac("sha256", key)
    .update(
      JSON.stringify([
        identity.deploymentId,
        identity.definitionChecksum,
        identity.runtimeImageDigest,
        identity.runtimeFilesChecksum ?? null,
        mcpRuntimeCredentialMaterial(identity.spec),
        identity.inAgentSandbox,
        ...(identity.spec.kind === "remote"
          ? [identity.spec.url, identity.spec.transport]
          : []),
      ]),
    )
    .digest("hex");
}

function remember(key: string, tools: McpToolDefinition[]) {
  const catalogs = memory();
  if (catalogs.size >= MEMORY_LIMIT) catalogs.clear();
  catalogs.set(key, tools);
}

/** A redacted listing an identical session already captured, if any. */
export async function readSessionToolCatalog(
  identity: SessionToolCatalogIdentity,
): Promise<McpToolDefinition[] | undefined> {
  const key = catalogKey(identity);
  const cached = memory().get(key);
  if (cached) return cached;
  const row = await db.mcpSessionToolCatalog.findUnique({
    where: { key },
    select: { deploymentId: true, tools: true },
  });
  if (row?.deploymentId !== identity.deploymentId) return undefined;
  const parsed = parseMcpToolCatalogResult(row.tools);
  if (!parsed.ok || !parsed.tools.length) return undefined;
  remember(key, parsed.tools);
  return parsed.tools;
}

/**
 * Keeps an already redacted listing for later sessions. An empty list may be
 * a rejected catalog and is never kept. Persistence is a cache: a failed write
 * only costs the next cold session a live listing.
 */
export function storeSessionToolCatalog(
  identity: SessionToolCatalogIdentity,
  tools: McpToolDefinition[],
): void {
  if (!tools.length) return;
  const key = catalogKey(identity);
  remember(key, tools);
  const value = tools as unknown as Prisma.InputJsonValue;
  void db
    .$transaction([
      db.mcpSessionToolCatalog.upsert({
        where: { key },
        create: { key, deploymentId: identity.deploymentId, tools: value },
        update: { tools: value },
      }),
      db.mcpSessionToolCatalog.deleteMany({
        where: {
          deploymentId: identity.deploymentId,
          key: { not: key },
          updatedAt: { lt: new Date(Date.now() - STALE_MS) },
        },
      }),
    ])
    .then(() => indexSessionToolCatalog(key, identity.deploymentId, tools))
    .catch(() => undefined);
}
