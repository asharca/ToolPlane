import { z } from "zod";
import { NextResponse } from "next/server";
import { resolveRequestUser } from "@/lib/auth/request-user";
import { revokeWorkspaceApiToken } from "@/lib/auth/tokens";
import { withRequestLogging } from "@/lib/observability/http";
import { resolveWorkspaceScope } from "@/lib/workspace/scope";

export const runtime = "nodejs";

type Context = { params: Promise<{ slug: string; tokenId: string }> };

const RevokeBodySchema = z
  .object({
    action: z.literal("revoke"),
  })
  .strict();

async function revokeHandler(req: Request, { params }: Context) {
  const user = await resolveRequestUser(req);
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { slug, tokenId } = await params;
  const scope = await resolveWorkspaceScope({ slug }, user.id);
  if (!scope) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  if (req.method === "POST") {
    let raw: unknown;
    try {
      raw = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const parsed = RevokeBodySchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Expected { action: 'revoke' }" },
        { status: 400 },
      );
    }
  }

  const canManageWorkspaceTokens =
    scope.permissions.includes("resources") ||
    scope.permissions.includes("agents");
  const revoked = await revokeWorkspaceApiToken({
    workspaceId: scope.id,
    actorUserId: user.id,
    tokenId,
    canManageWorkspaceTokens,
  });
  if (!revoked) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  return NextResponse.json(
    {
      ok: true,
      id: revoked.id,
      revoked: true,
      revokedAt: revoked.revokedAt.toISOString(),
    },
    { headers: { "cache-control": "private, no-store" } },
  );
}

export const DELETE = withRequestLogging(
  "/api/v1/workspaces/[slug]/tokens/[tokenId]",
  revokeHandler,
);

export const POST = withRequestLogging(
  "/api/v1/workspaces/[slug]/tokens/[tokenId]",
  revokeHandler,
);
