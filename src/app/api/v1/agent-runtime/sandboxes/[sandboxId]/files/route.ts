import { withRequestLogging } from "@/lib/observability/http";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  agentRuntimeTokenFromRequest,
  bindRuntimeLogContext,
} from "@/lib/agents/runtime-access";
import { resolveAgentRuntimeGrant } from "@/lib/agents/runtime-grant";
import {
  formatAttachmentByteLimit,
  maxAgentAttachmentBytes,
} from "@/lib/agents/attachment-limits";
import { dispatchSandboxFileTransfer } from "@/lib/sandboxes/tool-dispatch";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

function safeTransferPath(value: string | null): string | null {
  if (
    !value ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.includes("\\")
  )
    return null;
  if (
    Buffer.byteLength(value, "utf8") > 1_000 ||
    /[^\x20-\x7e\u0080-\uFFFF]/.test(value)
  )
    return null;
  const segments = value.split("/");
  if (
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        Buffer.byteLength(segment, "utf8") > 255,
    )
  )
    return null;
  return value;
}

function parseByteHeader(raw: string | null): number | null {
  if (raw === null) return null;
  if (!/^\d+$/.test(raw)) return Number.NaN;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : Number.NaN;
}

async function handleTransfer(
  req: Request,
  sandboxId: string,
  direction: "pull" | "push",
): Promise<Response> {
  const token = await agentRuntimeTokenFromRequest(req);
  if (!token)
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!token.externalSandboxIds?.includes(sandboxId))
    return NextResponse.json(
      { error: "sandbox is outside the runtime grant" },
      { status: 403 },
    );
  const grant = await resolveAgentRuntimeGrant(token);
  if (!grant)
    return NextResponse.json(
      { error: "runtime grant is no longer valid" },
      { status: 403 },
    );
  bindRuntimeLogContext(token);

  const path = safeTransferPath(new URL(req.url).searchParams.get("path"));
  if (!path)
    return NextResponse.json(
      { error: "A safe relative path is required." },
      { status: 400 },
    );

  const allowed = grant.externalSandboxTools[sandboxId];
  const sandbox = allowed
    ? await db.sandbox.findFirst({
        where: { id: sandboxId, workspaceId: token.workspaceId },
        select: {
          id: true,
          kind: true,
          config: true,
          workspaceId: true,
          deploymentId: true,
          deployment: {
            select: {
              status: true,
              mcpToolExposure: true,
              mcpAllowedTools: true,
            },
          },
        },
      })
    : null;
  if (!sandbox || !allowed)
    return NextResponse.json(
      { error: "Sandbox detached or grant revoked" },
      { status: 403 },
    );

  const maxBytes = await maxAgentAttachmentBytes();
  if (direction === "push") {
    const contentLength = parseByteHeader(req.headers.get("content-length"));
    const announcedSize = parseByteHeader(
      req.headers.get("x-toolplane-announced-size"),
    );
    if (Number.isNaN(contentLength) || Number.isNaN(announcedSize))
      return NextResponse.json(
        { error: "Invalid file size header." },
        { status: 400 },
      );
    const announced = Math.max(contentLength ?? 0, announcedSize ?? 0);
    if (announced > maxBytes)
      return NextResponse.json(
        {
          error: `File exceeds the ${formatAttachmentByteLimit(maxBytes)} limit.`,
        },
        { status: 413 },
      );
  }

  const toolName = direction === "pull" ? "download_file" : "write_file";
  return dispatchSandboxFileTransfer({
    sandbox,
    allowed,
    direction,
    path,
    maxBytes,
    req,
    authorizeWake: async () =>
      Boolean(
        (await resolveAgentRuntimeGrant(token))?.externalSandboxTools[
          sandboxId
        ]?.some((name) => name === toolName),
      ),
  });
}

/** Session-scoped binary file transfer to or from one attached external sandbox. */
export const GET = withRequestLogging(
  "/api/v1/agent-runtime/sandboxes/[sandboxId]/files",
  async function GET(
    req: Request,
    { params }: { params: Promise<{ sandboxId: string }> },
  ) {
    const { sandboxId } = await params;
    return handleTransfer(req, sandboxId, "pull");
  },
);

export const PUT = withRequestLogging(
  "/api/v1/agent-runtime/sandboxes/[sandboxId]/files",
  async function PUT(
    req: Request,
    { params }: { params: Promise<{ sandboxId: string }> },
  ) {
    const { sandboxId } = await params;
    return handleTransfer(req, sandboxId, "push");
  },
);
