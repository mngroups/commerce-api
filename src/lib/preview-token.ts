import { createHmac, timingSafeEqual } from "node:crypto";

const sign = (secret: string, payload: string) =>
  createHmac("sha256", secret).update(payload).digest("base64url");

/**
 * A short-lived token that lets a storefront render one shop's draft config:
 * `base64url("<shopId>.<expUnixSeconds>").base64url(hmacSha256)`.
 */
export function signPreviewToken(secret: string, shopId: string, now: Date, ttlSeconds = 900) {
  const exp = Math.floor(now.getTime() / 1000) + ttlSeconds;
  const payload = Buffer.from(`${shopId}.${exp}`).toString("base64url");
  return `${payload}.${sign(secret, payload)}`;
}

/** The shop the token was issued for, or `null` when it is malformed, forged or expired. */
export function verifyPreviewToken(
  secret: string,
  token: string,
  now: Date
): { shopId: string } | null {
  const [payload, sig, extra] = token.split(".");
  if (!payload || !sig || extra !== undefined) return null;
  const expected = Buffer.from(sign(secret, payload));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  const [shopId, exp] = Buffer.from(payload, "base64url").toString().split(".");
  if (!shopId || Number(exp) * 1000 <= now.getTime()) return null;
  return { shopId };
}
