/** Shared request/response shapes for computer (KVM sandbox) management APIs. */

export const SETUP_TEMPLATE_IDS = [
  "desktop",
  "node",
  "python",
  "docker",
] as const;
export type SetupTemplateId = (typeof SETUP_TEMPLATE_IDS)[number];

export const SETUP_LIMITS = {
  entries: 20,
  name: 80,
  setupBytes: 64 * 1024,
  checkBytes: 16 * 1024,
  /** Per-entry wall clock limit. */
  entryTimeoutMs: 30 * 60 * 1000,
  /** Redacted output tail kept per entry. */
  outputBytes: 64 * 1024,
  secrets: 32,
  secretValueBytes: 16 * 1024,
} as const;

export const SETUP_SECRET_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;

/** Entry names come from `console.sandboxes.setupTemplate.<id>` in the creator's locale. */
export type SetupTemplate = {
  id: SetupTemplateId;
  setup: string;
  check: string;
};

export type SetupEntryInput = {
  /** Present when editing an existing entry. */
  id?: string;
  name: string;
  setup: string;
  check?: string | null;
};

export type SetupEntryView = {
  id: string;
  name: string;
  setup: string;
  check: string | null;
};

export type SetupTrigger = "first_boot" | "rebuild" | "boot" | "manual";
export type SetupRunStatus = "running" | "succeeded" | "failed" | "cancelled";
export type SetupResultStatus =
  | "pending"
  | "running"
  | "skipped"
  | "succeeded"
  | "failed"
  | "timed_out"
  | "cancelled";

export type SetupResultView = {
  entryId: string;
  name: string;
  status: SetupResultStatus;
  exitCode: number | null;
  startedAt: string | null;
  finishedAt: string | null;
  /** Redacted tail of combined stdout/stderr. */
  output: string;
};

export type SetupRunView = {
  id: string;
  trigger: SetupTrigger;
  status: SetupRunStatus;
  /** Agent tool calls wait (fail with a readable message) while a blocking run is active. */
  blocking: boolean;
  startedAt: string;
  finishedAt: string | null;
  results: SetupResultView[];
};

/** GET/PUT /api/v1/workspaces/{slug}/sandboxes/{sandboxId}/setup */
export type ComputerSetupView = {
  entries: SetupEntryView[];
  /** Names only; values are write-only. */
  secrets: { name: string; updatedAt: string }[];
  latestRun: SetupRunView | null;
  templates: SetupTemplate[];
};

export type EgressMode = "all" | "allowlist" | "blocklist";
export const EGRESS_LIMITS = { hosts: 200, hostLength: 253 } as const;

/** GET/PUT /api/v1/workspaces/{slug}/sandboxes/{sandboxId}/egress */
export type ComputerEgressView = {
  mode: EgressMode;
  /** Lowercase hostnames; a leading "*." matches every subdomain. */
  hosts: string[];
  /** False when the host egress proxy is unavailable; restricted modes are then refused. */
  proxyAvailable: boolean;
};

/** Public VM facts for UI (from publicVmConfig). */
export type ComputerLayoutView = {
  /** Has a separate /home data disk, so it can be rebuilt. */
  rebuildable: boolean;
  dataDiskGiB: number | null;
  systemDiskGiB: number | null;
};

/** Stable error codes returned as `{ error: code, code }`. */
export const COMPUTER_ERRORS = [
  "VM_SETUP_INVALID",
  "VM_SETUP_BUSY",
  "VM_SECRET_INVALID",
  "VM_REBUILD_UNSUPPORTED",
  "VM_EGRESS_INVALID",
  "VM_EGRESS_PROXY_UNAVAILABLE",
  "VM_DESKTOP_UNAVAILABLE",
  "VM_NOT_RUNNING",
] as const;
export type ComputerErrorCode = (typeof COMPUTER_ERRORS)[number];
