import "server-only";

import { revalidatePath } from "next/cache";
import { providerModelIds } from "@/lib/agents/model";
import { parseProviderCredential } from "@/lib/agents/provider-credentials";
import { setProviderModels } from "@/lib/agents/provider-mutations";
import {
  fetchProviderModels,
  type ProviderModelFetchConfig,
  type ProviderModelFetchResult,
} from "@/lib/agents/models-fetch";
export function revalidateProviderViews(slug: string) {
  for (const path of [
    "agents",
    "chat",
    "knowledge",
    "providers",
    "settings",
    "settings/providers",
  ]) {
    revalidatePath(`/app/${slug}/${path}`);
  }
}

type ProviderModelFetchFailure = Exclude<
  ProviderModelFetchResult,
  { ok: true }
>;

/** Returns null on success, or why the provider's model list is unavailable. */
export async function refreshProviderModels(
  workspaceId: string,
  providerId: string,
  provider: ProviderModelFetchConfig & { name: string },
): Promise<ProviderModelFetchFailure | null> {
  const builtinModels = providerModelIds(provider);
  if (builtinModels && (builtinModels.length > 0 || !provider.baseUrl.trim())) {
    await setProviderModels(workspaceId, providerId, builtinModels);
    return null;
  }
  const credential = parseProviderCredential(provider.apiKey);
  const resolvedKey =
    credential?.type === "oauth"
      ? credential.access
      : (credential?.key ?? provider.apiKey);
  const result = await fetchProviderModels({
    ...provider,
    apiKey: resolvedKey,
  });
  if (!result.ok) return result;
  await setProviderModels(workspaceId, providerId, result.models);
  return null;
}
