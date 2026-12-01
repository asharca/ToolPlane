import { db } from "@/lib/db";
import { withRequestLogging } from "@/lib/observability/http";
import {
  privateJson,
  readSandboxJson,
  RequestBodyError,
} from "@/lib/sandboxes/http-body";
import { enqueueSandboxOperation } from "@/lib/sandboxes/lifecycle";
import {
  egressPolicy,
  storedVmAllocation,
  VmError,
} from "@/lib/sandboxes/vm/config";
import { computerEgressView, persistVmEgress } from "@/lib/sandboxes/vm/egress";
import { vmProxyAvailable } from "@/lib/sandboxes/vm/egress-proxy";
import { managedVmWhere } from "@/lib/sandboxes/vm/management-access";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const route = "/api/v1/workspaces/[slug]/sandboxes/[sandboxId]/egress";
type Context = { params: Promise<{ slug: string; sandboxId: string }> };
const failure = (code: string, status: number) =>
  privateJson({ error: code, code }, status);

export const GET = withRequestLogging(
  route,
  async (req, { params }: Context) => {
    const { slug, sandboxId } = await params;
    const where = await managedVmWhere(req, slug, sandboxId);
    const row =
      where &&
      (await db.sandbox.findUnique({ where, select: { config: true } }));
    return row
      ? privateJson(computerEgressView(row.config))
      : failure("SSH_UNAVAILABLE", 404);
  },
);

export const PUT = withRequestLogging(
  route,
  async (req, { params }: Context) => {
    const { slug, sandboxId } = await params;
    const where = await managedVmWhere(req, slug, sandboxId);
    const row =
      where &&
      (await db.sandbox.findUnique({ where, select: { workspaceId: true } }));
    if (!where || !row) return failure("SSH_UNAVAILABLE", 404);
    try {
      const parsed = egressPolicy.safeParse(
        await readSandboxJson(req, 64 * 1024),
      );
      if (!parsed.success) return failure("VM_EGRESS_INVALID", 400);
      const response = await enqueueSandboxOperation(
        row.workspaceId,
        sandboxId,
        async () => {
          const sandbox = await db.sandbox.findUnique({
            where,
            include: { deployment: true },
          });
          if (!sandbox) return failure("SSH_UNAVAILABLE", 404);
          const vm = storedVmAllocation.safeParse(
            (sandbox.config as { vm?: unknown } | null)?.vm,
          );
          if (sandbox.deployment.status === "deleting" || !vm.success)
            return failure("SSH_UNAVAILABLE", 409);
          if (
            !vm.data.egress &&
            !vm.data.egressPending &&
            parsed.data.mode === "all" &&
            !parsed.data.hosts.length
          )
            return privateJson(computerEgressView(sandbox.config));
          if (parsed.data.mode !== "all" && !vmProxyAvailable())
            return failure("VM_EGRESS_PROXY_UNAVAILABLE", 409);
          await persistVmEgress(sandbox, parsed.data);
          return privateJson({
            ...parsed.data,
            proxyAvailable: vmProxyAvailable(),
          });
        },
        "live",
      );
      return response ?? failure("SSH_UNAVAILABLE", 409);
    } catch (error) {
      if (error instanceof RequestBodyError)
        return failure("VM_EGRESS_INVALID", 400);
      return failure(
        error instanceof VmError ? error.code : "SSH_UNAVAILABLE",
        409,
      );
    }
  },
);
