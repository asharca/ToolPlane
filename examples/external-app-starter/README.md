# ToolPlane External App Starter

Minimal backend integration template demonstrating how an external application talks to ToolPlane through the official OpenAI Responses SDK and handles signed Agent tool-approval webhooks.

## Quickstart

1. Copy `.env.example` to `.env` and fill in your `TOOLPLANE_EXTERNAL_APP_KEY` and `TOOLPLANE_APPROVAL_WEBHOOK_SECRET`.
2. Install dependencies with `pnpm install` and start the starter server with `pnpm dev`.
3. Send a user turn:

```bash
curl -X POST http://127.0.0.1:4100/chat \
  -H 'content-type: application/json' \
  -d '{"endUserId":"user-42","message":"Hello!"}'
```

4. Configure your External App's `approvalWebhookUrl` in ToolPlane to `https://your-host/webhooks/toolplane-approval` with the matching HMAC secret. Incoming `tool_approval.requested` events are verified via `X-ToolPlane-Signature-256` and resolved via `POST /api/v1/external-apps/approvals/:approvalId/decide`.
