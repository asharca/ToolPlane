import { withRequestLogging } from "@/lib/observability/http";
import { AgentApiError, errorResponse } from "@/lib/agents/public-api/errors";
import { createAgentRequestId } from "@/lib/agents/public-api/ids";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = withRequestLogging(
  "/api/openai/v1/chat/completions",
  async () =>
    errorResponse(
      new AgentApiError(
        "runtime_unavailable",
        "Chat Completions is not available. Create an external app and use the Responses API at /api/openai/v1/responses.",
        410,
      ),
      createAgentRequestId(),
    ),
);
