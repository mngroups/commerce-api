import { formatLocal, localDayKey, localDayStart, localMonthStart } from "../local-time.js";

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
