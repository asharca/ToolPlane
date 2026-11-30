"use client";

import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { useTranslations } from "next-intl";
import { apiRequest, type ApiResult } from "@/lib/client/api";
import {
  COMPUTER_ERRORS,
  type ComputerErrorCode,
  type ComputerSetupView,
  type SetupEntryInput,
  type SetupRunView,
} from "@/lib/sandboxes/vm/computer-contract";

const POLL_MS = 3000;
/** A queued manual run may wait for the VM to boot before it appears. */
const EXPECT_RUN_MS = 5 * 60 * 1000;

type Store = {
  url: string;
  view: ComputerSetupView;
  listeners: Set<() => void>;
  timer: number | null;
  expect: { runId: string; until: number } | null;
};

/**
 * One setup view per computer shared by the header status, the setup tab and
 * the screen tab, so a single poller follows an active run.
 */
const stores = new Map<string, Store>();

export function computerApiBase(workspace: string, sandboxId: string) {
  return `/api/v1/workspaces/${encodeURIComponent(workspace)}/sandboxes/${encodeURIComponent(sandboxId)}`;
}

function shouldPoll(store: Store) {
  if (store.view.latestRun?.status === "running") return true;
  const expect = store.expect;
  if (!expect) return false;
  if (store.view.latestRun?.id === expect.runId || Date.now() > expect.until) {
    store.expect = null;
    return false;
  }
  return true;
}

function setView(store: Store, view: ComputerSetupView) {
  store.view = view;
  for (const listener of store.listeners) listener();
  schedule(store);
}

async function fetchView(store: Store) {
  const response = await apiRequest<ComputerSetupView>(store.url, {
    cache: "no-store",
  });
  if (response.ok && response.data) setView(store, response.data);
  return response;
}

function schedule(store: Store) {
  if (store.timer !== null || !store.listeners.size || !shouldPoll(store))
    return;
  store.timer = window.setTimeout(async () => {
    if (document.visibilityState !== "hidden") await fetchView(store);
    store.timer = null;
    schedule(store);
  }, POLL_MS);
}

function newerRun(server: SetupRunView | null, local: SetupRunView | null) {
  if (!server) return false;
  if (!local) return true;
  if (server.id === local.id)
    return local.status === "running" && server.status !== "running";
  return Date.parse(server.startedAt) > Date.parse(local.startedAt);
}

export function useComputerSetup(
  workspace: string,
  sandboxId: string,
  initial: ComputerSetupView,
) {
  const initialRef = useRef(initial);
  initialRef.current = initial;
  const subscribe = useCallback(
    (listener: () => void) => {
      let store = stores.get(sandboxId);
      if (!store) {
        store = {
          url: `${computerApiBase(workspace, sandboxId)}/setup`,
          view: initialRef.current,
          listeners: new Set(),
          timer: null,
          expect: null,
        };
        stores.set(sandboxId, store);
      }
      const current = store;
      current.listeners.add(listener);
      schedule(current);
      return () => {
        current.listeners.delete(listener);
        if (current.listeners.size) return;
        if (current.timer !== null) window.clearTimeout(current.timer);
        current.timer = null;
        if (stores.get(sandboxId) === current) stores.delete(sandboxId);
      };
    },
    [sandboxId, workspace],
  );
  const view = useSyncExternalStore(
    subscribe,
    () => stores.get(sandboxId)?.view ?? initialRef.current,
    () => initialRef.current,
  );

  // Server refreshes (e.g. after a rebuild) can reveal a run this page did not start.
  useEffect(() => {
    const store = stores.get(sandboxId);
    if (store && newerRun(initial.latestRun, store.view.latestRun))
      setView(store, initial);
  }, [initial, sandboxId]);

  const save = useCallback(
    async (
      entries: SetupEntryInput[],
    ): Promise<ApiResult<ComputerSetupView>> => {
      const store = stores.get(sandboxId);
      const response = await apiRequest<ComputerSetupView>(
        `${computerApiBase(workspace, sandboxId)}/setup`,
        { method: "PUT", json: { entries } },
      );
      if (response.ok && response.data && store) setView(store, response.data);
      return response;
    },
    [sandboxId, workspace],
  );

  const run = useCallback(async (): Promise<ApiResult<{ runId: string }>> => {
    const response = await apiRequest<{ runId: string }>(
      `${computerApiBase(workspace, sandboxId)}/setup/runs`,
      { method: "POST" },
    );
    const store = stores.get(sandboxId);
    if (store && response.ok && typeof response.data?.runId === "string") {
      store.expect = {
        runId: response.data.runId,
        until: Date.now() + EXPECT_RUN_MS,
      };
      void fetchView(store);
    }
    return response;
  }, [sandboxId, workspace]);

  const refresh = useCallback(async () => {
    const store = stores.get(sandboxId);
    if (store) await fetchView(store);
  }, [sandboxId]);

  return { view, save, run, refresh };
}

/** Progress of the active run, or null when none is running. */
export function setupRunProgress(run: SetupRunView | null) {
  if (run?.status !== "running") return null;
  const total = run.results.length;
  const index = run.results.findIndex((result) => result.status === "running");
  const done = run.results.filter(
    (result) => result.status !== "pending" && result.status !== "running",
  ).length;
  const current = index >= 0 ? index + 1 : Math.min(done + 1, total);
  return {
    current,
    total,
    name: index >= 0 ? (run.results[index]?.name ?? "") : "",
    blocking: run.blocking,
  };
}

/** Translates COMPUTER_ERRORS codes; anything else uses the given fallback key. */
export function useComputerErrorMessage() {
  const t = useTranslations("console.sandboxes");
  return (code: string, fallback: string) =>
    (COMPUTER_ERRORS as readonly string[]).includes(code)
      ? t(`computerError.${code as ComputerErrorCode}`)
      : t(fallback);
}

/** Elapsed seconds between two instants, or null when unknown. */
export function elapsedSeconds(
  startedAt: string | null,
  finishedAt: string | null,
  now: number | null,
) {
  if (!startedAt) return null;
  const end = finishedAt ? Date.parse(finishedAt) : now;
  if (end === null) return null;
  return Math.max(0, Math.round((end - Date.parse(startedAt)) / 1000));
}
