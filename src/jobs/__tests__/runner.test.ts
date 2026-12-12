import { shouldRunBilling } from "../runner.js";

describe("shouldRunBilling", () => {
  const HOUR = 3600_000;
  it("runs the first time, then at most once per interval", () => {
    expect(shouldRunBilling(null, 1_000, HOUR)).toBe(true);
    expect(shouldRunBilling(1_000, 1_000 + HOUR - 1, HOUR)).toBe(false);
    expect(shouldRunBilling(1_000, 1_000 + HOUR, HOUR)).toBe(true);
  });
});
