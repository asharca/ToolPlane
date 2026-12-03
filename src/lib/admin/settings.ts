import "server-only";
import type { Prisma } from "@prisma/client";
import { saveAuditedSetting } from "./audited-setting";

import { db } from "@/lib/db";
import {
  DEFAULT_SKILL_IMPORT_SKILLS,
  isValidSkillImportMaxSkills,
} from "@/lib/skills/limits";
import { parseRemoteMcpPrivateHosts } from "../../../scripts/remote-mcp-private-hosts.mjs";
import type { AgentComputerSpec } from "@/lib/agents/computer-types";
import { VmInput } from "@/lib/sandboxes/vm/config";
import { setupTemplateSelection } from "@/lib/sandboxes/vm/setup-templates";
import type { SandboxResourceLimits } from "@/lib/process/spawn-spec";

export const MCP_STARTUP_TIMEOUTS_SETTING_KEY = "mcp.startupTimeouts";
export const PRIVATE_HOSTS_SETTING_KEY = "network.privateHosts";
export const SKILL_IMPORT_MAX_SKILLS_SETTING_KEY = "skills.maxImportSkills";
export const AGENT_CONCURRENCY_SETTING_KEY = "agents.concurrency";
export const AGENT_SANDBOX_AUTO_STOP_SETTING_KEY = "sandboxes.agentAutoStop";
export const VM_SANDBOX_AUTO_STOP_SETTING_KEY = "sandboxes.vmAutoStop";
export const DEFAULT_VM_SANDBOX_IDLE_MINUTES = 15;
export const MIN_VM_SANDBOX_IDLE_MINUTES = 5;
export const MAX_VM_SANDBOX_IDLE_MINUTES = 10_080;
export const SANDBOX_RESOURCES_SETTING_KEY = "sandboxes.resources";
export const DEFAULT_SANDBOX_CPUS = 8;
export const DEFAULT_SANDBOX_MEMORY_GIB = 16;
export const MAX_SANDBOX_CPUS = 128;
export const MAX_SANDBOX_MEMORY_GIB = 1024;
/** Fixed process budget for every Docker sandbox; CPU and memory are admin-set. */
export const SANDBOX_PIDS_LIMIT = 4096;
export const MAX_AGENT_CONCURRENCY = 32;
export const MAX_TOTAL_AGENT_CONCURRENCY = 256;

export type AgentConcurrencySettings = {
  maxPerAgent: number;
  maxTotal: number;
  source: "database" | "default";
};

export function isValidAgentConcurrency(
  maxPerAgent: unknown,
  maxTotal: unknown,
): boolean {
  return (
    typeof maxPerAgent === "number" &&
    typeof maxTotal === "number" &&
    Number.isSafeInteger(maxPerAgent) &&
    Number.isSafeInteger(maxTotal) &&
    maxPerAgent >= 1 &&
    maxPerAgent <= MAX_AGENT_CONCURRENCY &&
    maxTotal >= maxPerAgent &&
    maxTotal <= MAX_TOTAL_AGENT_CONCURRENCY
  );
}

export async function getAgentConcurrencySettings(
  client: Pick<Prisma.TransactionClient, "systemSetting"> = db,
): Promise<AgentConcurrencySettings> {
  const setting = await client.systemSetting.findUnique({
    where: { key: AGENT_CONCURRENCY_SETTING_KEY },
    select: { value: true },
  });
  if (!setting) return { maxPerAgent: 1, maxTotal: 16, source: "default" };
  const parsed = JSON.parse(setting.value);
  if (!isValidAgentConcurrency(parsed?.maxPerAgent, parsed?.maxTotal))
    throw new Error("Invalid Agent concurrency settings.");
  return {
    maxPerAgent: parsed.maxPerAgent,
    maxTotal: parsed.maxTotal,
    source: "database",
  };
}

export async function updateAgentConcurrencySettings(
  maxPerAgent: number,
  maxTotal: number,
  actorId: string,
): Promise<void> {
  if (!isValidAgentConcurrency(maxPerAgent, maxTotal))
    throw new Error("Invalid Agent concurrency settings.");
  await saveAuditedSetting(
    AGENT_CONCURRENCY_SETTING_KEY,
    JSON.stringify({ maxPerAgent, maxTotal }),
    actorId,
  );
}

export async function resetAgentConcurrencySettings(
  actorId: string,
): Promise<void> {
  await saveAuditedSetting(AGENT_CONCURRENCY_SETTING_KEY, null, actorId);
}

export type AgentSandboxAutoStopSettings = {
  enabled: boolean;
  source: "database" | "default";
};

export async function getAgentSandboxAutoStopSettings(
  client: Pick<Prisma.TransactionClient, "systemSetting"> = db,
): Promise<AgentSandboxAutoStopSettings> {
  const setting = await client.systemSetting.findUnique({
    where: { key: AGENT_SANDBOX_AUTO_STOP_SETTING_KEY },
    select: { value: true },
  });
  if (!setting) return { enabled: true, source: "default" };
  const parsed = JSON.parse(setting.value);
  if (typeof parsed?.enabled !== "boolean")
    throw new Error("Invalid Agent sandbox auto-stop settings.");
  return { enabled: parsed.enabled, source: "database" };
}

export async function updateAgentSandboxAutoStopSettings(
  enabled: boolean,
  actorId: string,
): Promise<void> {
  if (typeof enabled !== "boolean")
    throw new Error("Invalid Agent sandbox auto-stop settings.");
  await saveAuditedSetting(
    AGENT_SANDBOX_AUTO_STOP_SETTING_KEY,
    JSON.stringify({ enabled }),
    actorId,
  );
}

export async function resetAgentSandboxAutoStopSettings(
  actorId: string,
): Promise<void> {
  await saveAuditedSetting(AGENT_SANDBOX_AUTO_STOP_SETTING_KEY, null, actorId);
}

export type VmSandboxAutoStopSettings = {
  enabled: boolean;
  idleMinutes: number;
  source: "database" | "default";
};

export function isValidVmSandboxAutoStop(
  enabled: unknown,
  idleMinutes: unknown,
): boolean {
  return (
    typeof enabled === "boolean" &&
    typeof idleMinutes === "number" &&
    Number.isSafeInteger(idleMinutes) &&
    idleMinutes >= MIN_VM_SANDBOX_IDLE_MINUTES &&
    idleMinutes <= MAX_VM_SANDBOX_IDLE_MINUTES
  );
}

export async function getVmSandboxAutoStopSettings(
  client: Pick<Prisma.TransactionClient, "systemSetting"> = db,
): Promise<VmSandboxAutoStopSettings> {
  const setting = await client.systemSetting.findUnique({
    where: { key: VM_SANDBOX_AUTO_STOP_SETTING_KEY },
    select: { value: true },
  });
  if (!setting)
    return {
      enabled: true,
      idleMinutes: DEFAULT_VM_SANDBOX_IDLE_MINUTES,
      source: "default",
    };
  const parsed = JSON.parse(setting.value);
  if (!isValidVmSandboxAutoStop(parsed?.enabled, parsed?.idleMinutes))
    throw new Error("Invalid VM sandbox auto-stop settings.");
  return {
    enabled: parsed.enabled,
    idleMinutes: parsed.idleMinutes,
    source: "database",
  };
}

export async function updateVmSandboxAutoStopSettings(
  enabled: boolean,
  idleMinutes: number,
  actorId: string,
): Promise<void> {
  if (!isValidVmSandboxAutoStop(enabled, idleMinutes))
    throw new Error("Invalid VM sandbox auto-stop settings.");
  await saveAuditedSetting(
    VM_SANDBOX_AUTO_STOP_SETTING_KEY,
    JSON.stringify({ enabled, idleMinutes }),
    actorId,
  );
}

export async function resetVmSandboxAutoStopSettings(
  actorId: string,
): Promise<void> {
  await saveAuditedSetting(VM_SANDBOX_AUTO_STOP_SETTING_KEY, null, actorId);
}

export type SandboxResourceSettings = {
  cpus: number;
  memoryGiB: number;
  source: "database" | "default";
};

export function isValidSandboxResources(
  cpus: unknown,
  memoryGiB: unknown,
): boolean {
  return (
    typeof cpus === "number" &&
    typeof memoryGiB === "number" &&
    Number.isSafeInteger(cpus) &&
    Number.isSafeInteger(memoryGiB) &&
    cpus >= 1 &&
    cpus <= MAX_SANDBOX_CPUS &&
    memoryGiB >= 1 &&
    memoryGiB <= MAX_SANDBOX_MEMORY_GIB
  );
}

/** CPU and memory of every Docker sandbox, applied when the sandbox starts. */
export async function getSandboxResourceSettings(
  client: Pick<Prisma.TransactionClient, "systemSetting"> = db,
): Promise<SandboxResourceSettings> {
  const setting = await client.systemSetting.findUnique({
    where: { key: SANDBOX_RESOURCES_SETTING_KEY },
    select: { value: true },
  });
  if (!setting)
    return {
      cpus: DEFAULT_SANDBOX_CPUS,
      memoryGiB: DEFAULT_SANDBOX_MEMORY_GIB,
      source: "default",
    };
  const parsed = JSON.parse(setting.value);
  if (!isValidSandboxResources(parsed?.cpus, parsed?.memoryGiB))
    throw new Error("Invalid sandbox resource settings.");
  return { cpus: parsed.cpus, memoryGiB: parsed.memoryGiB, source: "database" };
}

export function sandboxResourceLimits(
  settings: Pick<SandboxResourceSettings, "cpus" | "memoryGiB">,
): SandboxResourceLimits {
  return {
    cpus: settings.cpus,
    memoryBytes: settings.memoryGiB * 1024 ** 3,
    pidsLimit: SANDBOX_PIDS_LIMIT,
  };
}

export async function updateSandboxResourceSettings(
  cpus: number,
  memoryGiB: number,
  actorId: string,
): Promise<void> {
  if (!isValidSandboxResources(cpus, memoryGiB))
    throw new Error("Invalid sandbox resource settings.");
  await saveAuditedSetting(
    SANDBOX_RESOURCES_SETTING_KEY,
    JSON.stringify({ cpus, memoryGiB }),
    actorId,
  );
}

export async function resetSandboxResourceSettings(
  actorId: string,
): Promise<void> {
  await saveAuditedSetting(SANDBOX_RESOURCES_SETTING_KEY, null, actorId);
}

export const AGENT_COMPUTER_DEFAULTS_SETTING_KEY = "agents.computerDefaults";
const agentComputerDefaultsSchema = VmInput.omit({ name: true })
  .required()
  .extend({ templates: setupTemplateSelection.unwrap() })
  .strict();
const DEFAULT_AGENT_COMPUTER: AgentComputerSpec = {
  cpus: 4,
  memoryGiB: 8,
  diskGiB: 50,
  templates: [],
};

/** Hardware and setup templates of every new Agent computer; users only toggle it. */
export async function getAgentComputerDefaults(
  client: Pick<Prisma.TransactionClient, "systemSetting"> = db,
): Promise<AgentComputerSpec & { source: "database" | "default" }> {
  const setting = await client.systemSetting.findUnique({
    where: { key: AGENT_COMPUTER_DEFAULTS_SETTING_KEY },
    select: { value: true },
  });
  if (!setting) return { ...DEFAULT_AGENT_COMPUTER, source: "default" };
  const parsed = agentComputerDefaultsSchema.safeParse(
    JSON.parse(setting.value),
  );
  if (!parsed.success) throw new Error("Invalid Agent computer defaults.");
  return { ...parsed.data, source: "database" };
}

export function parseAgentComputerDefaults(
  value: unknown,
): AgentComputerSpec | null {
  const parsed = agentComputerDefaultsSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export async function updateAgentComputerDefaults(
  spec: AgentComputerSpec,
  actorId: string,
): Promise<void> {
  await saveAuditedSetting(
    AGENT_COMPUTER_DEFAULTS_SETTING_KEY,
    JSON.stringify(agentComputerDefaultsSchema.parse(spec)),
    actorId,
  );
}

export async function resetAgentComputerDefaults(
  actorId: string,
): Promise<void> {
  await saveAuditedSetting(AGENT_COMPUTER_DEFAULTS_SETTING_KEY, null, actorId);
}

export const DEFAULT_MCP_STARTUP_IDLE_TIMEOUT_MS = 90_000;
export const DEFAULT_MCP_STARTUP_MAX_TIMEOUT_MS = 5 * 60_000;
export const MIN_MCP_STARTUP_TIMEOUT_MS = 1_000;
export const MAX_MCP_STARTUP_TIMEOUT_MS = 30 * 60_000;

export type McpStartupTimeoutSettings = {
  idleTimeoutMs: number;
  maxTimeoutMs: number;
  source: "database" | "environment" | "default";
};

export type SkillImportSettings = {
  maxSkills: number;
};

export type PrivateHostsSettings = {
  value: string;
  source: "database" | "environment" | "default";
};

function validMcpStartupTimeout(value: unknown): number | null {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return null;
  if (
    parsed < MIN_MCP_STARTUP_TIMEOUT_MS ||
    parsed > MAX_MCP_STARTUP_TIMEOUT_MS
  )
    return null;
  return parsed;
}

export function isValidMcpStartupTimeouts(
  idleTimeoutMs: unknown,
  maxTimeoutMs: unknown,
): boolean {
  const idle = validMcpStartupTimeout(idleTimeoutMs);
  const max = validMcpStartupTimeout(maxTimeoutMs);
  return idle !== null && max !== null && max >= idle;
}

function environmentTimeout(
  primary: string | undefined,
  legacy: string | undefined,
  fallback: number,
): { value: number; configured: boolean } {
  const configured =
    validMcpStartupTimeout(primary) ?? validMcpStartupTimeout(legacy);
  return configured === null
    ? { value: fallback, configured: false }
    : { value: configured, configured: true };
}

export function environmentMcpStartupTimeoutSettings(): McpStartupTimeoutSettings {
  const idle = environmentTimeout(
    process.env.TOOLPLANE_MCP_STARTUP_IDLE_TIMEOUT_MS,
    process.env.MCP_STARTUP_IDLE_TIMEOUT_MS,
    DEFAULT_MCP_STARTUP_IDLE_TIMEOUT_MS,
  );
  const max = environmentTimeout(
    process.env.TOOLPLANE_MCP_STARTUP_MAX_TIMEOUT_MS,
    process.env.MCP_STARTUP_MAX_TIMEOUT_MS,
    DEFAULT_MCP_STARTUP_MAX_TIMEOUT_MS,
  );

  if (!isValidMcpStartupTimeouts(idle.value, max.value)) {
    return {
      idleTimeoutMs: DEFAULT_MCP_STARTUP_IDLE_TIMEOUT_MS,
      maxTimeoutMs: DEFAULT_MCP_STARTUP_MAX_TIMEOUT_MS,
      source: "default",
    };
  }

  return {
    idleTimeoutMs: idle.value,
    maxTimeoutMs: max.value,
    source: idle.configured || max.configured ? "environment" : "default",
  };
}

function parseMcpStartupTimeoutSettings(
  value?: string | null,
): Omit<McpStartupTimeoutSettings, "source"> | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as {
      idleTimeoutMs?: unknown;
      maxTimeoutMs?: unknown;
    };
    const idleTimeoutMs = validMcpStartupTimeout(parsed?.idleTimeoutMs);
    const maxTimeoutMs = validMcpStartupTimeout(parsed?.maxTimeoutMs);
    if (
      idleTimeoutMs === null ||
      maxTimeoutMs === null ||
      maxTimeoutMs < idleTimeoutMs
    )
      return null;
    return {
      idleTimeoutMs,
      maxTimeoutMs,
    };
  } catch {
    return null;
  }
}

// Read through to Postgres so a saved administrator override applies to the
// next import on every app instance.
export async function getSkillImportSettings(): Promise<SkillImportSettings> {
  try {
    const setting = await db.systemSetting.findUnique({
      where: { key: SKILL_IMPORT_MAX_SKILLS_SETTING_KEY },
      select: { value: true },
    });
    const maxSkills = Number(setting?.value);
    return {
      maxSkills: isValidSkillImportMaxSkills(maxSkills)
        ? maxSkills
        : DEFAULT_SKILL_IMPORT_SKILLS,
    };
  } catch {
    // A rolling deploy may briefly run before the shared settings table exists.
    return { maxSkills: DEFAULT_SKILL_IMPORT_SKILLS };
  }
}

export async function updateSkillImportSettings(
  maxSkills: number,
  actorId = "system",
): Promise<SkillImportSettings> {
  if (!isValidSkillImportMaxSkills(maxSkills)) {
    throw new Error("Invalid skill import maximum.");
  }
  await saveAuditedSetting(
    SKILL_IMPORT_MAX_SKILLS_SETTING_KEY,
    String(maxSkills),
    actorId,
  );
  return { maxSkills };
}

// Resolve this for every MCP bridge launch so a newly saved admin override
// applies to the next start, including on another app instance.
export async function resolveMcpStartupTimeoutSettings(): Promise<McpStartupTimeoutSettings> {
  try {
    const setting = await db.systemSetting.findUnique({
      where: { key: MCP_STARTUP_TIMEOUTS_SETTING_KEY },
      select: { value: true },
    });
    const parsed = parseMcpStartupTimeoutSettings(setting?.value);
    if (parsed) return { ...parsed, source: "database" };
  } catch {
    // A rolling deploy may briefly run before the shared settings table exists.
  }
  return environmentMcpStartupTimeoutSettings();
}

export async function updateMcpStartupTimeoutSettings(
  idleTimeoutMs: number,
  maxTimeoutMs: number,
  actorId = "system",
): Promise<McpStartupTimeoutSettings> {
  if (!isValidMcpStartupTimeouts(idleTimeoutMs, maxTimeoutMs)) {
    throw new Error("Invalid MCP startup timeouts.");
  }
  const value = JSON.stringify({ idleTimeoutMs, maxTimeoutMs });
  await saveAuditedSetting(MCP_STARTUP_TIMEOUTS_SETTING_KEY, value, actorId);
  return { idleTimeoutMs, maxTimeoutMs, source: "database" };
}

export async function resetMcpStartupTimeoutSettings(
  actorId = "system",
): Promise<void> {
  await saveAuditedSetting(MCP_STARTUP_TIMEOUTS_SETTING_KEY, null, actorId);
}

function environmentPrivateHostsSettings(): PrivateHostsSettings {
  const parsed = parseRemoteMcpPrivateHosts(
    process.env.TOOLPLANE_PRIVATE_HOSTS ?? "",
  );
  return parsed?.value
    ? { value: parsed.value, source: "environment" }
    : { value: "", source: "default" };
}

// Read on every SSH connection, Remote MCP launch and A2A file download so policy applies
// to the next connection on every instance. Workspace members cannot widen it.
export async function resolvePrivateHostsSettings(): Promise<PrivateHostsSettings> {
  try {
    const setting = await db.systemSetting.findUnique({
      where: { key: PRIVATE_HOSTS_SETTING_KEY },
      select: { value: true },
    });
    if (setting) {
      const parsed = parseRemoteMcpPrivateHosts(setting.value);
      // A malformed persisted override must not fall back to a permissive env.
      return { value: parsed?.value ?? "", source: "database" };
    }
  } catch {
    // Do not widen a saved administrator policy when Postgres is unavailable.
    return { value: "", source: "default" };
  }
  return environmentPrivateHostsSettings();
}

export async function updatePrivateHostsSettings(
  value: string,
  actorId = "system",
): Promise<PrivateHostsSettings> {
  const parsed = parseRemoteMcpPrivateHosts(value);
  if (!parsed) throw new Error("Invalid private host allowlist.");
  await saveAuditedSetting(PRIVATE_HOSTS_SETTING_KEY, parsed.value, actorId);
  return { value: parsed.value, source: "database" };
}

export async function resetPrivateHostsSettings(
  actorId = "system",
): Promise<void> {
  await saveAuditedSetting(PRIVATE_HOSTS_SETTING_KEY, null, actorId);
}
