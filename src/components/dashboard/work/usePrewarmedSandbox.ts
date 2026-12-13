"use client";

import { useCallback, useEffect, useState } from "react";
import { apiRequest } from "@/lib/client/api";
import type { WorkItem } from "./work-types";

/** The new session's draft sandbox, which the composer's prewarm already started. */
export function usePrewarmedSandbox(
  agentId: string | null,
  conversationId: string | null,
) {
  const key = agentId && conversationId ? `${agentId}:${conversationId}` : "";
  const [state, setState] = useState<{
    key: string;
    sandbox: WorkItem["sandbox"];
  }>({ key: "", sandbox: null });
  const [reload, setReload] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A reload refetches the same draft.
  useEffect(() => {
    if (!agentId || !conversationId) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ agentId, conversationId });
    void apiRequest<{ sandbox?: WorkItem["sandbox"] }>(
      `/api/v1/work-sessions/prewarm?${query}`,
      { cache: "no-store", signal: controller.signal },
    ).then((result) => {
      if (result.ok)
        setState({
          key: `${agentId}:${conversationId}`,
          sandbox: result.data?.sandbox ?? null,
        });
    });
    return () => controller.abort();
  }, [agentId, conversationId, reload]);
  const refresh = useCallback(() => setReload((current) => current + 1), []);
  return { sandbox: state.key === key ? state.sandbox : null, refresh };
}
