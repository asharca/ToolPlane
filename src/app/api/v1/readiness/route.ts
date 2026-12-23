import { checkRuntimeReadiness } from "@/lib/runtime/ownership-state";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const status = await checkRuntimeReadiness();
  return Response.json(
    {
      ready: status.ready,
      role: status.role,
      runtime: status.runtime,
      ...(status.nodeId ? { nodeId: status.nodeId } : {}),
    },
    {
      status: status.ready ? 200 : 503,
      headers: {
        "cache-control": "no-store",
        ...(status.ready ? {} : { "Retry-After": "5" }),
      },
    },
  );
}
