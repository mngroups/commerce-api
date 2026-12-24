import { signMetaState, verifyMetaState } from "../meta-state.js";

const SECRET = "s".repeat(32);
const NOW = new Date("2026-12-24T10:00:00Z");
const P = { shopId: "11111111-1111-4111-8111-111111111111", userId: "user.with.dots" };

describe("meta state", () => {
  it("round trips the shop and user", () => {
    expect(verifyMetaState(SECRET, signMetaState(SECRET, P, NOW), NOW)).toEqual(P);
  });

  it("rejects a tampered payload or signature", () => {
    const [payload, sig] = signMetaState(SECRET, P, NOW).split(".") as [string, string];
    const other = Buffer.from(JSON.stringify(["x", "y", 9999999999])).toString("base64url");
    expect(verifyMetaState(SECRET, `${other}.${sig}`, NOW)).toBeNull();
    expect(verifyMetaState(SECRET, `${payload}.${sig.slice(0, -2)}AA`, NOW)).toBeNull();
    expect(verifyMetaState(SECRET, `${payload}.`, NOW)).toBeNull();
    expect(verifyMetaState(SECRET, "garbage", NOW)).toBeNull();
  });

  it("rejects an expired state", () => {
    const token = signMetaState(SECRET, P, NOW, 600);
    expect(verifyMetaState(SECRET, token, new Date(NOW.getTime() + 599_000))).toEqual(P);
    expect(verifyMetaState(SECRET, token, new Date(NOW.getTime() + 600_000))).toBeNull();
  });

  it("rejects a state signed with another secret", () => {
    expect(verifyMetaState("o".repeat(32), signMetaState(SECRET, P, NOW), NOW)).toBeNull();
  });
});
