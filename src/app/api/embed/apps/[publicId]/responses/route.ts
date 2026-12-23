import { z } from "zod";
import {
  readExternalBody,
  streamResponse,
  withExternalAppErrors,
} from "@/lib/external-apps/http";
import { createResponse } from "@/lib/external-apps/responses";
import { authenticateWidgetVisitor } from "@/lib/external-apps/widget";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

type Context = { params: Promise<{ publicId: string }> };

const EmbedResponseBodySchema = z
  .object({
    input: z.string().trim().min(1).max(8_000),
    conversation: z.string().min(1).max(200).nullish(),
  })
  .strict();

export const POST = withExternalAppErrors<Context>(
  "/api/embed/apps/[publicId]/responses",
  async (request, context) => {
    const { publicId } = await context.params;
    const principal = await authenticateWidgetVisitor(request, publicId);
    const input = await readExternalBody(request, EmbedResponseBodySchema);
    const response = await createResponse(
      principal,
      {
        input: input.input,
        conversation: input.conversation ?? null,
        stream: true,
        background: false,
      },
      null,
    );
    return streamResponse(principal, response);
  },
);
