import { authenticateExternalUser } from "@/lib/external-apps/auth";
import {
  listExternalFiles,
  uploadExternalFile,
} from "@/lib/external-apps/files";
import {
  externalJson,
  externalPage,
  externalRoute,
} from "@/lib/external-apps/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 900;

export const GET = externalRoute("/files", async (request) =>
  externalPage(
    request,
    await listExternalFiles(await authenticateExternalUser(request)),
  ),
);

export const POST = externalRoute("/files", async (request) =>
  externalJson(
    await uploadExternalFile(await authenticateExternalUser(request), request),
  ),
);
