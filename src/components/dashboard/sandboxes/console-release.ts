/**
 * Lets lifecycle controls close a deployment's open console terminals before
 * stop/restart (the server refuses while terminal access is active), and
 * reopen them when the operation did not take effect.
 */
type ConsoleHandle = {
  release: () => Promise<void>;
  restore: () => void;
};

const handles = new Map<string, Set<ConsoleHandle>>();

export function registerSandboxConsole(
  deploymentId: string,
  handle: ConsoleHandle,
): () => void {
  let set = handles.get(deploymentId);
  if (!set) {
    set = new Set();
    handles.set(deploymentId, set);
  }
  set.add(handle);
  return () => {
    set.delete(handle);
    if (set.size === 0 && handles.get(deploymentId) === set)
      handles.delete(deploymentId);
  };
}

export async function releaseSandboxConsoles(
  deploymentId: string,
): Promise<void> {
  await Promise.all(
    [...(handles.get(deploymentId) ?? [])].map((handle) => handle.release()),
  );
}

export function restoreSandboxConsoles(deploymentId: string): void {
  for (const handle of handles.get(deploymentId) ?? []) handle.restore();
}
