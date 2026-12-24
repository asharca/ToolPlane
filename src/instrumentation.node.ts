import { startRuntimeOwner } from "@/lib/runtime/owner";
import { registerNodeOwned } from "@/lib/runtime/boot";
import { assertSupportedProcessRole, isWebOnlyRole } from "@/lib/runtime/role";

// Next.js startup hook. Runs once when the Node server boots unless running in
// stateless `TOOLPLANE_PROCESS_ROLE=web` mode, where a separate Runtime Daemon
// owns stateful MCP processes, channel runners, and sandboxes.
export async function registerNode() {
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  assertSupportedProcessRole();
  if (isWebOnlyRole()) return;
  await startRuntimeOwner(registerNodeOwned);
}
