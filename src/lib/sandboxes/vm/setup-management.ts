import "server-only";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { withLogContext } from "@/lib/observability/context";
import { encryptSecretText } from "@/lib/security/secrets";
import {
  privateJson,
  PRIVATE_HEADERS,
  readSandboxJson,
  RequestBodyError,
} from "../http-body";
import { enqueueSandboxOperation } from "../lifecycle";
import { managedVmWhere } from "./management-access";
import { SETUP_LIMITS, SETUP_SECRET_NAME } from "./computer-contract";
import { runVmLifecycle } from "./lifecycle";
import {
  getComputerSetupView,
  lockSetupSandbox,
  SetupBusyError,
  startManualComputerSetup,
} from "./setup";

const text = (bytes: number) =>
  z
    .string()
    .refine(
      (s) => !/[\0\uD800-\uDFFF]/u.test(s) && Buffer.byteLength(s) <= bytes,
    );
const entrySchema = z.strictObject({
  id: z.union([z.cuid(), z.uuid()]).optional(),
  name: z
    .string()
    .trim()
    .min(1)
    .max(SETUP_LIMITS.name)
    .refine((s) => !/[\p{Cc}\uD800-\uDFFF]/u.test(s)),
  setup: text(SETUP_LIMITS.setupBytes).refine((s) => !!s.trim()),
  check: text(SETUP_LIMITS.checkBytes).nullish(),
});
const editSchema = z.strictObject({
  entries: z.array(entrySchema).max(SETUP_LIMITS.entries),
});
const secretSchema = z.strictObject({
  value: text(SETUP_LIMITS.secretValueBytes).refine((s) => s.length > 0),
});
const editBodyLimit =
  SETUP_LIMITS.entries *
    (SETUP_LIMITS.setupBytes +
      SETUP_LIMITS.checkBytes +
      SETUP_LIMITS.name * 4 +
      200) *
    6 +
  1024;

class SetupRequestError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code);
  }
}

type Action = "get" | "edit" | "run" | "putSecret" | "deleteSecret";

export function handleComputerSetup(
  req: Request,
  { slug, sandboxId, name }: { slug: string; sandboxId: string; name?: string },
  action: Action,
) {
  return withLogContext({ suppressPayload: true }, async () => {
    const secret = action === "putSecret" || action === "deleteSecret";
    const invalid = secret ? "VM_SECRET_INVALID" : "VM_SETUP_INVALID";
    try {
      const where = await managedVmWhere(req, slug, sandboxId);
      if (!where) throw new SetupRequestError("SSH_UNAVAILABLE", 404);
      const authorized = async (tx: Prisma.TransactionClient) => {
        const sandbox = await tx.sandbox.findFirst({
          where,
          select: {
            id: true,
            workspaceId: true,
            deploymentId: true,
            deployment: { select: { status: true } },
          },
        });
        if (!sandbox) throw new SetupRequestError("SSH_UNAVAILABLE", 404);
        return sandbox;
      };
      const target = await authorized(db);
      if (action === "get")
        return privateJson(await getComputerSetupView(sandboxId, db, where));
      if (action === "run") {
        const runId = await startManualComputerSetup(target, {
          authorize: async (tx) => {
            const sandbox = await authorized(tx);
            if (sandbox.deployment.status === "deleting")
              throw new SetupRequestError("VM_NOT_RUNNING", 409);
          },
          wake: async (signal) => {
            const current = await authorized(db);
            if (current.deployment.status === "running") return;
            // Cancellation must be able to release a reservation even when a
            // destructive lifecycle operation owns the queue ahead of this wake.
            const abort = Promise.withResolvers<never>();
            const cancelled = () => abort.reject(new Error("Setup cancelled"));
            signal.throwIfAborted();
            signal.addEventListener("abort", cancelled, { once: true });
            try {
              const ready = await Promise.race([
                abort.promise,
                enqueueSandboxOperation(
                  target.workspaceId,
                  sandboxId,
                  async () => {
                    signal.throwIfAborted();
                    const vm = await db.sandbox.findFirst({
                      where,
                      include: { deployment: true },
                    });
                    if (!vm)
                      throw new SetupRequestError("SSH_UNAVAILABLE", 404);
                    signal.throwIfAborted();
                    if (vm.deployment.status !== "running")
                      await runVmLifecycle(vm, "start");
                    return true;
                  },
                ),
              ]);
              if (!ready) throw new SetupRequestError("VM_NOT_RUNNING", 409);
            } finally {
              signal.removeEventListener("abort", cancelled);
            }
          },
        });
        return privateJson({ runId }, 202);
      }
      if (action === "edit") {
        const input = editSchema.safeParse(
          await readSandboxJson(req, editBodyLimit),
        );
        if (!input.success) throw new SetupRequestError(invalid, 400);
        const entries = input.data.entries;
        return privateJson(
          await db.$transaction(async (tx) => {
            await lockSetupSandbox(tx, target);
            await authorized(tx);
            const existing = new Set(
              (
                await tx.sandboxSetupEntry.findMany({
                  where: { sandbox: where },
                  select: { id: true },
                })
              ).map((entry) => entry.id),
            );
            for (const { id } of entries) {
              if (id && !existing.delete(id))
                throw new SetupRequestError(invalid, 400);
            }
            await tx.sandboxSetupEntry.deleteMany({
              where: { sandbox: where },
            });
            if (entries.length) {
              await tx.sandbox.update({
                where,
                data: {
                  setupEntries: {
                    createMany: {
                      data: entries.map(
                        ({ id, name, setup, check }, position) => ({
                          id,
                          position,
                          name,
                          setup,
                          check: check?.trim() ? check : null,
                        }),
                      ),
                    },
                  },
                },
                select: { id: true },
              });
            }
            return getComputerSetupView(sandboxId, tx, where);
          }),
        );
      }
      if (!name || !SETUP_SECRET_NAME.test(name))
        throw new SetupRequestError(invalid, 400);
      let encryptedValue: string | undefined;
      if (action === "putSecret") {
        const input = secretSchema.safeParse(
          await readSandboxJson(req, SETUP_LIMITS.secretValueBytes * 6 + 128),
        );
        if (!input.success) throw new SetupRequestError(invalid, 400);
        encryptedValue = JSON.stringify(encryptSecretText(input.data.value));
      }
      await db.$transaction(async (tx) => {
        await lockSetupSandbox(tx, target);
        await authorized(tx);
        if (encryptedValue === undefined) {
          await tx.sandboxSecret.deleteMany({
            where: { name, sandbox: where },
          });
          return;
        }
        const names = await tx.sandboxSecret.findMany({
          where: { sandbox: where },
          select: { name: true },
        });
        if (
          names.length >= SETUP_LIMITS.secrets &&
          !names.some((item) => item.name === name)
        )
          throw new SetupRequestError(invalid, 400);
        await tx.sandbox.update({
          where,
          data: {
            secrets: {
              upsert: {
                where: { sandboxId_name: { sandboxId, name } },
                create: { name, encryptedValue },
                update: { encryptedValue },
              },
            },
          },
          select: { id: true },
        });
      });
      return new Response(null, { status: 204, headers: PRIVATE_HEADERS });
    } catch (error) {
      const failure =
        error instanceof SetupRequestError
          ? error
          : error instanceof RequestBodyError
            ? new SetupRequestError(invalid, 400)
            : error instanceof SetupBusyError
              ? new SetupRequestError("VM_SETUP_BUSY", 409)
              : new SetupRequestError("VM_HOST_UNAVAILABLE", 503);
      return privateJson(
        { error: failure.code, code: failure.code },
        failure.status,
      );
    }
  });
}
