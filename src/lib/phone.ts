/**
 * Rewrites any spelling to `+<country><number>`, Indonesian by default: `0812…`, `62812…`,
 * `+62 0812…` and `812…` all become `+62812…`; `00<digits>` becomes `+<digits>`. Null when
 * the start fits none of them. Works on the first digits of a number too.
 * `customersRepository` has the same rules in SQL; change both together.
 */
function toInternational(raw: string): string | null {
  // `00` is the international prefix; a trunk `0` after the country code is a typo
  // (`+62 0812…`): both would otherwise give the same handset a second identity.
  const s = raw
    .replace(/[\s().-]/g, "")
    .replace(/^00/, "+")
    .replace(/^(\+?62)0/, "$1");
  if (s.startsWith("+")) return s;
  if (s.startsWith("0")) return `+62${s.slice(1)}`;
  if (s.startsWith("62")) return `+${s}`;
  if (s.startsWith("8")) return `+62${s}`;
  return null;
}

/** A WhatsApp number as E.164 (`+6281234567890`), or null when it can't be one. */
export function normalizePhone(raw: string): string | null {
  const e164 = toInternational(raw);
  return e164 && /^\+[1-9]\d{7,14}$/.test(e164) ? e164 : null;
}

const MIN_SEARCH_DIGITS = 3;

/**
 * How a search term matches international numbers: `digits` anywhere in the number, or
 * `prefix` at its start (`0812` finds `+62812…`). Null when the term isn't part of a phone
 * number or is too short to narrow anything down.
 */
export function phoneSearch(raw: string): { digits: string; prefix: string | null } | null {
  if (!/^\+?[\d\s().-]+$/.test(raw)) return null;
  const digits = raw.replace(/\D/g, "");
  return digits.length < MIN_SEARCH_DIGITS ? null : { digits, prefix: toInternational(raw) };
}
