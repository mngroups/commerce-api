import { createHash, randomBytes, randomInt } from "node:crypto";

/** sha256 hex: what the DB stores for session tokens and OTP codes. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** An opaque bearer token (32 random bytes, base64url) and its hash. */
export function newToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token) };
}

/** A six-digit login code, leading zeros kept. */
export function newOtpCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}
