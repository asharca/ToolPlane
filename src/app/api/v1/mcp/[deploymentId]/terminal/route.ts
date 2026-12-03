import { resolveDedicatedComputerTerminalCredentials } from "@/lib/agents/environment-credentials";
import { withRequestLogging } from "@/lib/observability/http";
import {
  resolveLiveDeployment,
  withDeploymentSandboxAccess,
} from "@/lib/process/deployment-gateway";
import { liveSandboxInternalToken } from "@/lib/process/supervisor";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withRequestLogging(
  "/api/v1/mcp/[deploymentId]/terminal",
  async function POST(
    req: Request,
    { params }: { params: Promise<{ deploymentId: string }> },
  ) {
    const { deploymentId } = await params;
    const resolved = await resolveLiveDeployment(req, deploymentId);
    if ("response" in resolved) return resolved.response;
    const extraEnv =
      resolved.dep.sandbox?.kind === "vm"
        ? await resolveDedicatedComputerTerminalCredentials({
            workspaceId: resolved.dep.workspaceId,
            sandboxId: resolved.dep.sandbox.id,
            actorUserId: resolved.userId,
          })
        : {};
    const internalToken = Object.keys(extraEnv).length
      ? liveSandboxInternalToken(deploymentId)
      : null;
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (internalToken) {
      headers["x-toolplane-internal-token"] = internalToken;
      headers["x-toolplane-sandbox-env"] = Buffer.from(
        JSON.stringify(extraEnv),
        "utf8",
      ).toString("base64");
    }
    return withDeploymentSandboxAccess(
      resolved.dep.sandbox?.id,
      req.signal,
      async () => {
        const body = await req.text();
        const upstream = await fetch(
          `http://127.0.0.1:${resolved.port}/terminal/session`,
          {
            method: "POST",
            headers,
            body: body || "{}",
            signal: AbortSignal.any([req.signal, AbortSignal.timeout(10_000)]),
          },
        );
        return new Response(await upstream.text(), {
          status: upstream.status,
          headers: {
            "content-type":
              upstream.headers.get("content-type") ?? "application/json",
          },
        });
      },
    );
  },
);
