import { normalizePhone } from "../phone.js";

describe("normalizePhone", () => {
  it.each([
    "0812-3456-7890",
    "62 812 3456 7890",
    "+62 (812) 3456-7890",
    "81234567890",
    "0812.3456.7890",
    "+62 0812 3456 7890",
    "62 0812 3456 7890",
    "0062 812 3456 7890",
  ])("normalises Indonesian format %s", (raw) => {
    expect(normalizePhone(raw)).toBe("+6281234567890");
  });

  it("keeps a foreign E.164 number", () => {
    expect(normalizePhone("+14155552671")).toBe("+14155552671");
  });

  it.each(["123", "abc", "0", "", "+0812345678", "12-34-56-78"])("rejects %s", (raw) => {
    expect(normalizePhone(raw)).toBeNull();
  });
});
