import "server-only";
import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";

const KEY = "runtime.instanceId";
let cached: Promise<string> | undefined;

async function load(): Promise<string> {
  const { value } = await db.systemSetting.upsert({
    where: { key: KEY },
    create: { key: KEY, value: randomUUID() },
    update: {},
  });
  return value;
}

/** Stable per database, so instances sharing one Docker host can be told apart. */
export function runtimeInstanceId(): Promise<string> {
  cached ??= load().catch((error) => {
    cached = undefined;
    throw error;
  });
  return cached;
}
