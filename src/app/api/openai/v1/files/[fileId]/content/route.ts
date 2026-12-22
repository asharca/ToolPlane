import { authenticateExternalUser } from "@/lib/external-apps/auth";
import { downloadExternalFile } from "@/lib/external-apps/files";
import { externalRoute } from "@/lib/external-apps/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = externalRoute(
  "/files/[fileId]/content",
  async (request, context: { params: Promise<{ fileId: string }> }) => {
    const principal = await authenticateExternalUser(request);
    return downloadExternalFile(principal, (await context.params).fileId);
  },
);
