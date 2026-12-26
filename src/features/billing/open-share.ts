import type { StatusEvent } from "../shops/status.js";

/**
 * The share of `[start, end)` the shop is billed for, 0 to 1. Only the time an operator kept it
 * closed is free: an overdue suspension still counts. `events` are oldest first; before the
 * first one the shop is active.
 */
export function openShare(events: StatusEvent[], range: { start: Date; end: Date }): number {
  const start = range.start.getTime();
  const end = range.end.getTime();
  let closedSince: number | null = null;
  let closed = 0;
  for (const e of events) {
    const at = Math.min(Math.max(e.at.getTime(), start), end);
    if (closedSince !== null) closed += at - closedSince;
    closedSince = e.status === "suspended" && e.reason === "operator" ? at : null;
  }
  if (closedSince !== null) closed += end - closedSince;
  return 1 - closed / (end - start);
}
