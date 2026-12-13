import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";

/** One reentrant execution/lifecycle lease per session sandbox. */
type Lease = { sandboxId: string; token: symbol };
type State = {
  owners: Map<string, symbol>;
  context: AsyncLocalStorage<Lease>;
  steps?: Map<string, Promise<void>>;
};
const root = globalThis as typeof globalThis & {
  __sandboxExecutionLeases?: State;
};
// ponytail: process-local leases rely on TP's single runtime owner.
root.__sandboxExecutionLeases ??= {
  owners: new Map(),
  context: new AsyncLocalStorage<Lease>(),
};
const state: State = root.__sandboxExecutionLeases;
state.steps ??= new Map();
const steps = state.steps;
/** An interrupted caller can leave preparation running until its Docker operation settles. */
export function serializeSandboxStep<T>(
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  const result = (steps.get(key) ?? Promise.resolve()).then(operation);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  steps.set(key, tail);
  void tail.then(() => {
    if (steps.get(key) === tail) steps.delete(key);
  });
  return result;
}
export class SandboxExecutionBusyError extends Error {
  constructor() {
    super("The Agent sandbox is already executing another turn.");
  }
}
/** Any session turn or whole-sandbox operation is active. */
export function sandboxExecutionBusy(sandboxId: string): boolean {
  return state.owners.has(sandboxId);
}

export function acquireSandboxExecutionLease(sandboxId: string): () => void {
  const held = state.owners.get(sandboxId);
  if (held) {
    const current = state.context.getStore();
    if (current?.sandboxId === sandboxId && current.token === held)
      return () => undefined;
    throw new SandboxExecutionBusyError();
  }
  const token = Symbol(sandboxId);
  state.owners.set(sandboxId, token);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (state.owners.get(sandboxId) === token) state.owners.delete(sandboxId);
  };
}

export function withSandboxExecutionLease<T>(
  sandboxId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const held = state.owners.get(sandboxId);
  if (held) {
    const current = state.context.getStore();
    if (current?.sandboxId === sandboxId && current.token === held)
      return operation();
    throw new SandboxExecutionBusyError();
  }
  const token = Symbol(sandboxId);
  state.owners.set(sandboxId, token);
  return state.context.run({ sandboxId, token }, async () => {
    try {
      return await operation();
    } finally {
      state.owners.delete(sandboxId);
    }
  });
}
