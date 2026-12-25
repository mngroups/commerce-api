import { snapPopupOf } from "../snap-popup.js";

const SNAP = "https://app.sandbox.midtrans.com/snap/v4/redirection/abc123";

describe("snapPopupOf", () => {
  it("takes the token off a Snap link and the mode off the client key", () => {
    expect(snapPopupOf(SNAP, "SB-Mid-client-x")).toEqual({
      provider: "midtrans",
      token: "abc123",
      client_key: "SB-Mid-client-x",
      sandbox: true,
    });
    expect(snapPopupOf(SNAP, "Mid-client-x")?.sandbox).toBe(false);
  });

  it.each([
    ["a Xendit link", "https://checkout.xendit.co/web/123", "Mid-client-x"],
    ["no link", null, "Mid-client-x"],
    ["no client key", SNAP, null],
  ])("is null for %s", (_why, url, key) => {
    expect(snapPopupOf(url, key)).toBeNull();
  });
});
