import { randomBytes } from "node:crypto";

function publicId(prefix: string): string {
  return `${prefix}_${randomBytes(16).toString("base64url")}`;
}

export const createAgentRequestId = () => publicId("req");
