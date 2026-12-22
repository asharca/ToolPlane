import { authenticateExternalUser } from "@/lib/external-apps/auth";
import {
  awaitResponse,
  externalJson,
  externalRoute,
  readExternalBody,
  streamResponse,
} from "@/lib/external-apps/http";
import { ExternalAppError } from "@/lib/external-apps/errors";
import { CreateResponseSchema } from "@/lib/external-apps/input";
import { createResponse, currentResponse } from "@/lib/external-apps/responses";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

export const POST = externalRoute("/responses", async (request) => {
  const principal = await authenticateExternalUser(request);
  const input = await readExternalBody(request, CreateResponseSchema);
  const key = request.headers.get("idempotency-key")?.trim() || null;
  if (key && key.length > 200)
    throw new ExternalAppError("invalid_request", { param: "Idempotency-Key" });
  const response = await createResponse(principal, input, key);
  if (input.stream) return streamResponse(principal, response);
  return input.background
    ? externalJson(await currentResponse(response))
    : awaitResponse(principal, response, request.signal);
});
