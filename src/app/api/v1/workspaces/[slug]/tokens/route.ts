import { z } from "zod";
import { NextResponse } from "next/server";
import { resolveRequestUser } from "@/lib/auth/request-user";
import {
  createApiToken,
  createScopedApiToken,
  listWorkspaceTokens,
  serializeApiTokenSummary,
} from "@/lib/auth/tokens";
import { db } from "@/lib/db";
import { withRequestLogging } from "@/lib/observability/http";
import { resolveWorkspaceScope } from "@/lib/workspace/scope";

export const runtime = "nodejs";

type Context = { params: Promise<{ slug: string }> };

const CreateWorkspaceTokenSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    scopeKind: z.enum(["personal", "scoped"]).default("scoped"),
    deploymentIds: z
      .array(z.string().trim().min(1).max(128))
      .max(100)
      .optional(),
    agentIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
    toolMode: z.enum(["all", "readonly", "allowlist"]).default("all"),
    allowedTools: z
      .array(z.string().trim().min(1).max(200))
      .max(500)
      .optional(),
    rpmLimit: z.number().int().min(1).max(100_000).nullable().optional(),
    expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
    expiresAt: z.string().datetime().nullable().optional(),
  })
  .strict();

export const GET = withRequestLogging(
  "/api/v1/workspaces/[slug]/tokens",
  async function GET(req: Request, { params }: Context) {
    const user = await resolveRequestUser(req);
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const { slug } = await params;
    const scope = await resolveWorkspaceScope({ slug }, user.id);
    if (!scope) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const search = new URL(req.url).searchParams;
    const rawScopeKind = search.get("scopeKind");
    if (
      rawScopeKind !== null &&
      rawScopeKind !== "personal" &&
      rawScopeKind !== "scoped"
    ) {
      return NextResponse.json({ error: "Invalid scopeKind" }, { status: 400 });
    }
    const includeRevoked = search.get("includeRevoked") === "true";

    const canManageTokens =
      scope.permissions.includes("resources") ||
      scope.permissions.includes("agents");

    const tokens = await listWorkspaceTokens({
      workspaceId: scope.id,
      userId: user.id,
      includeAllWorkspaceScoped: canManageTokens,
      ...(rawScopeKind ? { scopeKind: rawScopeKind } : {}),
      includeRevoked,
    });

    return NextResponse.json(
      {
        workspaceId: scope.id,
        workspaceSlug: scope.slug,
        tokens,
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  },
);

export const POST = withRequestLogging(
  "/api/v1/workspaces/[slug]/tokens",
  async function POST(req: Request, { params }: Context) {
    const user = await resolveRequestUser(req);
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const { slug } = await params;
    const scope = await resolveWorkspaceScope({ slug }, user.id);
    if (!scope) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    let raw: unknown;
    try {
      raw = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const parsed = CreateWorkspaceTokenSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid token payload" },
        { status: 400 },
      );
    }

    const data = parsed.data;
    if (data.expiresAt !== undefined && data.expiresInDays !== undefined) {
      return NextResponse.json(
        { error: "Specify either expiresAt or expiresInDays, not both" },
        { status: 400 },
      );
    }

    let expiresAt: Date | null = null;
    if (data.expiresAt) {
      const candidate = new Date(data.expiresAt);
      if (Number.isNaN(candidate.getTime()) || candidate <= new Date()) {
        return NextResponse.json(
          { error: "expiresAt must be a future timestamp" },
          { status: 400 },
        );
      }
      expiresAt = candidate;
    } else if (typeof data.expiresInDays === "number") {
      expiresAt = new Date(
        Date.now() + data.expiresInDays * 24 * 60 * 60 * 1000,
      );
    }

    if (data.scopeKind === "personal") {
      if (
        (data.deploymentIds && data.deploymentIds.length > 0) ||
        (data.agentIds && data.agentIds.length > 0) ||
        (data.allowedTools && data.allowedTools.length > 0) ||
        data.rpmLimit !== undefined ||
        data.toolMode !== "all"
      ) {
        return NextResponse.json(
          { error: "Personal tokens cannot specify scoped capability fields" },
          { status: 400 },
        );
      }
      const created = await createApiToken(user.id, data.name, {
        ...(expiresAt ? { expiresAt } : {}),
      });
      return NextResponse.json(
        {
          token: created.token,
          record: serializeApiTokenSummary(created.record),
        },
        { status: 201, headers: { "cache-control": "private, no-store" } },
      );
    }

    if (
      !scope.permissions.includes("resources") &&
      !scope.permissions.includes("agents")
    ) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const deploymentIds = [...new Set(data.deploymentIds ?? [])];
    const agentIds = [...new Set(data.agentIds ?? [])];
    const allowedTools = [...new Set(data.allowedTools ?? [])];

    if (data.toolMode === "allowlist" && allowedTools.length === 0) {
      return NextResponse.json(
        { error: "allowedTools is required when toolMode is allowlist" },
        { status: 400 },
      );
    }
    if (data.toolMode !== "allowlist" && allowedTools.length > 0) {
      return NextResponse.json(
        { error: "allowedTools is only valid when toolMode is allowlist" },
        { status: 400 },
      );
    }

    if (deploymentIds.length > 0) {
      const matched = await db.deployment.findMany({
        where: { id: { in: deploymentIds }, workspaceId: scope.id },
        select: { id: true },
      });
      if (matched.length !== deploymentIds.length) {
        return NextResponse.json(
          { error: "One or more deploymentIds are outside this workspace" },
          { status: 400 },
        );
      }
    }

    if (agentIds.length > 0) {
      const matched = await db.agent.findMany({
        where: { id: { in: agentIds }, workspaceId: scope.id },
        select: { id: true },
      });
      if (matched.length !== agentIds.length) {
        return NextResponse.json(
          { error: "One or more agentIds are outside this workspace" },
          { status: 400 },
        );
      }
    }

    const created = await createScopedApiToken({
      userId: user.id,
      workspaceId: scope.id,
      name: data.name,
      deploymentIds,
      agentIds,
      toolMode: data.toolMode,
      allowedTools,
      rpmLimit: data.rpmLimit ?? null,
      expiresAt,
    });

    return NextResponse.json(
      {
        token: created.token,
        record: serializeApiTokenSummary(created.record),
      },
      { status: 201, headers: { "cache-control": "private, no-store" } },
    );
  },
);
