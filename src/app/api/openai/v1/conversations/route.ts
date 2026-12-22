import { z } from "zod";
import { authenticateExternalUser } from "@/lib/external-apps/auth";
import { createExternalConversation } from "@/lib/external-apps/conversations";
import {
  externalJson,
  externalRoute,
  readExternalBody,
} from "@/lib/external-apps/http";
import { MetadataSchema } from "@/lib/external-apps/input";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BodySchema = z.object({ metadata: MetadataSchema.nullish() }).strict();

export const POST = externalRoute("/conversations", async (request) => {
  const principal = await authenticateExternalUser(request);
  // The SDK sends no body at all when there is nothing to set.
  const body =
    request.body && request.headers.get("content-length") !== "0"
      ? await readExternalBody(request, BodySchema)
      : {};
  return externalJson(
    await createExternalConversation(principal, body.metadata ?? undefined),
  );
});
