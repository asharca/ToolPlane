import "server-only";
import { db } from "@/lib/db";

export async function getPublicEndpointCorsOrigins(
  publicId: string,
): Promise<string[]> {
  const endpoint = await db.agentEndpoint.findUnique({
    where: { publicId },
    select: { allowedOrigins: true },
  });
  return endpoint?.allowedOrigins ?? [];
}
