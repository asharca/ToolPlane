import "server-only";
import { beginWorkspaceOperation } from "@/lib/workspace/operation-gate";

type McpOperationResult<T> = { accepted: true; value: T } | { accepted: false };

/** Held while preparing a call: other preparations wait, calls in flight do not. */
export type McpDeploymentLease = {
  /** Await before replacing or stopping a process that calls may be using. */
  drainCalls: () => Promise<unknown>;
};

type DeploymentQueue = {
  tail: Promise<void>;
  waiting: number;
  calls: Set<Promise<void>>;
};

const operationGlobal = globalThis as typeof globalThis & {
  __mcpDeploymentQueues?: Map<string, DeploymentQueue>;
};

function queues(): Map<string, DeploymentQueue> {
  operationGlobal.__mcpDeploymentQueues ??= new Map();
  return operationGlobal.__mcpDeploymentQueues;
}

function releaseIdleQueue(deploymentId: string, queue: DeploymentQueue) {
  if (
    queue.waiting === 0 &&
    queue.calls.size === 0 &&
    queues().get(deploymentId) === queue
  )
    queues().delete(deploymentId);
}

/** Runs `work` after every earlier queued operation or preparation. */
function enqueue<T>(
  deploymentId: string,
  work: (queue: DeploymentQueue) => Promise<T>,
): Promise<T> {
  let queue = queues().get(deploymentId);
  if (!queue) {
    queue = { tail: Promise.resolve(), waiting: 0, calls: new Set() };
    queues().set(deploymentId, queue);
  }
  const current = queue;
  current.waiting += 1;
  const result = current.tail.then(() => work(current));
  const finish = () => {
    current.waiting -= 1;
    releaseIdleQueue(deploymentId, current);
  };
  current.tail = result.then(finish, finish);
  return result;
}

// Serialize configuration writes and lifecycle actions for one deployment,
// while also participating in workspace teardown draining. Holding this lock
// through startProcess/killProcess closes the gap between reading required env
// values and enqueuing the corresponding supervisor operation. Calls in flight
// finish first, so an operation never changes a connection under a tool call.
export async function runMcpDeploymentOperation<T>(
  workspaceId: string,
  deploymentId: string,
  operation: () => Promise<T>,
): Promise<McpOperationResult<T>> {
  const releaseWorkspaceOperation = beginWorkspaceOperation(workspaceId);
  if (!releaseWorkspaceOperation) return { accepted: false };
  try {
    const value = await enqueue(deploymentId, async (queue) => {
      await Promise.all(queue.calls);
      return operation();
    });
    return { accepted: true, value };
  } finally {
    releaseWorkspaceOperation();
  }
}

/**
 * Authorizes and connects in the deployment queue, then runs the call outside
 * it: a slow tool must not hold up other sessions of the same MCP.
 */
export async function runMcpDeploymentCall<P, T>(
  workspaceId: string,
  deploymentId: string,
  prepare: (lease: McpDeploymentLease) => Promise<P>,
  call: (prepared: P) => Promise<T>,
): Promise<McpOperationResult<T>> {
  const releaseWorkspaceOperation = beginWorkspaceOperation(workspaceId);
  if (!releaseWorkspaceOperation) return { accepted: false };
  try {
    const { result } = await enqueue(deploymentId, async (queue) => {
      const prepared = await prepare({
        drainCalls: () => Promise.all(queue.calls),
      });
      const result = call(prepared);
      // Registered before the queue advances, so the next operation waits for it.
      const finish = () => {
        queue.calls.delete(active);
        releaseIdleQueue(deploymentId, queue);
      };
      const active: Promise<void> = result.then(finish, finish);
      queue.calls.add(active);
      return { result };
    });
    return { accepted: true, value: await result };
  } finally {
    releaseWorkspaceOperation();
  }
}
