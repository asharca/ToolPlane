/** Translation keys in `console.sandboxes` for deployment/sandbox runtime statuses. */
export const DEPLOYMENT_STATUS_LABEL_KEYS: Record<string, string> = {
  running: "statusRunning",
  error: "statusError",
  provisioning: "statusProvisioning",
  copying: "statusCopying",
  copy_failed: "statusCopyInterrupted",
  restoring: "statusRestoring",
  restore_failed: "statusRecoveryRequired",
  restore_cleanup_required: "statusCleanupPending",
  upgrading: "statusUpgrading",
  deleting: "statusDeleting",
  setup_required: "statusSetupRequired",
  sleeping: "statusSleeping",
  stopped: "statusStopped",
  starting: "statusStarting",
  stopping: "statusStopping",
};

/** Resolve the `console.sandboxes` translation key for a runtime status string. */
export function deploymentStatusLabelKey(status: string): string {
  return DEPLOYMENT_STATUS_LABEL_KEYS[status] ?? "statusUnknown";
}
