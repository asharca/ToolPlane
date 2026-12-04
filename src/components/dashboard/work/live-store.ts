"use client";

import { useSyncExternalStore } from "react";

/**
 * A streamed value held outside React state, so an increment re-renders only
 * the components that select the part of it they show.
 */
export type LiveStore<T> = {
  get: () => T;
  set: (next: T | ((current: T) => T)) => void;
  subscribe: (listener: () => void) => () => void;
};

export function createLiveStore<T>(initial: T): LiveStore<T> {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next) {
      const resolved =
        typeof next === "function" ? (next as (current: T) => T)(value) : next;
      if (Object.is(resolved, value)) return;
      value = resolved;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * Re-renders when `select` returns a different value. Select stored references
 * or primitives; a selector that builds a new object never settles.
 */
export function useLiveStore<T, S>(
  store: Pick<LiveStore<T>, "get" | "subscribe">,
  select: (value: T) => S,
): S {
  const read = () => select(store.get());
  return useSyncExternalStore(store.subscribe, read, read);
}
