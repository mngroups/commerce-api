/**
 * A WhatsApp number as E.164 (`+6281234567890`), or null when it can't be one. Indonesian
 * by default: `0812…`, `62812…`, `+62 0812…` and `812…` all become `+62812…`; `+<digits>`
 * is kept and `00<digits>` becomes `+<digits>`.
 */
export function normalizePhone(raw: string): string | null {
  // `00` is the international prefix; a trunk `0` after the country code is a typo
  // (`+62 0812…`): both would otherwise give the same handset a second identity.
  const s = raw
    .replace(/[\s().-]/g, "")
    .replace(/^00/, "+")
    .replace(/^(\+?62)0/, "$1");
  let e164: string;
  if (s.startsWith("+")) e164 = s;
  else if (s.startsWith("0")) e164 = `+62${s.slice(1)}`;
  else if (s.startsWith("62")) e164 = `+${s}`;
  else if (s.startsWith("8")) e164 = `+62${s}`;
  else return null;
  return /^\+[1-9]\d{7,14}$/.test(e164) ? e164 : null;
}
