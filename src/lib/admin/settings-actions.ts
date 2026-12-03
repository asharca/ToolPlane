"use server";

import { actionScope } from "@/lib/workspace/action-scope";
import { logSystemEvent } from "@/lib/observability/system";
import { revalidatePath } from "next/cache";
import { getTranslations } from "next-intl/server";

import { refreshAgentExecutionLimits } from "@/lib/agents/agent-execution-gate";
import {
  MAX_ADMIN_ATTACHMENT_MEGABYTES,
  MIN_ADMIN_ATTACHMENT_MEGABYTES,
  resetAgentAttachmentLimit,
  setAgentAttachmentLimitBytes,
} from "@/lib/agents/attachment-limits";
import {
  isValidAgentConcurrency,
  isValidVmSandboxAutoStop,
  MAX_AGENT_CONCURRENCY,
  MAX_TOTAL_AGENT_CONCURRENCY,
  MAX_VM_SANDBOX_IDLE_MINUTES,
  MIN_VM_SANDBOX_IDLE_MINUTES,
  resetAgentConcurrencySettings,
  resetAgentSandboxAutoStopSettings,
  resetSandboxResourceSettings,
  resetVmSandboxAutoStopSettings,
  isValidSandboxResources,
  MAX_SANDBOX_CPUS,
  MAX_SANDBOX_MEMORY_GIB,
  updateAgentConcurrencySettings,
  updateAgentSandboxAutoStopSettings,
  updateSandboxResourceSettings,
  updateVmSandboxAutoStopSettings,
  isValidMcpStartupTimeouts,
  MAX_MCP_STARTUP_TIMEOUT_MS,
  MIN_MCP_STARTUP_TIMEOUT_MS,
  resetMcpStartupTimeoutSettings,
  resetPrivateHostsSettings,
  updateMcpStartupTimeoutSettings,
  updatePrivateHostsSettings,
  updateSkillImportSettings,
  parseAgentComputerDefaults,
  resetAgentComputerDefaults,
  updateAgentComputerDefaults,
} from "@/lib/admin/settings";
import { parseRemoteMcpPrivateHosts } from "../../../scripts/remote-mcp-private-hosts.mjs";
import {
  isValidSkillImportMaxSkills,
  MAX_SKILL_IMPORT_SKILLS,
  MIN_SKILL_IMPORT_SKILLS,
} from "@/lib/skills/limits";

export type AdminSettingsActionState = { ok?: boolean; error?: string };

function parseWholeNumber(formData: FormData, key: string): number | null {
  const raw = String(formData.get(key) ?? "").trim();
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

export async function updateAgentConcurrencySettingsAction(
  _prev: AdminSettingsActionState,
  formData: FormData,
): Promise<AdminSettingsActionState> {
  const admin = await actionScope({ admin: true });
  const t = await getTranslations("admin");
  try {
    if (formData.get("intent") === "reset") {
      await resetAgentConcurrencySettings(admin.id);
    } else {
      const maxPerAgent = parseWholeNumber(formData, "agentMaxConcurrent");
      const maxTotal = parseWholeNumber(formData, "agentMaxTotalConcurrent");
      if (
        maxPerAgent === null ||
        maxTotal === null ||
        !isValidAgentConcurrency(maxPerAgent, maxTotal)
      ) {
        return {
          error: t("errorAgentConcurrency", {
            perAgent: MAX_AGENT_CONCURRENCY,
            total: MAX_TOTAL_AGENT_CONCURRENCY,
          }),
        };
      }
      await updateAgentConcurrencySettings(maxPerAgent, maxTotal, admin.id);
    }
  } catch (error) {
    logSystemEvent("admin.settings.concurrency_failed", {
      error,
      actorId: admin.id,
    });
    return { error: t("errorActionFailed") };
  }
  refreshAgentExecutionLimits();
  revalidatePath("/admin/settings");
  return { ok: true };
}

export async function updateAgentSandboxAutoStopSettingsAction(
  _prev: AdminSettingsActionState,
  formData: FormData,
): Promise<AdminSettingsActionState> {
  const admin = await actionScope({ admin: true });
  const t = await getTranslations("admin");
  try {
    if (formData.get("intent") === "reset") {
      await resetAgentSandboxAutoStopSettings(admin.id);
    } else {
      const enabled = formData.get("agentSandboxAutoStopEnabled");
      if (enabled !== "true" && enabled !== "false")
        return { error: t("errorActionFailed") };
      await updateAgentSandboxAutoStopSettings(enabled === "true", admin.id);
    }
  } catch (error) {
    logSystemEvent("admin.settings.sandbox_auto_stop_failed", {
      error,
      actorId: admin.id,
    });
    return { error: t("errorActionFailed") };
  }
  revalidatePath("/admin/settings");
  return { ok: true };
}

export async function updateVmSandboxAutoStopSettingsAction(
  _prev: AdminSettingsActionState,
  formData: FormData,
): Promise<AdminSettingsActionState> {
  const admin = await actionScope({ admin: true });
  const t = await getTranslations("admin");
  try {
    if (formData.get("intent") === "reset") {
      await resetVmSandboxAutoStopSettings(admin.id);
    } else {
      const enabled = formData.get("vmSandboxAutoStopEnabled");
      const idleMinutes = parseWholeNumber(formData, "vmSandboxIdleMinutes");
      if (enabled !== "true" && enabled !== "false")
        return { error: t("errorActionFailed") };
      if (
        idleMinutes === null ||
        !isValidVmSandboxAutoStop(enabled === "true", idleMinutes)
      ) {
        return {
          error: t("errorVmSandboxAutoStop", {
            min: MIN_VM_SANDBOX_IDLE_MINUTES,
            max: MAX_VM_SANDBOX_IDLE_MINUTES,
          }),
        };
      }
      await updateVmSandboxAutoStopSettings(
        enabled === "true",
        idleMinutes,
        admin.id,
      );
    }
  } catch (error) {
    logSystemEvent("admin.settings.vm_auto_stop_failed", {
      error,
      actorId: admin.id,
    });
    return { error: t("errorActionFailed") };
  }
  revalidatePath("/admin/settings");
  return { ok: true };
}

export async function updateSandboxResourcesSettingsAction(
  _prev: AdminSettingsActionState,
  formData: FormData,
): Promise<AdminSettingsActionState> {
  const admin = await actionScope({ admin: true });
  const t = await getTranslations("admin");
  try {
    if (formData.get("intent") === "reset") {
      await resetSandboxResourceSettings(admin.id);
    } else {
      const cpus = parseWholeNumber(formData, "sandboxCpus");
      const memoryGiB = parseWholeNumber(formData, "sandboxMemoryGiB");
      if (
        cpus === null ||
        memoryGiB === null ||
        !isValidSandboxResources(cpus, memoryGiB)
      )
        return {
          error: t("errorSandboxResources", {
            cpus: MAX_SANDBOX_CPUS,
            memory: MAX_SANDBOX_MEMORY_GIB,
          }),
        };
      await updateSandboxResourceSettings(cpus, memoryGiB, admin.id);
    }
  } catch (error) {
    logSystemEvent("admin.settings.sandbox_resources_failed", {
      error,
      actorId: admin.id,
    });
    return { error: t("errorActionFailed") };
  }
  revalidatePath("/admin/settings");
  return { ok: true };
}

export async function updateAgentComputerDefaultsSettingsAction(
  _prev: AdminSettingsActionState,
  formData: FormData,
): Promise<AdminSettingsActionState> {
  const admin = await actionScope({ admin: true });
  const t = await getTranslations("admin");
  try {
    if (formData.get("intent") === "reset") {
      await resetAgentComputerDefaults(admin.id);
    } else {
      const spec = parseAgentComputerDefaults({
        cpus: parseWholeNumber(formData, "cpus"),
        memoryGiB: parseWholeNumber(formData, "memoryGiB"),
        diskGiB: parseWholeNumber(formData, "diskGiB"),
        templates: formData.getAll("template").map(String),
      });
      if (!spec) return { error: t("errorAgentComputerDefaults") };
      await updateAgentComputerDefaults(spec, admin.id);
    }
  } catch (error) {
    logSystemEvent("admin.settings.agent_computer_defaults_failed", {
      error,
      actorId: admin.id,
    });
    return { error: t("errorActionFailed") };
  }
  revalidatePath("/admin/settings");
  return { ok: true };
}

export async function updateAgentAttachmentLimitAction(
  _prev: AdminSettingsActionState,
  formData: FormData,
): Promise<AdminSettingsActionState> {
  const admin = await actionScope({ admin: true });
  const t = await getTranslations("admin");

  try {
    if (String(formData.get("intent") ?? "") === "reset") {
      await resetAgentAttachmentLimit(admin.id);
    } else {
      const megabytes = parseWholeNumber(formData, "maxAttachmentSizeMb");
      if (
        megabytes === null ||
        megabytes < MIN_ADMIN_ATTACHMENT_MEGABYTES ||
        megabytes > MAX_ADMIN_ATTACHMENT_MEGABYTES
      ) {
        return {
          error: t("errorInvalidAttachmentLimit", {
            min: MIN_ADMIN_ATTACHMENT_MEGABYTES,
            max: MAX_ADMIN_ATTACHMENT_MEGABYTES,
          }),
        };
      }
      await setAgentAttachmentLimitBytes(megabytes * 1_000_000, admin.id);
    }
  } catch (error) {
    logSystemEvent("admin.settings.attachment_limit_failed", {
      error,
      actorId: admin.id,
    });
    return { error: t("errorActionFailed") };
  }

  revalidatePath("/admin/settings");
  return { ok: true };
}

export async function updateSkillImportLimitAction(
  _prev: AdminSettingsActionState,
  formData: FormData,
): Promise<AdminSettingsActionState> {
  const admin = await actionScope({ admin: true });
  const t = await getTranslations("admin");
  const maxSkills = parseWholeNumber(formData, "skillImportMaxSkills");
  if (!isValidSkillImportMaxSkills(maxSkills)) {
    return {
      error: t("errorSkillImportMaxSkills", {
        min: MIN_SKILL_IMPORT_SKILLS,
        max: MAX_SKILL_IMPORT_SKILLS,
      }),
    };
  }

  try {
    await updateSkillImportSettings(maxSkills, admin.id);
  } catch (error) {
    logSystemEvent("admin.settings.skill_import_limit_failed", {
      error,
      actorId: admin.id,
    });
    return { error: t("errorActionFailed") };
  }

  revalidatePath("/admin/settings");
  return { ok: true };
}

export async function updateMcpStartupTimeoutSettingsAction(
  _prev: AdminSettingsActionState,
  formData: FormData,
): Promise<AdminSettingsActionState> {
  const admin = await actionScope({ admin: true });
  const t = await getTranslations("admin");

  try {
    if (String(formData.get("intent") ?? "") === "reset") {
      await resetMcpStartupTimeoutSettings(admin.id);
    } else {
      const idleSeconds = parseWholeNumber(
        formData,
        "mcpStartupIdleTimeoutSeconds",
      );
      const maxSeconds = parseWholeNumber(
        formData,
        "mcpStartupMaxTimeoutSeconds",
      );
      const idleTimeoutMs = idleSeconds === null ? null : idleSeconds * 1_000;
      const maxTimeoutMs = maxSeconds === null ? null : maxSeconds * 1_000;
      if (
        idleTimeoutMs === null ||
        maxTimeoutMs === null ||
        !isValidMcpStartupTimeouts(idleTimeoutMs, maxTimeoutMs)
      ) {
        return {
          error: t("errorMcpStartupTimeouts", {
            min: MIN_MCP_STARTUP_TIMEOUT_MS / 1_000,
            max: MAX_MCP_STARTUP_TIMEOUT_MS / 1_000,
          }),
        };
      }
      await updateMcpStartupTimeoutSettings(
        idleTimeoutMs,
        maxTimeoutMs,
        admin.id,
      );
    }
  } catch (error) {
    logSystemEvent("admin.settings.mcp_timeouts_failed", {
      error,
      actorId: admin.id,
    });
    return { error: t("errorActionFailed") };
  }

  revalidatePath("/admin/settings");
  return { ok: true };
}

export async function updatePrivateHostsSettingsAction(
  _prev: AdminSettingsActionState,
  formData: FormData,
): Promise<AdminSettingsActionState> {
  const admin = await actionScope({ admin: true });
  const t = await getTranslations("admin");

  try {
    if (String(formData.get("intent") ?? "") === "reset") {
      await resetPrivateHostsSettings(admin.id);
    } else {
      const value = formData.get("privateHosts");
      if (typeof value !== "string" || !parseRemoteMcpPrivateHosts(value)) {
        return { error: t("errorPrivateHosts") };
      }
      await updatePrivateHostsSettings(value, admin.id);
    }
  } catch (error) {
    logSystemEvent("admin.settings.private_hosts_failed", {
      error,
      actorId: admin.id,
    });
    return { error: t("errorActionFailed") };
  }

  revalidatePath("/admin/settings");
  return { ok: true };
}
