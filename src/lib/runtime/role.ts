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
