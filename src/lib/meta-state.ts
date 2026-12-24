import { createHmac, timingSafeEqual } from "node:crypto";

const sign = (secret: string, payload: string) =>
  createHmac("sha256", secret).update(payload).digest("base64url");

/**
 * The `state` of Meta's OAuth round trip: which shop and staff member started it, signed so the
 * public callback can trust it: `base64url("<shopId>.<userId>.<expUnixSeconds>").base64url(hmac)`.
 */
export function signMetaState(
  secret: string,
  p: { shopId: string; userId: string },
  now: Date,
  ttlSeconds = 600
) {
  const exp = Math.floor(now.getTime() / 1000) + ttlSeconds;
  const payload = Buffer.from(JSON.stringify([p.shopId, p.userId, exp])).toString("base64url");
  return `${payload}.${sign(secret, payload)}`;
}

/** Who the state was issued for, or `null` when it is malformed, forged or expired. */
export function verifyMetaState(
  secret: string,
  token: string,
  now: Date
): { shopId: string; userId: string } | null {
  const [payload, sig, extra] = token.split(".");
  if (!payload || !sig || extra !== undefined) return null;
  const expected = Buffer.from(sign(secret, payload));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  let parts: unknown;
  try {
    parts = JSON.parse(Buffer.from(payload, "base64url").toString());
  } catch {
    return null;
  }
  if (!Array.isArray(parts) || parts.length !== 3) return null;
  const [shopId, userId, exp] = parts;
  if (typeof shopId !== "string" || typeof userId !== "string" || typeof exp !== "number") {
    return null;
  }
  return exp * 1000 <= now.getTime() ? null : { shopId, userId };
}
