import { describe, expect, it } from "vitest";
import { refundable } from "../refundable.js";

describe("refundable", () => {
  it.each([
    ["midtrans", "card", true],
    ["midtrans", "gopay", true],
    ["midtrans", "shopeepay", true],
    ["midtrans", "qris", true],
    ["midtrans", "va", false],
    ["midtrans", "other", false],
    ["xendit", "card", true],
    ["xendit", "ewallet", true],
    ["xendit", "shopeepay", true],
    ["xendit", "qris", true],
    ["xendit", "va", false],
    ["manual_transfer", null, false],
    ["cod", null, false],
    ["midtrans", null, false],
  ])("%s/%s → %s", (m, c, want) => {
    expect(refundable(m as never, c as never)).toBe(want);
  });
});
