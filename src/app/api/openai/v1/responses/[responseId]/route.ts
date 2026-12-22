import { z } from "zod";
import { authenticateExternalUser } from "@/lib/external-apps/auth";
import {
  externalJson,
  externalRoute,
  streamResponse,
} from "@/lib/external-apps/http";
import { requestError } from "@/lib/external-apps/input";
import { currentResponse, ownedResponse } from "@/lib/external-apps/responses";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

const QuerySchema = z.object({
  stream: z.enum(["true", "false"]).optional(),
  starting_after: z.coerce.number().int().min(0).default(-1),
});

export const GET = externalRoute(
  "/responses/[responseId]",
  async (request, context: { params: Promise<{ responseId: string }> }) => {
    const principal = await authenticateExternalUser(request);
    const query = QuerySchema.safeParse(
      Object.fromEntries(new URL(request.url).searchParams),
    );
    if (!query.success) throw requestError(query.error);
    const { responseId } = await context.params;
    const response = await ownedResponse(principal, responseId);
    return query.data.stream === "true"
      ? streamResponse(principal, response, query.data.starting_after)
      : externalJson(await currentResponse(response));
  },
);
