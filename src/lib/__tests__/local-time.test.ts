import {
  addLocalMonths,
  formatLocal,
  localDate,
  localDayKey,
  localDayStart,
  localMonthStart,
  periodOf,
  periodRange,
  previousPeriod,
} from "../local-time.js";

describe("shop calendar", () => {
  it("rolls the day over at the shop's midnight", () => {
    const wita = "Asia/Makassar";
    expect(localDayKey(new Date("2026-12-09T23:59:00+08:00"), wita)).toBe("261209");
    expect(localDayKey(new Date("2026-12-10T00:00:00+08:00"), wita)).toBe("261210");
    expect(localDayStart(new Date("2026-12-10T00:30:00+08:00"), wita).toISOString()).toBe(
      "2026-12-09T16:00:00.000Z"
    );
    expect(localMonthStart(new Date("2026-12-01T00:10:00+08:00"), wita).toISOString()).toBe(
      "2026-11-30T16:00:00.000Z"
    );
    // 23:30 WIB is already the next day in WITA and WIT.
    const late = new Date("2026-12-09T16:30:00Z");
    expect(localDayKey(late, "Asia/Jakarta")).toBe("261209");
    expect(localDayKey(late, "Asia/Makassar")).toBe("261210");
    expect(localDate(late, "Asia/Jayapura")).toBe("2026-12-10");
    expect(localDayStart(late, "Asia/Jakarta").toISOString()).toBe("2026-12-08T17:00:00.000Z");
    expect(localMonthStart(late, "Asia/Jayapura").toISOString()).toBe("2026-11-30T15:00:00.000Z");
  });

  it("formats a deadline for buyers in the shop's zone", () => {
    const at = new Date("2026-12-10T08:54:00Z");
    expect(formatLocal(at, "Asia/Makassar")).toMatch(/^10 Des 2026.*16[.:]54 WITA$/);
    expect(formatLocal(at, "Asia/Jakarta")).toMatch(/^10 Des 2026.*15[.:]54 WIB$/);
    expect(formatLocal(at, "Asia/Jayapura")).toMatch(/^10 Des 2026.*17[.:]54 WIT$/);
  });
});

describe("shop time zones", () => {
  it("adds calendar months in the shop's zone, clamping to the month's end", () => {
    const at = new Date("2026-01-30T16:30:00Z"); // 31 Jan 00:30 WITA, 30 Jan 23:30 WIB
    expect(addLocalMonths(at, 1, "Asia/Makassar").toISOString()).toBe("2026-02-27T16:30:00.000Z");
    expect(addLocalMonths(at, 1, "Asia/Jakarta").toISOString()).toBe("2026-02-28T16:30:00.000Z");
    expect(addLocalMonths(new Date("2026-12-11T03:00:00Z"), 1, "Asia/Jayapura").toISOString()).toBe(
      "2027-01-11T03:00:00.000Z"
    );
  });
});

describe("billing periods", () => {
  it("names the month in the shop's zone", () => {
    expect(periodOf(new Date("2026-12-31T17:30:00Z"), "Asia/Jakarta")).toBe("2027-01");
    expect(periodOf(new Date("2026-12-31T16:30:00Z"), "Asia/Jakarta")).toBe("2026-12");
    expect(periodOf(new Date("2026-12-31T16:30:00Z"), "Asia/Makassar")).toBe("2027-01");
  });

  it("gives the previous month, across a year", () => {
    expect(previousPeriod(new Date("2027-01-01T00:00:00Z"), "Asia/Jakarta")).toBe("2026-12");
    expect(previousPeriod(new Date("2026-12-15T00:00:00Z"), "Asia/Jayapura")).toBe("2026-11");
  });

  it("spans a period as a half-open UTC range", () => {
    expect(periodRange("2026-12", "Asia/Jakarta")).toEqual({
      start: new Date("2026-11-30T17:00:00Z"),
      end: new Date("2026-12-31T17:00:00Z"),
    });
  });
});
