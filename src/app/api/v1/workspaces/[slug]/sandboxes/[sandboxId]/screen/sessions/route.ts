import { withRequestLogging } from "@/lib/observability/http";
import { NextResponse } from "next/server";
import { sandboxManagementUser } from "@/lib/sandboxes/mcp-management";
import { beginAgentConversationSandboxAccess } from "@/lib/sandboxes/activity";
import { privateJson } from "@/lib/sandboxes/http-body";
import { execInGuest } from "@/lib/sandboxes/vm/guest-exec";
import { findScreenSandbox, vmScreenRunning } from "@/lib/sandboxes/vm/screen";
import { connectorFromConfig } from "@/lib/sandboxes/connector";
import {
  createConnectorScreenSession,
  createDockerScreenSession,
  createVmScreenSession,
} from "@/lib/sandboxes/connector-broker";
import { dockerSandboxDisplays } from "@/lib/sandboxes/desktop";
import { originFromRequest } from "@/lib/http/origin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "cache-control": "private, no-store" };

export const POST = withRequestLogging(
  "/api/v1/workspaces/[slug]/sandboxes/[sandboxId]/screen/sessions",
  async function POST(
    req: Request,
    { params }: { params: Promise<{ slug: string; sandboxId: string }> },
  ) {
    const { slug, sandboxId } = await params;
    const user = await sandboxManagementUser(req);
    if (!user)
      return NextResponse.json(
        { error: "unauthorized" },
        { status: 401, headers },
      );

    const body = (await req.json().catch(() => null)) as {
      displayId?: unknown;
    } | null;
    const sandbox = await findScreenSandbox(slug, sandboxId, user.id);
    if (!sandbox)
      return privateJson(
        { error: "SSH_UNAVAILABLE", code: "SSH_UNAVAILABLE" },
        404,
      );

    const displayId =
      typeof body?.displayId === "string" ? body.displayId.trim() : "";
    if (!displayId || displayId.length > 128) {
      return NextResponse.json(
        { error: "invalid display id" },
        { status: 400, headers },
      );
    }
    const connector =
      sandbox.kind === "connector" ? connectorFromConfig(sandbox.config) : null;
    if (sandbox.kind === "connector" && !connector)
      return NextResponse.json(
        { error: "connector is not configured" },
        { status: 409, headers },
      );

    try {
      if (sandbox.kind === "vm") {
        if (!vmScreenRunning(sandbox.deploymentId, sandbox.deployment.status))
          return privateJson(
            { error: "VM_NOT_RUNNING", code: "VM_NOT_RUNNING" },
            409,
          );
        if (displayId !== "vm")
          return privateJson(
            { error: "VM_DESKTOP_UNAVAILABLE", code: "VM_DESKTOP_UNAVAILABLE" },
            409,
          );
        const target = {
          id: sandbox.id,
          workspaceId: sandbox.workspaceId,
          deploymentId: sandbox.deploymentId,
        };
        const release = beginAgentConversationSandboxAccess(sandbox.id);
        try {
          const probe = await execInGuest(target, {
            command: "bash -c '</dev/tcp/127.0.0.1/5901'",
            timeoutMs: 5000,
            signal: req.signal,
          });
          if (probe.exitCode !== 0 || probe.timedOut)
            return privateJson(
              {
                error: "VM_DESKTOP_UNAVAILABLE",
                code: "VM_DESKTOP_UNAVAILABLE",
              },
              409,
            );
          const session = await createVmScreenSession(
            { ...target, userId: user.id },
            originFromRequest(req),
          );
          return privateJson(session, 201);
        } finally {
          release();
        }
      }
      if (sandbox.kind === "docker") {
        const displays = await dockerSandboxDisplays(sandbox.id);
        if (
          !displays.some(
            (display) =>
              display.id === displayId && display.transport === "rfb",
          )
        ) {
          return NextResponse.json(
            { error: "screen unavailable" },
            { status: 409, headers },
          );
        }
      }
      const session = connector
        ? await createConnectorScreenSession(
            sandbox.id,
            displayId,
            connector.serverUrl,
          )
        : await createDockerScreenSession(
            sandbox.id,
            displayId,
            originFromRequest(req),
          );
      return NextResponse.json(session, {
        status: 201,
        headers,
      });
    } catch {
      if (sandbox.kind === "vm")
        return privateJson(
          { error: "VM_HOST_UNAVAILABLE", code: "VM_HOST_UNAVAILABLE" },
          503,
        );
      return NextResponse.json(
        { error: "screen unavailable" },
        {
          status: 409,
          headers,
        },
      );
    }
  },
);
