/** The Postgres SQLSTATE of `err` or any error it wraps (Drizzle wraps driver errors). */
export function pgCode(err: unknown): string | undefined {
  let cur: unknown = err;
  for (let depth = 0; cur && depth < 5; depth += 1) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

export const isCheckViolation = (err: unknown) => pgCode(err) === "23514";
export const isUniqueViolation = (err: unknown) => pgCode(err) === "23505";
