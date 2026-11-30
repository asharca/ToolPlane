import { db } from "@/lib/db";
import { withRequestLogging } from "@/lib/observability/http";
import { privateJson } from "@/lib/sandboxes/http-body";
import { enqueueSandboxOperation } from "@/lib/sandboxes/lifecycle";
import { publicVmConfig, VmError } from "@/lib/sandboxes/vm/config";
import { markVmRebuild, runVmLifecycle } from "@/lib/sandboxes/vm/lifecycle";
import { managedVmWhere } from "@/lib/sandboxes/vm/management-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const failure = (code: string, status: number) =>
  privateJson({ error: code, code }, status);

export const POST = withRequestLogging(
  "/api/v1/workspaces/[slug]/sandboxes/[sandboxId]/rebuild",
  async (
    req,
    { params }: { params: Promise<{ slug: string; sandboxId: string }> },
  ) => {
    const { slug, sandboxId } = await params;
    const where = await managedVmWhere(req, slug, sandboxId);
    const row =
      where &&
      (await db.sandbox.findUnique({
        where,
        select: { workspaceId: true, config: true },
      }));
    if (!where || !row) return failure("SSH_UNAVAILABLE", 404);
    if (!publicVmConfig(row.config).vm?.rebuildable)
      return failure("VM_REBUILD_UNSUPPORTED", 409);

    const accepted = Promise.withResolvers<Response>();
    void enqueueSandboxOperation(row.workspaceId, sandboxId, async () => {
      const current = await db.sandbox.findUnique({
        where,
        include: { deployment: true },
      });
      if (!current) {
        accepted.resolve(failure("SSH_UNAVAILABLE", 404));
        return;
      }
      if (!publicVmConfig(current.config).vm?.rebuildable) {
        accepted.resolve(failure("VM_REBUILD_UNSUPPORTED", 409));
        return;
      }
      const pending = await markVmRebuild(current);
      accepted.resolve(privateJson({}, 202));
      await runVmLifecycle(pending, "rebuild");
    }).then(
      () => accepted.resolve(failure("SSH_UNAVAILABLE", 409)),
      (error) => {
        accepted.resolve(
          failure(
            error instanceof VmError ? error.code : "SSH_UNAVAILABLE",
            409,
          ),
        );
      },
    );
    return accepted.promise;
  },
);
