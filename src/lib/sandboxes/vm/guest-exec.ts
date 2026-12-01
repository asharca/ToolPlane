import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createSshSandbox } from "../../../../scripts/ssh-sandbox-adapter.mjs";
import {
  prepareSshRuntime,
  removeSshRuntimeDirectory,
  sshRuntimeDirectory,
} from "../ssh-servers";
import { VmError } from "./config";

export type GuestTarget = {
  id: string;
  workspaceId: string;
  deploymentId: string;
};
const result = z.object({
  exitCode: z.number().int().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  timedOut: z.boolean(),
  truncated: z.boolean(),
  disconnected: z.literal(false),
});

export async function execInGuest(
  target: GuestTarget,
  input: {
    command: string;
    env?: Record<string, string>;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<{
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}> {
  const credentialOwnerId = randomUUID();
  let cancel: (() => void) | undefined;
  try {
    input.signal?.throwIfAborted();
    const { config } = await prepareSshRuntime({
      sandboxId: target.id,
      workspaceId: target.workspaceId,
      deploymentId: target.deploymentId,
      credentialOwnerId,
    });
    const adapter = createSshSandbox(config);
    cancel = () => adapter.close();
    input.signal?.addEventListener("abort", cancel, { once: true });
    input.signal?.throwIfAborted();
    const response = await adapter.callTool(
      "shell_exec",
      { command: input.command, timeoutMs: input.timeoutMs },
      input.env ?? {},
    );
    // shell_exec also sets isError for ordinary nonzero guest exit codes.
    const parsed = result.parse(JSON.parse(response?.content[0]?.text ?? ""));
    return {
      exitCode: parsed.exitCode,
      stdout: parsed.stdout,
      stderr: parsed.stderr,
      timedOut: parsed.timedOut,
      truncated: parsed.truncated,
    };
  } catch (error) {
    input.signal?.throwIfAborted();
    throw error instanceof VmError
      ? error
      : new VmError("VM_HOST_UNAVAILABLE", "ssh.shell_exec", "unavailable");
  } finally {
    if (cancel) input.signal?.removeEventListener("abort", cancel);
    try {
      cancel?.();
    } finally {
      await removeSshRuntimeDirectory(sshRuntimeDirectory(credentialOwnerId));
    }
  }
}
