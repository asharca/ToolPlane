import type { VmFailureCode } from "@/components/dashboard/sandboxes/vm";
import type {
  SetupRunStatus,
  SetupTemplateId,
} from "@/lib/sandboxes/vm/computer-contract";

/** An Agent's dedicated KVM computer as shown in its settings. */
export type AgentComputer = {
  sandboxId: string;
  name: string;
  /** Deployment status of the VM sandbox (provisioning, running, stopped, failed, ...). */
  status: string;
  /** Why the last create or boot failed, while the status is `error`. */
  failureCode: VmFailureCode | null;
  cpus: number;
  memoryGiB: number;
  diskGiB: number;
  /** Attached with full access: the "start dedicated computer" switch is on. */
  enabled: boolean;
  /** Number of setup script entries and the latest run's status. */
  setup: { entries: number; latestStatus: SetupRunStatus | null };
};

/** Hardware and initial setup templates; admins set one default for every new computer. */
export type AgentComputerSpec = {
  cpus: number;
  memoryGiB: number;
  diskGiB: number;
  templates: SetupTemplateId[];
};

/** GET/PUT /api/v1/agents/{agentId}/computer response. */
export type AgentComputerState = {
  /** A KVM host is configured on this instance. */
  available: boolean;
  /** The viewer may change this Agent's settings. */
  canManage: boolean;
  /** The viewer may create the first computer (workspace owner or admin). */
  canCreate: boolean;
  /** The viewer may watch and control its screen (workspace owner or admin). */
  canViewScreen: boolean;
  /** The viewer may wake an already-enabled sleeping or errored computer. */
  canWake: boolean;
  /** Null until the first enable creates it. */
  computer: AgentComputer | null;
};

/** Error codes `updateAgentAction` returns for the computer setting. */
export const AGENT_COMPUTER_ERRORS = [
  "AGENT_COMPUTER_FORBIDDEN",
  "AGENT_COMPUTER_UNAVAILABLE",
  "AGENT_COMPUTER_INVALID",
] as const;
