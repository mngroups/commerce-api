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

/** What Indonesians call each zone. */
export const TZ_LABEL: Record<ShopTimezone, string> = {
  "Asia/Jakarta": "WIB",
  "Asia/Makassar": "WITA",
  "Asia/Jayapura": "WIT",
};

/** `YYYY-MM-DD HH:mm` in the shop's zone: a value spreadsheets read as a date and time. */
export function localDateTime(at: Date, tz: ShopTimezone): string {
  const local = new Date(at.getTime() + TZ_OFFSET_HOURS[tz] * 60 * 60 * 1000);
  return local.toISOString().slice(0, 16).replace("T", " ");
}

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

const pad = (n: number) => String(n).padStart(2, "0");

/** The billing period (`YYYY-MM`) containing `at`, in the shop's zone. */
export function periodOf(at: Date, tz: ShopTimezone): string {
  const local = new Date(at.getTime() + TZ_OFFSET_HOURS[tz] * 60 * 60 * 1000);
  return `${local.getUTCFullYear()}-${pad(local.getUTCMonth() + 1)}`;
}

/** The period before the one containing `at`: what the 1st-of-month run bills. */
export function previousPeriod(at: Date, tz: ShopTimezone): string {
  const [y, m] = periodOf(at, tz).split("-").map(Number) as [number, number];
  return m === 1 ? `${y - 1}-12` : `${y}-${pad(m - 1)}`;
}

/** A period as a half-open UTC range `[start, end)`. */
export function periodRange(period: string, tz: ShopTimezone): { start: Date; end: Date } {
  const [y, m] = period.split("-").map(Number) as [number, number];
  const offset = TZ_OFFSET_HOURS[tz] * 60 * 60 * 1000;
  return {
    start: new Date(Date.UTC(y, m - 1, 1) - offset),
    end: new Date(Date.UTC(y, m, 1) - offset),
  };
}
