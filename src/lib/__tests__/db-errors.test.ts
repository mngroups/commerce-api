import { isCheckViolation, isUniqueViolation, pgCode } from "../db-errors.js";

describe("pgCode", () => {
  it("finds a SQLSTATE on the error or its causes", () => {
    expect(pgCode({ code: "23514" })).toBe("23514");
    expect(pgCode(new Error("wrap", { cause: { code: "23505" } }))).toBe("23505");
    expect(isCheckViolation({ cause: { code: "23514" } })).toBe(true);
    expect(isUniqueViolation({ code: "23505" })).toBe(true);
  });
  it("ignores non-SQLSTATE codes and plain errors", () => {
    expect(pgCode({ code: 401 })).toBeUndefined();
    expect(pgCode(new Error("x"))).toBeUndefined();
    expect(pgCode(undefined)).toBeUndefined();
  });
});
