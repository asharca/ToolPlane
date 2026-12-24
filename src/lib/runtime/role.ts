export type ProcessRole = "all" | "web" | "runtime";

export function getProcessRole(): ProcessRole {
  const raw = process.env.TOOLPLANE_PROCESS_ROLE?.trim().toLowerCase();
  if (raw === "web") return "web";
  if (raw === "runtime") return "runtime";
  return "all";
}

export function isWebOnlyRole(): boolean {
  return getProcessRole() === "web";
}

export function isRuntimeCapableRole(): boolean {
  return getProcessRole() !== "web";
}

export function isExperimentalSplitWebRoleEnabled(): boolean {
  return process.env.TOOLPLANE_ALLOW_EXPERIMENTAL_WEB_ROLE === "1";
}

export function assertSupportedProcessRole(): ProcessRole {
  const raw = process.env.TOOLPLANE_PROCESS_ROLE?.trim().toLowerCase();
  if (raw && raw !== "all" && raw !== "web" && raw !== "runtime") {
    throw new Error(
      `Invalid TOOLPLANE_PROCESS_ROLE: ${process.env.TOOLPLANE_PROCESS_ROLE}`,
    );
  }
  const role = getProcessRole();
  if (role === "web" && !isExperimentalSplitWebRoleEnabled()) {
    throw new Error(
      'TOOLPLANE_PROCESS_ROLE="web" is experimental and not yet supported for standalone web nodes. Use TOOLPLANE_PROCESS_ROLE="all" (default), or set TOOLPLANE_ALLOW_EXPERIMENTAL_WEB_ROLE=1 for development testing.',
    );
  }
  return role;
}
