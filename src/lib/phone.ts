/**
 * A WhatsApp number as E.164 (`+6281234567890`), or null when it can't be one. Indonesian
 * by default: `0812…`, `62812…` and `812…` all become `+62812…`; `+<digits>` is kept.
 */
export function normalizePhone(raw: string): string | null {
  const s = raw.replace(/[\s().-]/g, "");
  let e164: string;
  if (s.startsWith("+")) e164 = s;
  else if (s.startsWith("0")) e164 = `+62${s.slice(1)}`;
  else if (s.startsWith("62")) e164 = `+${s}`;
  else if (s.startsWith("8")) e164 = `+62${s}`;
  else return null;
  return /^\+[1-9]\d{7,14}$/.test(e164) ? e164 : null;
}
