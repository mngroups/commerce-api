import {
  addLocalMonths,
  formatLocal,
  localDayKey,
  localDayStart,
  localMonthStart,
} from "../local-time.js";

describe("WITA calendar", () => {
  it("rolls the day over at midnight WITA", () => {
    expect(localDayKey(new Date("2026-12-09T23:59:00+08:00"))).toBe("261209");
    expect(localDayKey(new Date("2026-12-10T00:00:00+08:00"))).toBe("261210");
    expect(localDayStart(new Date("2026-12-10T00:30:00+08:00")).toISOString()).toBe(
      "2026-12-09T16:00:00.000Z"
    );
    expect(localMonthStart(new Date("2026-12-01T00:10:00+08:00")).toISOString()).toBe(
      "2026-11-30T16:00:00.000Z"
    );
  });

  it("formats a deadline for buyers in WITA", () => {
    expect(formatLocal(new Date("2026-12-10T08:54:00Z"))).toMatch(/^10 Des 2026.*16[.:]54 WITA$/);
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
