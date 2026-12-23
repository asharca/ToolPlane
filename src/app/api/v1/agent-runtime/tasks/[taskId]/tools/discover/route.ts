import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { withRequestLogging } from "@/lib/observability/http";
import {
  agentRuntimeTokenFromRequest,
  bindRuntimeLogContext,
} from "@/lib/agents/runtime-access";
import { assertLocalRuntimeToken } from "@/lib/a2a/local-runtime";
import { parseJson } from "@/lib/agents/public-api/body";
import { requireAgentRevision } from "@/lib/agents/revisions";
import {
  assertScopedTokenAccess,
  intersectScopedToolPolicy,
  logScopedTokenDenied,
  ScopedTokenError,
  type ScopedTokenInfo,
  verifyActiveScopedTokenById,
} from "@/lib/auth/scoped-token";
import { readMcpToolCatalog } from "@/lib/process/mcp-tool-catalog";
import {
  getAuthorizedToolSchemas,
  searchAuthorizedTools,
  type AuthorizedToolDiscoveryScope,
} from "@/lib/process/mcp-tool-discovery";
import { recordEvent } from "@/lib/observability/events";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DiscoverInputSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("search"),
      query: z.string().max(1_000),
      deploymentId: z.string().min(1).max(240).optional(),
      limit: z.number().int().min(1).max(50).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("enable"),
      names: z.array(z.string().min(1).max(256)).min(1).max(64),
    })
    .strict(),
]);

export const POST = withRequestLogging(
  "/api/v1/agent-runtime/tasks/[taskId]/tools/discover",
  async function handleToolsDiscover(
    req: Request,
    { params }: { params: Promise<{ taskId: string }> },
  ) {
    const headers = { "cache-control": "private, no-store" };
    if (req.headers.has("origin")) {
      return NextResponse.json(
        { error: "Origin not allowed" },
        { status: 403, headers },
      );
    }

    const { taskId } = await params;
    const token = await agentRuntimeTokenFromRequest(req);
    if (!token || token.a2aTaskId !== taskId) {
      return NextResponse.json(
        { error: "Invalid task credential" },
        { status: 401, headers },
      );
    }

    const authority = await assertLocalRuntimeToken(token).catch(() => null);
    if (!authority) {
      return NextResponse.json(
        { error: "Task authority expired" },
        { status: 403, headers },
      );
    }

    if (authority.row.executionBackend !== "pi-sdk") {
      return NextResponse.json(
        { error: "Retired local execution is read-only." },
        { status: 410, headers },
      );
    }

    bindRuntimeLogContext(token);

    const parsed = await parseJson(req, DiscoverInputSchema, 128 * 1024);
    if (!parsed.ok) {
      return NextResponse.json(
        { error: "Invalid tool discovery request" },
        { status: parsed.reason === "too_large" ? 413 : 400, headers },
      );
    }

    const { grant } = authority;
    let scopedToken: ScopedTokenInfo | null = null;
    const entryPolicy = grant.entryPolicy as
      | { scopedTokenId?: unknown }
      | undefined;
    const scopedTokenId =
      entryPolicy && typeof entryPolicy.scopedTokenId === "string"
        ? entryPolicy.scopedTokenId
        : undefined;
    if (scopedTokenId) {
      scopedToken = await verifyActiveScopedTokenById(
        scopedTokenId,
        token.workspaceId,
      );
      if (!scopedToken) {
        await logScopedTokenDenied({
          workspaceId: token.workspaceId,
          agentId: token.agentId,
          tokenId: scopedTokenId,
          route: "/api/v1/agent-runtime/tasks/[taskId]/tools/discover",
          method: "POST",
          errorCode: "TOKEN_REVOKED_OR_EXPIRED",
        });
        return NextResponse.json(
          {
            error: "scoped token is revoked or expired",
            errorCode: "TOKEN_REVOKED_OR_EXPIRED",
          },
          { status: 403, headers },
        );
      }
      try {
        assertScopedTokenAccess(
          { credential: "scoped-token", token: scopedToken },
          { workspaceId: token.workspaceId, agentId: token.agentId },
        );
      } catch (error) {
        if (error instanceof ScopedTokenError) {
          await logScopedTokenDenied({
            workspaceId: token.workspaceId,
            agentId: token.agentId,
            tokenId: scopedToken.id,
            route: "/api/v1/agent-runtime/tasks/[taskId]/tools/discover",
            method: "POST",
            errorCode: error.code,
          });
          return NextResponse.json(
            { error: error.code, errorCode: error.code },
            { status: error.status, headers },
          );
        }
        throw error;
      }
    }

    const revision = await requireAgentRevision(
      db,
      grant.agentId,
      grant.agentRevisionId,
    );

    const grantedDeploymentIds = token.deploymentIds.filter((depId) =>
      revision.config.mcpGrants.some((g) => g.deploymentId === depId),
    );
    const [liveBindings, liveDeployments] = await Promise.all([
      db.agentServer.findMany({
        where: {
          agentId: grant.agentId,
          deploymentId: { in: grantedDeploymentIds },
        },
        select: { deploymentId: true, allowedToolNames: true },
      }),
      db.deployment.findMany({
        where: {
          id: { in: grantedDeploymentIds },
          workspaceId: grant.workspaceId,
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
    ]);

    const bindingByDep = new Map(
      liveBindings.map((b) => [b.deploymentId, b.allowedToolNames]),
    );
    const deploymentByDep = new Map(liveDeployments.map((d) => [d.id, d]));

    const allowedByDeployment = new Map<string, Set<string>>();
    const deploymentLabels = new Map<string, string>();
    const effectiveDeploymentIds: string[] = [];

    for (const depId of grantedDeploymentIds) {
      if (
        scopedToken &&
        scopedToken.deploymentIds.length > 0 &&
        !scopedToken.deploymentIds.includes(depId)
      ) {
        continue;
      }
      const pinnedGrant = revision.config.mcpGrants.find(
        (g) => g.deploymentId === depId,
      );
      const liveAllowed = bindingByDep.get(depId);
      const deployment = deploymentByDep.get(depId);
      if (!pinnedGrant || !liveAllowed || !deployment) continue;

      let allowedTools = pinnedGrant.allowedToolNames.filter(
        (name) =>
          liveAllowed.includes(name) &&
          (deployment.mcpToolExposure !== "allowlist" ||
            deployment.mcpAllowedTools.includes(name)),
      );

      if (scopedToken) {
        const catalog = readMcpToolCatalog(deployment.installCfg);
        const clipped = intersectScopedToolPolicy(
          { mode: "allowlist", allowedTools },
          scopedToken,
          catalog.length > 0 ? catalog : undefined,
        );
        if (clipped.mode === "allowlist") {
          allowedTools = allowedTools.filter((name) =>
            clipped.allowedTools.includes(name),
          );
        }
      }

      if (!allowedTools.length) continue;
      effectiveDeploymentIds.push(depId);
      allowedByDeployment.set(depId, new Set(allowedTools));
      deploymentLabels.set(
        depId,
        deployment.name ?? deployment.sourceRef ?? depId,
      );
    }

    const scope: AuthorizedToolDiscoveryScope = {
      workspaceId: grant.workspaceId,
      agentId: grant.agentId,
      agentRevisionId: grant.agentRevisionId,
      deploymentIds: effectiveDeploymentIds,
      allowedByDeployment,
      deploymentLabels,
    };

    if (parsed.value.action === "search") {
      const tools = await searchAuthorizedTools(scope, parsed.value.query, {
        deploymentId: parsed.value.deploymentId,
        limit: parsed.value.limit,
      });
      return NextResponse.json({ tools }, { headers });
    }

    const { enabled, rejected } = await getAuthorizedToolSchemas(
      scope,
      parsed.value.names,
    );
    await recordEvent({
      domain: "agent",
      eventName: "agent.tools.discovered",
      outcome: "success",
      workspaceId: grant.workspaceId,
      agentId: grant.agentId,
      taskId: authority.row.id,
      attributes: {
        enabledCount: enabled.length,
        rejectedCount: rejected.length,
      },
    });
    return NextResponse.json({ enabled, rejected }, { headers });
  },
);
