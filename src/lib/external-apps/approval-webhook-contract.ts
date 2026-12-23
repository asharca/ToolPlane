export type ExternalAppApprovalWebhookConfig = {
  approvalWebhookUrl: string | null;
  hasSecret: boolean;
};

export type ExternalAppApprovalWebhookPayload = {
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

export type ExternalAppApprovalDispatchInput = {
  appId: string;
  workspaceId: string;
  agentId: string;
  approvalId: string;
  taskId: string;
  conversationId: string | null;
  toolName: string;
  argumentSummary: string;
  shortCode: string;
  expiresAt: Date;
};

export type ExternalAppApprovalDispatchResult = {
  configured: boolean;
  dispatched: boolean;
  httpStatus?: number;
  error?: string;
};

export type ExternalAppApprovalHook = (
  input: ExternalAppApprovalDispatchInput,
) => Promise<ExternalAppApprovalDispatchResult>;

const APPROVAL_HOOK_SYMBOL = Symbol.for(
  "toolplane.externalApp.approvalWebhookHook.v1",
);

type HookRegistry = {
  [APPROVAL_HOOK_SYMBOL]?: ExternalAppApprovalHook;
};

export function registerExternalAppApprovalHook(
  hook: ExternalAppApprovalHook | null,
): void {
  const registry = globalThis as unknown as HookRegistry;
  if (hook === null) {
    delete registry[APPROVAL_HOOK_SYMBOL];
    return;
  }
  registry[APPROVAL_HOOK_SYMBOL] = hook;
}

export function getRegisteredExternalAppApprovalHook(): ExternalAppApprovalHook | null {
  const registry = globalThis as unknown as HookRegistry;
  return registry[APPROVAL_HOOK_SYMBOL] ?? null;
}

export async function dispatchExternalAppApprovalIfConfigured(
  input: ExternalAppApprovalDispatchInput,
): Promise<ExternalAppApprovalDispatchResult> {
  let hook = getRegisteredExternalAppApprovalHook();
  if (!hook) {
    try {
      await import("./approval-webhook");
    } catch {
      // Ignore if server-only module cannot load in non-server environments.
    }
    hook = getRegisteredExternalAppApprovalHook();
  }
  if (!hook) {
    return {
      configured: false,
      dispatched: false,
      error: "approval_webhook_hook_unregistered",
    };
  }
  return hook(input);
}
