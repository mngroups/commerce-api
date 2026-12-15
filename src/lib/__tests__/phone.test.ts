import { normalizePhone, phoneSearch } from "../phone.js";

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

describe("phoneSearch", () => {
  it.each([
    ["0812-34", "081234", "+6281234"],
    ["+62 0812", "620812", "+62812"],
    ["0062812", "0062812", "+62812"],
    ["812", "812", "+62812"],
    ["+1 415", "1415", "+1415"],
    ["7890", "7890", null],
  ])("reads %s", (raw, digits, prefix) => {
    expect(phoneSearch(raw)).toEqual({ digits, prefix });
  });

  it.each(["budi", "budi 0812", "0812@x.id", "81", "---", ""])("ignores %s", (raw) => {
    expect(phoneSearch(raw)).toBeNull();
  });
});
