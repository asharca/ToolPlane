import { createHmac, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import OpenAI from "openai";

const TOOLPLANE_URL = (
  process.env.TOOLPLANE_URL ?? "http://127.0.0.1:3000"
).replace(/\/+$/, "");
const EXTERNAL_APP_KEY = process.env.TOOLPLANE_EXTERNAL_APP_KEY ?? "";
const WEBHOOK_SECRET = process.env.TOOLPLANE_APPROVAL_WEBHOOK_SECRET ?? "";
const PORT = Number(process.env.PORT ?? 4100);
const AUTO_APPROVE_TOOLS = process.env.AUTO_APPROVE_TOOLS === "true";

type ApprovalWebhookPayload = {
  event: "tool_approval.requested";
  approvalId: string;
  appId: string;
  workspaceId: string;
  agentId: string;
  conversationId: string | null;
  taskId: string;
  toolName: string;
  argumentSummary: string;
  shortCode: string;
  expiresAt: string;
  callbackUrl: string;
};

export function createToolPlaneClient(
  endUserId: string,
  options: { baseUrl?: string; apiKey?: string } = {},
) {
  const baseUrl = (options.baseUrl ?? TOOLPLANE_URL).replace(/\/+$/, "");
  const apiKey = options.apiKey ?? EXTERNAL_APP_KEY;
  return new OpenAI({
    apiKey,
    baseURL: `${baseUrl}/api/openai/v1`,
    defaultHeaders: {
      "X-ToolPlane-End-User": endUserId,
    },
  });
}

export function verifyWebhookSignature(
  secret: string,
  rawBody: string,
  signatureHeader: string | undefined,
): boolean {
  if (!secret || !signatureHeader) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signatureHeader.trim(), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 1_048_576) {
      throw new Error("Payload too large");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export async function decideApproval(
  callbackUrl: string,
  decision: "approve" | "deny",
  apiKey = EXTERNAL_APP_KEY,
) {
  const response = await fetch(callbackUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ decision }),
  });
  if (!response.ok) {
    throw new Error(`Approval callback failed with HTTP ${response.status}`);
  }
  return response.json();
}

export function createStarterServer() {
  return createServer(async (req, res) => {
    try {
      if (req.method === "POST" && req.url === "/chat") {
        if (!EXTERNAL_APP_KEY) {
          json(res, 500, { error: "TOOLPLANE_EXTERNAL_APP_KEY is not set" });
          return;
        }
        const raw = await readBody(req);
        const body = JSON.parse(raw) as {
          endUserId?: string;
          message?: string;
          conversationId?: string;
        };
        if (!body.endUserId || !body.message) {
          json(res, 400, { error: "endUserId and message are required" });
          return;
        }
        const client = createToolPlaneClient(body.endUserId);
        const reply = await client.responses.create({
          model: "default",
          input: body.message,
          ...(body.conversationId ? { conversation: body.conversationId } : {}),
        });
        json(res, 200, {
          responseId: reply.id,
          conversationId: reply.conversation?.id ?? null,
          outputText: reply.output_text,
        });
        return;
      }

      if (req.method === "POST" && req.url === "/webhooks/toolplane-approval") {
        const raw = await readBody(req);
        const sig = req.headers["x-toolplane-signature-256"];
        const signature = Array.isArray(sig) ? sig[0] : sig;
        if (
          WEBHOOK_SECRET &&
          !verifyWebhookSignature(WEBHOOK_SECRET, raw, signature)
        ) {
          json(res, 401, { error: "Invalid webhook signature" });
          return;
        }

        const payload = JSON.parse(raw) as ApprovalWebhookPayload;
        if (payload.event !== "tool_approval.requested") {
          json(res, 400, { error: "Unsupported webhook event" });
          return;
        }

        const decision: "approve" | "deny" = AUTO_APPROVE_TOOLS
          ? "approve"
          : "deny";
        await decideApproval(payload.callbackUrl, decision);
        json(res, 200, {
          received: true,
          approvalId: payload.approvalId,
          decision,
        });
        return;
      }

      json(res, 404, { error: "Not found" });
    } catch (error) {
      json(res, 500, {
        error: error instanceof Error ? error.message : "Internal error",
      });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = createStarterServer();
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`External App starter listening on http://127.0.0.1:${PORT}`);
  });
}
