import type { StatusEvent } from "../../shops/status.js";
import { openShare } from "../open-share.js";

/** November in UTC: 30 days. `day(1)` is its start. */
const day = (d: number) => new Date(Date.UTC(2026, 10, d));
const range = { start: day(1), end: day(31) };
const closed = (d: number): StatusEvent => ({
  at: day(d),
  status: "suspended",
  reason: "operator",
});
const overdue = (d: number): StatusEvent => ({
  at: day(d),
  status: "suspended",
  reason: "overdue",
});
const opened = (d: number): StatusEvent => ({ at: day(d), status: "active", reason: null });

describe("openShare", () => {
  it.each<[string, StatusEvent[], number]>([
    ["no events", [], 1],
    ["operator closed half way", [closed(16)], 0.5],
    ["close and reopen in one period", [closed(11), opened(16)], 25 / 30],
    ["closed before the range and never reopened", [closed(-10)], 0],
    ["closed before the range, reopened inside it", [closed(-10), opened(21)], 10 / 30],
    ["overdue suspension the whole month", [overdue(-3)], 1],
    ["overdue, then closed by the operator", [overdue(5), closed(21)], 20 / 30],
    ["closed twice", [closed(1), opened(11), closed(21)], 10 / 30],
  ])("%s", (_, events, share) => {
    expect(openShare(events, range)).toBeCloseTo(share, 10);
  });
});
