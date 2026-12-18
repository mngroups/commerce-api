import { timingSafeEqual } from "node:crypto";

/** Whether an `Authorization` header is `Bearer <secret>`, compared in constant time. */
export function secretMatches(header: string | undefined, secret: string): boolean {
  const expected = Buffer.from(`Bearer ${secret}`);
  const given = Buffer.from(header ?? "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
