import { defineFailures, type FailureCodeOf } from "@/lib/errors/registry";

export const providerOAuthFailures = defineFailures({
  provider_oauth_unsupported: "This provider does not support browser sign-in.",
  provider_name_required: "Provider name is required.",
  provider_name_taken: "A provider with that name already exists.",
  provider_not_found: "Provider not found.",
  session_not_found: "Login session not found or expired.",
  prompt_not_active: "This login session is not waiting for input.",
  oauth_failed: "Browser sign-in could not be completed. Try again.",
});

export type ProviderOAuthFailureCode = FailureCodeOf<
  typeof providerOAuthFailures
>;

export type ProviderOAuthPrompt = {
  id: string;
  type: "text" | "secret" | "select" | "manual_code";
  message: string;
  placeholder?: string;
  options?: ReadonlyArray<{
    id: string;
    label: string;
    description?: string;
  }>;
};

export type ProviderOAuthUrlInfo = {
  url: string;
  instructions?: string;
};

export type ProviderOAuthDeviceCodeInfo = {
  userCode: string;
  verificationUri: string;
  intervalSeconds?: number;
  expiresInSeconds?: number;
};

export type ProviderOAuthInfoNotice = {
  message: string;
  links?: ReadonlyArray<{ url: string; label?: string }>;
};

export type ProviderOAuthSessionSnapshot = {
  sessionId: string;
  format: string;
  name: string;
  status: "waiting" | "completed" | "failed" | "cancelled";
  authUrl?: ProviderOAuthUrlInfo;
  deviceCode?: ProviderOAuthDeviceCodeInfo;
  info?: ProviderOAuthInfoNotice;
  prompt?: ProviderOAuthPrompt;
  progress: string[];
  errorCode?: ProviderOAuthFailureCode;
  providerId?: string;
  savedAt?: number;
};
