/**
 * The shop calendar: WITA (Asia/Makassar, UTC+8, no daylight saving). "Today" on the
 * dashboard and the day in order numbers both follow it.
 */
/** Indonesia's zones; none observes daylight saving, so each is a fixed offset. */
export const SHOP_TIMEZONES = ["Asia/Jakarta", "Asia/Makassar", "Asia/Jayapura"] as const;
export type ShopTimezone = (typeof SHOP_TIMEZONES)[number];
export const TZ_OFFSET_HOURS: Record<ShopTimezone, number> = {
  "Asia/Jakarta": 7,
  "Asia/Makassar": 8,
  "Asia/Jayapura": 9,
};

const OFFSET_MS = 8 * 60 * 60 * 1000;

const shifted = (now: Date) => new Date(now.getTime() + OFFSET_MS);

/** `YYMMDD` of the WITA day. */
export function localDayKey(now: Date): string {
  return shifted(now).toISOString().slice(2, 10).replaceAll("-", "");
}

/** The instant the WITA day containing `now` began. */
export function localDayStart(now: Date): Date {
  const s = shifted(now);
  return new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate()) - OFFSET_MS);
}

/** `YYYY-MM-DD` of the WITA day. */
export function localDate(now: Date): string {
  return shifted(now).toISOString().slice(0, 10);
}

/** The instant the WITA month containing `now` began. */
export function localMonthStart(now: Date): Date {
  const s = shifted(now);
  return new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), 1) - OFFSET_MS);
}

const LOCAL_FORMAT = new Intl.DateTimeFormat("id-ID", {
  timeZone: "Asia/Makassar",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

/** For buyers and sellers: `10 Des 2026, 16.54 WITA`. */
export function formatLocal(at: Date): string {
  return `${LOCAL_FORMAT.format(at)} WITA`;
}

/**
 * The same wall-clock time `months` calendar months later in the shop's zone, clamped to
 * the last day of a shorter month (31 Jan + 1 → 28/29 Feb).
 */
export function addLocalMonths(at: Date, months: number, tz: ShopTimezone): Date {
  const offset = TZ_OFFSET_HOURS[tz] * 60 * 60 * 1000;
  const local = new Date(at.getTime() + offset);
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const target = Date.UTC(
    y,
    m,
    Math.min(local.getUTCDate(), lastDay),
    local.getUTCHours(),
    local.getUTCMinutes(),
    local.getUTCSeconds(),
    local.getUTCMilliseconds()
  );
  return new Date(target - offset);
}
