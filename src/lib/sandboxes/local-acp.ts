import "server-only";
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { z } from "zod";
import { runtimeAbortSignal } from "@/lib/runtime/ownership-state";
import { observeWorkspaceStreamRevocation } from "@/lib/workspace/access-stream";
import { beginWorkspaceOperation } from "@/lib/workspace/operation-gate";

const hello = z.object({
  engine: z.enum(["omp", "claude-code", "codex", "antigravity"]),
  next: z.uuidv4(),
  capabilities: z.tuple([z.literal("acp_v1")]),
});
const progress = z.enum(["running", "permission", "review"]);
const terminal = z.enum([
  "denied",
  "cancelled",
  "failed",
  "blocked",
  "completed",
  "revoked",
]);
type Status =
  | z.infer<typeof progress>
  | z.infer<typeof terminal>
  | "ready"
  | "confirm"
  | "cancelling"
  | "disconnected"
  | "busy";

export type LocalAcpDevice = {
  id: string;
  name: string;
  engine?: z.infer<typeof hello>["engine"];
  status: Status;
  startId?: string;
  cancelId?: string;
  text?: string;
};

// Device-issued nonces are private to the wire. Work sees a new independent
// one-use ID for each dispatch, even on a fresh connection to the same sandbox.
export class LocalAcpConnection {
  private status: Status = "ready";
  private dispatchId = randomUUID();
  private actor?: string;
  private text?: string;
  private release?: () => void;
  private heartbeat: NodeJS.Timeout;
  private cancelTimeout?: NodeJS.Timeout;
  private gone = false;

  constructor(
    private ws: WebSocket,
    private profile: z.infer<typeof hello>,
    private tokenHash: string,
  ) {
    let alive = true;
    ws.on("pong", () => {
      alive = true;
    });
    this.heartbeat = setInterval(() => {
      if (!alive || ws.readyState !== WebSocket.OPEN) return ws.terminate();
      alive = false;
      ws.ping();
    }, 5000);
    this.heartbeat.unref();
  }

  view(actor: string, tokenHash: string): Omit<LocalAcpDevice, "id" | "name"> {
    if (this.tokenHash !== tokenHash) return { status: "revoked" };
    const mine = this.actor === actor;
    return {
      engine: this.profile.engine,
      status: mine || this.gone ? this.status : this.release ? "busy" : "ready",
      startId: !this.gone && !this.release ? this.dispatchId : undefined,
      cancelId:
        mine && this.release && this.status !== "cancelling"
          ? this.dispatchId
          : undefined,
      text: mine ? this.text : undefined,
    };
  }

  run(
    workspaceId: string,
    actor: string,
    tokenHash: string,
    id: string,
    prompt: string,
    authorized: () => Promise<boolean>,
  ) {
    if (
      this.gone ||
      this.release ||
      this.dispatchId !== id ||
      this.tokenHash !== tokenHash ||
      this.ws.readyState !== WebSocket.OPEN
    )
      return false;
    const release = beginWorkspaceOperation(workspaceId);
    if (!release) return false;
    this.actor = actor;
    this.status = "confirm";
    this.text = undefined;
    const revoke = () => {
      if (this.dispatchId === id) this.disconnect(true);
    };
    const off = observeWorkspaceStreamRevocation(workspaceId, actor, revoke);
    const signal = runtimeAbortSignal();
    signal?.addEventListener("abort", revoke, { once: true });
    let checking = false;
    const check = setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        if (!(await authorized())) revoke();
      } catch {
        revoke();
      } finally {
        checking = false;
      }
    }, 5000);
    this.release = () => {
      this.release = undefined;
      clearTimeout(this.cancelTimeout);
      clearInterval(check);
      signal?.removeEventListener("abort", revoke);
      off();
      release();
    };
    this.ws.send(
      JSON.stringify({ type: "acp_run", id: this.profile.next, prompt }),
    );
    return true;
  }

  cancel(actor: string, tokenHash: string, id: string) {
    if (
      !this.release ||
      this.dispatchId !== id ||
      this.actor !== actor ||
      this.tokenHash !== tokenHash ||
      this.status === "cancelling"
    )
      return false;
    this.status = "cancelling";
    this.ws.send(JSON.stringify({ type: "acp_cancel", id: this.profile.next }));
    this.cancelTimeout = setTimeout(() => this.ws.terminate(), 5000);
    return true;
  }

  receive(message: Record<string, unknown>) {
    if (
      !this.release ||
      message.type !== "acp_state" ||
      message.id !== this.profile.next
    )
      return;
    const update = progress.safeParse(message.status);
    if (update.success) {
      if (this.status !== "cancelling") this.status = update.data;
      return;
    }
    const result = terminal.safeParse(message.status);
    const next = z.uuidv4().safeParse(message.next);
    if (!result.success || !next.success || next.data === this.profile.next)
      return this.disconnect(false);
    if (result.data === "revoked") return this.disconnect(true);
    this.status = this.status === "cancelling" ? "cancelled" : result.data;
    if (this.status === "completed") {
      if (
        typeof message.text === "string" &&
        message.text.length <= 128_000 &&
        message.text.trim()
      )
        this.text = message.text;
      else this.status = "failed";
    }
    this.profile.next = next.data;
    this.dispatchId = randomUUID();
    this.release?.();
  }

  disconnect(revoked: boolean) {
    if (this.gone) return;
    this.gone = true;
    this.status = revoked ? "revoked" : "disconnected";
    this.text = undefined;
    clearInterval(this.heartbeat);
    this.release?.();
    if (this.ws.readyState === WebSocket.OPEN)
      this.ws.close(revoked ? 4001 : 4000);
  }
}

export function openLocalAcp(
  ws: WebSocket,
  message: unknown,
  tokenHash: string,
) {
  const parsed = hello.safeParse(message);
  return parsed.success
    ? new LocalAcpConnection(ws, parsed.data, tokenHash)
    : null;
}
