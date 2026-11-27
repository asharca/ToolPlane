import { withRequestLogging } from "@/lib/observability/http";
import {
  resolveLiveDeployment,
  withDeploymentSandboxAccess,
} from "@/lib/process/deployment-gateway";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withRequestLogging(
  "/api/v1/mcp/[deploymentId]/terminal/[sessionId]/resize",
  async function POST(
    req: Request,
    {
      params,
    }: { params: Promise<{ deploymentId: string; sessionId: string }> },
  ) {
    const { deploymentId, sessionId } = await params;
    const resolved = await resolveLiveDeployment(req, deploymentId);
    if ("response" in resolved) return resolved.response;
    return withDeploymentSandboxAccess(
      resolved.dep.sandbox?.id,
      req.signal,
      async () => {
        const body = await req.text();
        const upstream = await fetch(
          `http://127.0.0.1:${resolved.port}/terminal/session/${encodeURIComponent(sessionId)}/resize`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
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
