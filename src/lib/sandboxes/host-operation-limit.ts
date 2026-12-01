// SSH management probes and VM provisioning share the same per-account budget.
const attempts = new Map<string, { until: number; count: number }>();
export function admitSandboxHostOperation(userId: string) {
  const now = Date.now();
  for (const [key, value] of attempts)
    if (value.until <= now) attempts.delete(key);
  const entry = attempts.get(userId);
  if (!entry) {
    attempts.set(userId, { until: now + 60_000, count: 1 });
    return true;
  }
  return ++entry.count <= 20;
}
