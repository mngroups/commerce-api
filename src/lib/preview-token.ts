import { createHmac, timingSafeEqual } from "node:crypto";

const sign = (secret: string, payload: string) =>
  createHmac("sha256", secret).update(payload).digest("base64url");

/**
 * A short-lived token that lets a storefront render one shop's draft config, or its published
 * config in `theme` when one is given (an operator looking at a theme that may not be stored):
 * `base64url("<shopId>.<expUnixSeconds>[.<theme JSON>]").base64url(hmacSha256)`.
 * The storefront keeps it in a cookie, so it must stay under 4096 bytes.
 */
export function signPreviewToken(
  secret: string,
  shopId: string,
  now: Date,
  ttlSeconds = 900,
  theme?: object
) {
  const exp = Math.floor(now.getTime() / 1000) + ttlSeconds;
  const parts = [shopId, exp, ...(theme ? [JSON.stringify(theme)] : [])];
  const payload = Buffer.from(parts.join(".")).toString("base64url");
  return `${payload}.${sign(secret, payload)}`;
}

/** What the token was issued for, or `null` when it is malformed, forged or expired. */
export function verifyPreviewToken(
  secret: string,
  token: string,
  now: Date
): { shopId: string; theme?: unknown } | null {
  const [payload, sig, extra] = token.split(".");
  if (!payload || !sig || extra !== undefined) return null;
  const expected = Buffer.from(sign(secret, payload));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  const [shopId, exp, ...theme] = Buffer.from(payload, "base64url").toString().split(".");
  if (!shopId || Number(exp) * 1000 <= now.getTime()) return null;
  // The theme's own text may hold dots. It was signed here, so it parses.
  return theme.length > 0 ? { shopId, theme: JSON.parse(theme.join(".")) } : { shopId };
}
