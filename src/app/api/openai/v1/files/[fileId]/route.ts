import { authenticateExternalUser } from "@/lib/external-apps/auth";
import {
  deleteExternalFile,
  readExternalFile,
} from "@/lib/external-apps/files";
import { externalJson, externalRoute } from "@/lib/external-apps/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const path = "/files/[fileId]";
type Context = { params: Promise<{ fileId: string }> };

export const GET = externalRoute(path, async (request, context: Context) => {
  const principal = await authenticateExternalUser(request);
  return externalJson(
    await readExternalFile(principal, (await context.params).fileId),
  );
});

export const DELETE = externalRoute(path, async (request, context: Context) => {
  const principal = await authenticateExternalUser(request);
  return externalJson(
    await deleteExternalFile(principal, (await context.params).fileId),
  );
});
