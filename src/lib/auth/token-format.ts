import { createHash, randomBytes } from "node:crypto";

export const TOKEN_PREFIX = "sk_user_";
export const SCOPED_TOKEN_PREFIX = "sk_tp_";

export function generateToken(): string {
  return `${TOKEN_PREFIX}${randomBytes(20).toString("hex")}`;
}

export function generateScopedToken(): string {
  return `${SCOPED_TOKEN_PREFIX}${randomBytes(20).toString("hex")}`;
}

export function isScopedTokenFormat(token: string): boolean {
  return token.startsWith(SCOPED_TOKEN_PREFIX);
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function tokenPrefix(token: string): string {
  const prefixLength = token.startsWith(SCOPED_TOKEN_PREFIX)
    ? SCOPED_TOKEN_PREFIX.length
    : TOKEN_PREFIX.length;
  return token.slice(0, prefixLength + 8);
}
