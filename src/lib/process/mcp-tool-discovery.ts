import "server-only";
import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { embed } from "@/lib/knowledge/index";
import {
  parseMcpToolCatalog,
  readMcpToolCatalog,
  type McpToolDefinition,
} from "./mcp-tool-catalog";

export type AuthorizedToolDiscoveryScope = {
  workspaceId: string;
  agentId: string;
  agentRevisionId: string;
  deploymentIds: readonly string[];
  allowedByDeployment:
    | ReadonlyMap<string, ReadonlySet<string>>
    | Record<string, readonly string[]>;
  deploymentLabels?: ReadonlyMap<string, string> | Record<string, string>;
};

export type DiscoveredToolResult = {
  name: string;
  wireName: string;
  deploymentId: string;
  deploymentLabel: string;
  description: string;
  compactSummary: string;
  score: number;
};

export type AuthorizedToolSchemaEntry = {
  name: string;
  wireName: string;
  deploymentId: string;
  deploymentLabel: string;
  tool: McpToolDefinition;
};

type EmbeddingTarget = {
  provider: { format: string; baseUrl: string; apiKey: string };
  model: string;
};

function nativePiMcpToolName(
  serverIndex: number,
  toolIndex: number,
  wireName: string,
): string {
  const suffix = String(wireName).replace(/[^A-Za-z0-9_-]/g, "_");
  return `mcp__s${serverIndex + 1}_t${toolIndex + 1}__${suffix}`.slice(0, 63);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function toolSchemaHash(tool: McpToolDefinition): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        name: tool.name,
        title: tool.title ?? null,
        description: tool.description ?? null,
        inputSchema: tool.inputSchema ?? null,
      }),
    )
    .digest("hex");
}

export function tokenizeKeywords(text: string): string[] {
  const expanded = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .toLowerCase();
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const part of expanded.split(/\s+/)) {
    if (part.length < 2 || seen.has(part)) continue;
    seen.add(part);
    tokens.push(part);
  }
  return tokens;
}

export function compactToolSummary(tool: McpToolDefinition): string {
  const props =
    tool.inputSchema &&
    typeof tool.inputSchema.properties === "object" &&
    tool.inputSchema.properties !== null &&
    !Array.isArray(tool.inputSchema.properties)
      ? Object.keys(tool.inputSchema.properties).slice(0, 8)
      : [];
  const sig = props.length
    ? `${tool.name}(${props.join(", ")})`
    : `${tool.name}()`;
  const desc = (tool.description ?? tool.title ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  return desc ? `${sig}: ${desc}` : sig;
}

function vectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

export async function resolveWorkspaceEmbeddingProvider(
  workspaceId: string,
): Promise<EmbeddingTarget | null> {
  const kb = await db.knowledgeBase.findFirst({
    where: { workspaceId, providerId: { not: null } },
    orderBy: { updatedAt: "desc" },
    select: {
      embeddingModel: true,
      provider: { select: { format: true, baseUrl: true, apiKey: true } },
    },
  });
  if (
    kb?.provider &&
    kb.embeddingModel &&
    kb.provider.format !== "anthropic" &&
    kb.provider.format !== "pi:anthropic"
  ) {
    return { provider: kb.provider, model: kb.embeddingModel };
  }

  const providers = await db.modelProvider.findMany({
    where: { workspaceId },
    orderBy: { createdAt: "asc" },
    include: {
      modelRecords: {
        where: {
          OR: [
            { primaryType: "embedding" },
            { capabilities: { has: "embedding" } },
          ],
        },
        take: 1,
      },
    },
  });

  for (const provider of providers) {
    if (provider.format === "anthropic" || provider.format === "pi:anthropic") {
      continue;
    }
    const modelRecord = provider.modelRecords[0];
    if (modelRecord?.modelId) {
      return {
        provider: {
          format: provider.format,
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey,
        },
        model: modelRecord.modelId,
      };
    }
    const heuristicModel = provider.models.find((m) => /embed/i.test(m));
    if (heuristicModel) {
      return {
        provider: {
          format: provider.format,
          baseUrl: provider.baseUrl,
          apiKey: provider.apiKey,
        },
        model: heuristicModel,
      };
    }
  }
  return null;
}

export async function indexSessionToolCatalog(
  catalogKey: string,
  deploymentId: string,
  tools: readonly McpToolDefinition[],
): Promise<void> {
  if (!tools.length) return;
  const deployment = await db.deployment.findUnique({
    where: { id: deploymentId },
    select: { workspaceId: true },
  });
  if (!deployment) return;

  const existing = await db.mcpToolEmbedding.findMany({
    where: { catalogKey },
    select: { toolName: true, schemaHash: true },
  });
  const existingByName = new Map(
    existing.map((row) => [row.toolName, row.schemaHash]),
  );
  const incomingNames = tools.map((t) => t.name);

  await db.mcpToolEmbedding.deleteMany({
    where: {
      catalogKey,
      toolName: { notIn: incomingNames },
    },
  });

  const toUpsert = tools.filter(
    (tool) => existingByName.get(tool.name) !== toolSchemaHash(tool),
  );
  if (!toUpsert.length) return;

  const embeddingTarget = await resolveWorkspaceEmbeddingProvider(
    deployment.workspaceId,
  ).catch(() => null);

  for (const tool of toUpsert) {
    const schemaHash = toolSchemaHash(tool);
    const description = (tool.description ?? "").slice(0, 4000);
    const compactSummary = compactToolSummary(tool);
    let vector: number[] | null = null;

    if (embeddingTarget) {
      try {
        vector = await embed(
          embeddingTarget.provider,
          embeddingTarget.model,
          `${tool.name}\n${compactSummary}\n${description}`.trim(),
        );
      } catch {
        vector = null;
      }
    }

    if (vector && vector.length > 0) {
      const id = `mte_${randomUUID().replaceAll("-", "")}`;
      await db.$executeRaw(Prisma.sql`
        INSERT INTO "McpToolEmbedding" (
          "id", "catalogKey", "deploymentId", "toolName", "schemaHash",
          "description", "compactSummary", "embedding", "updatedAt"
        )
        VALUES (
          ${id}, ${catalogKey}, ${deploymentId}, ${tool.name}, ${schemaHash},
          ${description}, ${compactSummary}, ${vectorLiteral(vector)}::vector, NOW()
        )
        ON CONFLICT ("catalogKey", "toolName") DO UPDATE SET
          "deploymentId" = EXCLUDED."deploymentId",
          "schemaHash" = EXCLUDED."schemaHash",
          "description" = EXCLUDED."description",
          "compactSummary" = EXCLUDED."compactSummary",
          "embedding" = EXCLUDED."embedding",
          "updatedAt" = NOW()
      `);
    } else {
      await db.mcpToolEmbedding.upsert({
        where: {
          catalogKey_toolName: { catalogKey, toolName: tool.name },
        },
        create: {
          catalogKey,
          deploymentId,
          toolName: tool.name,
          schemaHash,
          description,
          compactSummary,
        },
        update: {
          deploymentId,
          schemaHash,
          description,
          compactSummary,
        },
      });
    }
  }
}

function normalizeAllowedMap(
  input: AuthorizedToolDiscoveryScope["allowedByDeployment"],
): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  if (input instanceof Map) {
    for (const [depId, tools] of input.entries()) {
      result.set(depId, new Set(tools));
    }
  } else {
    for (const [depId, tools] of Object.entries(input)) {
      result.set(depId, new Set(tools));
    }
  }
  return result;
}

function normalizeLabelsMap(
  input: AuthorizedToolDiscoveryScope["deploymentLabels"],
): Map<string, string> {
  const result = new Map<string, string>();
  if (!input) return result;
  if (input instanceof Map) {
    for (const [depId, label] of input.entries()) {
      result.set(depId, label);
    }
  } else {
    for (const [depId, label] of Object.entries(input)) {
      result.set(depId, label);
    }
  }
  return result;
}

type AuthorizedCandidate = AuthorizedToolSchemaEntry & {
  compactSummary: string;
  description: string;
};

async function resolveAuthorizedCandidates(
  scope: AuthorizedToolDiscoveryScope,
  deploymentFilter?: string,
): Promise<{
  candidates: AuthorizedCandidate[];
  targetDeploymentIds: string[];
}> {
  const allowedByDep = normalizeAllowedMap(scope.allowedByDeployment);
  const labelsByDep = normalizeLabelsMap(scope.deploymentLabels);
  const authorizedDeploymentIds = scope.deploymentIds.filter((id) =>
    allowedByDep.has(id),
  );
  if (deploymentFilter && !authorizedDeploymentIds.includes(deploymentFilter)) {
    return { candidates: [], targetDeploymentIds: [] };
  }
  const targetDeploymentIds = deploymentFilter
    ? [deploymentFilter]
    : authorizedDeploymentIds;
  if (!targetDeploymentIds.length) {
    return { candidates: [], targetDeploymentIds: [] };
  }

  const [deployments, sessionCatalogs, embeddingRows] = await Promise.all([
    db.deployment.findMany({
      where: {
        id: { in: targetDeploymentIds },
        workspaceId: scope.workspaceId,
      },
      select: {
        id: true,
        name: true,
        sourceRef: true,
        installCfg: true,
        mcpToolExposure: true,
        mcpAllowedTools: true,
      },
    }),
    db.mcpSessionToolCatalog.findMany({
      where: { deploymentId: { in: targetDeploymentIds } },
      orderBy: [{ updatedAt: "desc" }],
      select: { deploymentId: true, tools: true },
    }),
    db.mcpToolEmbedding.findMany({
      where: { deploymentId: { in: targetDeploymentIds } },
      orderBy: [{ updatedAt: "desc" }],
      select: {
        deploymentId: true,
        toolName: true,
        description: true,
        compactSummary: true,
      },
    }),
  ]);

  const deploymentMap = new Map(deployments.map((d) => [d.id, d]));
  const sessionCatalogMap = new Map<string, McpToolDefinition[]>();
  for (const row of sessionCatalogs) {
    if (sessionCatalogMap.has(row.deploymentId)) continue;
    const parsed = parseMcpToolCatalog(row.tools);
    if (parsed.length) sessionCatalogMap.set(row.deploymentId, parsed);
  }
  const embeddingMetaMap = new Map<
    string,
    { description: string; compactSummary: string }
  >();
  for (const row of embeddingRows) {
    const key = `${row.deploymentId}\0${row.toolName}`;
    if (!embeddingMetaMap.has(key)) {
      embeddingMetaMap.set(key, {
        description: row.description,
        compactSummary: row.compactSummary,
      });
    }
  }

  const candidates: AuthorizedCandidate[] = [];
  for (const [serverIndex, deploymentId] of scope.deploymentIds.entries()) {
    if (deploymentFilter && deploymentId !== deploymentFilter) continue;
    const deployment = deploymentMap.get(deploymentId);
    const allowedSet = allowedByDep.get(deploymentId);
    if (!deployment || !allowedSet || allowedSet.size === 0) continue;

    const installCatalog = readMcpToolCatalog(deployment.installCfg);
    const rawCatalog = installCatalog.length
      ? installCatalog
      : (sessionCatalogMap.get(deploymentId) ?? []);
    const exposedCatalog = rawCatalog.filter(
      (tool) =>
        allowedSet.has(tool.name) &&
        (deployment.mcpToolExposure !== "allowlist" ||
          deployment.mcpAllowedTools.includes(tool.name)),
    );

    const deploymentLabel =
      labelsByDep.get(deploymentId) ??
      deployment.name ??
      deployment.sourceRef ??
      deploymentId;

    for (let toolIndex = 0; toolIndex < exposedCatalog.length; toolIndex += 1) {
      const tool = exposedCatalog[toolIndex];
      const meta = embeddingMetaMap.get(`${deploymentId}\0${tool.name}`);
      const description = meta?.description ?? tool.description ?? "";
      const compactSummary = meta?.compactSummary ?? compactToolSummary(tool);
      candidates.push({
        name: nativePiMcpToolName(serverIndex, toolIndex, tool.name),
        wireName: tool.name,
        deploymentId,
        deploymentLabel,
        description,
        compactSummary,
        tool,
      });
    }
  }

  return { candidates, targetDeploymentIds };
}

function scoreLexicalBm25(
  query: string,
  candidates: readonly AuthorizedCandidate[],
): Map<string, number> {
  const scores = new Map<string, number>();
  const cleanQuery = query.trim().toLowerCase();
  if (!cleanQuery || cleanQuery === "*") {
    for (const candidate of candidates) {
      scores.set(`${candidate.deploymentId}\0${candidate.wireName}`, 1);
    }
    return scores;
  }

  const queryTerms = tokenizeKeywords(query);
  if (!queryTerms.length) {
    for (const candidate of candidates) {
      scores.set(`${candidate.deploymentId}\0${candidate.wireName}`, 0.1);
    }
    return scores;
  }

  const docs = candidates.map((candidate) => {
    const nameTokens = tokenizeKeywords(candidate.wireName);
    const summaryTokens = tokenizeKeywords(candidate.compactSummary);
    const descTokens = tokenizeKeywords(candidate.description);
    const depTokens = tokenizeKeywords(candidate.deploymentLabel);
    const allTerms = new Set([
      ...nameTokens,
      ...summaryTokens,
      ...descTokens,
      ...depTokens,
    ]);
    return {
      key: `${candidate.deploymentId}\0${candidate.wireName}`,
      candidate,
      nameTokens,
      summaryTokens,
      descTokens,
      depTokens,
      allTerms,
    };
  });

  const N = docs.length;
  const df = new Map<string, number>();
  for (const term of queryTerms) {
    let count = 0;
    for (const doc of docs) {
      if (doc.allTerms.has(term)) count += 1;
    }
    df.set(term, count);
  }

  for (const doc of docs) {
    let score = 0;
    const wireLower = doc.candidate.wireName.toLowerCase();
    if (wireLower === cleanQuery) score += 10;
    else if (wireLower.includes(cleanQuery)) score += 5;

    for (const term of queryTerms) {
      const termDf = df.get(term) ?? 0;
      const idf = Math.log(1 + (N - termDf + 0.5) / (termDf + 0.5));
      let tf = 0;
      if (doc.nameTokens.includes(term)) tf += 3.0;
      else if (wireLower.includes(term)) tf += 2.0;
      if (doc.summaryTokens.includes(term)) tf += 1.8;
      if (doc.descTokens.includes(term)) tf += 1.0;
      if (doc.depTokens.includes(term)) tf += 0.8;
      if (tf > 0) {
        const k1 = 1.2;
        score += idf * ((tf * (k1 + 1)) / (tf + k1));
      }
    }
    scores.set(doc.key, score);
  }
  return scores;
}

export async function searchAuthorizedTools(
  scope: AuthorizedToolDiscoveryScope,
  query: string,
  options: { deploymentId?: string; limit?: number } = {},
): Promise<DiscoveredToolResult[]> {
  const limit = Math.max(1, Math.min(50, options.limit ?? 15));
  const { candidates, targetDeploymentIds } = await resolveAuthorizedCandidates(
    scope,
    options.deploymentId,
  );
  if (!candidates.length) return [];

  const lexicalScores = scoreLexicalBm25(query, candidates);
  const vectorScores = new Map<string, number>();

  const cleanQuery = query.trim();
  if (cleanQuery && cleanQuery !== "*") {
    const embeddingTarget = await resolveWorkspaceEmbeddingProvider(
      scope.workspaceId,
    ).catch(() => null);
    if (embeddingTarget) {
      try {
        const queryVector = await embed(
          embeddingTarget.provider,
          embeddingTarget.model,
          cleanQuery.slice(0, 1000),
        );
        if (queryVector.length > 0) {
          const rows = await db.$queryRaw<
            Array<{ deploymentId: string; toolName: string; score: number }>
          >(Prisma.sql`
            SELECT DISTINCT ON ("deploymentId", "toolName")
              "deploymentId",
              "toolName",
              1 - ("embedding" <=> ${vectorLiteral(queryVector)}::vector) AS "score"
            FROM "McpToolEmbedding"
            WHERE "deploymentId" = ANY(${targetDeploymentIds}::text[])
              AND "embedding" IS NOT NULL
              AND vector_dims("embedding") = ${queryVector.length}
            ORDER BY "deploymentId", "toolName", "updatedAt" DESC
          `);
          for (const row of rows) {
            if (typeof row.score === "number" && Number.isFinite(row.score)) {
              vectorScores.set(
                `${row.deploymentId}\0${row.toolName}`,
                Math.max(0, row.score),
              );
            }
          }
        }
      } catch {
        // Embedding failure falls back seamlessly to lexical BM25.
      }
    }
  }

  const ranked = candidates
    .map((candidate) => {
      const key = `${candidate.deploymentId}\0${candidate.wireName}`;
      const lexical = lexicalScores.get(key) ?? 0;
      const vector = vectorScores.get(key) ?? 0;
      const score = vectorScores.size > 0 ? vector * 10 + lexical : lexical;
      return {
        name: candidate.name,
        wireName: candidate.wireName,
        deploymentId: candidate.deploymentId,
        deploymentLabel: candidate.deploymentLabel,
        description: candidate.description,
        compactSummary: candidate.compactSummary,
        score: Number(score.toFixed(4)),
      };
    })
    .filter((item) =>
      cleanQuery && cleanQuery !== "*"
        ? item.score > 0 || vectorScores.size > 0
        : true,
    )
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

  return ranked.slice(0, limit);
}

export async function getAuthorizedToolSchemas(
  scope: AuthorizedToolDiscoveryScope,
  requestedNames: readonly string[],
): Promise<{
  enabled: AuthorizedToolSchemaEntry[];
  rejected: string[];
}> {
  const { candidates } = await resolveAuthorizedCandidates(scope);
  const byNative = new Map<string, AuthorizedCandidate>();
  const byScopedWire = new Map<string, AuthorizedCandidate>();
  const byWire = new Map<string, AuthorizedCandidate>();

  for (const candidate of candidates) {
    byNative.set(candidate.name, candidate);
    byScopedWire.set(
      `${candidate.deploymentId}:${candidate.wireName}`,
      candidate,
    );
    if (!byWire.has(candidate.wireName)) {
      byWire.set(candidate.wireName, candidate);
    }
  }

  const enabled: AuthorizedToolSchemaEntry[] = [];
  const seen = new Set<string>();
  const rejected: string[] = [];

  for (const rawName of requestedNames) {
    const name = rawName.trim();
    if (!name) continue;
    const match =
      byNative.get(name) ?? byScopedWire.get(name) ?? byWire.get(name);
    if (!match) {
      rejected.push(rawName);
      continue;
    }
    const key = `${match.deploymentId}\0${match.wireName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    enabled.push({
      name: match.name,
      wireName: match.wireName,
      deploymentId: match.deploymentId,
      deploymentLabel: match.deploymentLabel,
      tool: match.tool,
    });
  }

  return { enabled, rejected };
}
