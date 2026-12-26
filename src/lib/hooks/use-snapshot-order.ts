"use client";

import { useLayoutEffect, useMemo } from "react";

/** Each visit owns its requests, even when navigating A → B → A. */
export function useSnapshotOrder(scope: string | null) {
  const order = useMemo(() => {
    let issued = 0;
    let applied = 0;
    return {
      scope,
      active: false,
      begin: () => ++issued,
      // A slow network may have several polls in flight. Only a newer commit
      // supersedes a response, so a long round trip cannot starve the view.
      accept(request: number) {
        if (!this.active || request <= applied) return false;
        applied = request;
        return true;
      },
      invalidate() {
        applied = issued;
      },
    };
  }, [scope]);
  useLayoutEffect(() => {
    order.active = true;
    return () => {
      order.active = false;
      order.invalidate();
    };
  }, [order]);
  return order;
}

export function lostConversationAccess(status: number) {
  return status === 401 || status === 403 || status === 404;
}
