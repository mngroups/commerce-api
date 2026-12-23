import { canTransition, channelKind, TRANSITIONS } from "../state-machine.js";

/** The marketplace graph before courier returns existed: it must never change by accident. */
const EXTERNAL_BEFORE = {
  pending_payment: [
    { to: "paid", sources: ["channel"] },
    { to: "cancelled", sources: ["channel"] },
    { to: "expired", sources: ["channel"] },
  ],
  expired: [{ to: "paid", sources: ["channel"] }],
  paid: [
    { to: "processing", sources: ["channel"] },
    { to: "shipped", sources: ["channel", "seller"] },
    { to: "cancelled", sources: ["channel"] },
    { to: "refunded", sources: ["channel"] },
  ],
  processing: [
    { to: "shipped", sources: ["channel", "seller"] },
    { to: "cancelled", sources: ["channel"] },
    { to: "refunded", sources: ["channel"] },
  ],
  shipped: [{ to: "completed", sources: ["channel"] }],
};

describe("order state machine", () => {
  it("leaves the marketplace graph as it was", () => {
    expect(TRANSITIONS.external).toEqual(EXTERNAL_BEFORE);
  });

  it("maps channel types to kinds", () => {
    expect(channelKind("own_store")).toBe("direct");
    expect(channelKind("mall")).toBe("direct");
    expect(channelKind("shopee")).toBe("external");
    expect(channelKind("offline")).toBe("external");
  });

  it("allows every listed direct pair for its sources", () => {
    for (const [from, edges] of Object.entries(TRANSITIONS.direct)) {
      for (const edge of edges ?? []) {
        for (const source of edge.sources) {
          expect(canTransition("direct", from as never, edge.to, source)).toBe(true);
        }
      }
    }
  });

  it.each([
    ["direct", "completed", "paid", "seller"],
    ["direct", "pending_payment", "paid", "buyer"],
    ["direct", "pending_payment", "expired", "seller"],
    ["direct", "shipped", "cancelled", "seller"],
    ["external", "pending_payment", "paid", "seller"],
    ["external", "paid", "cancelled", "seller"],
    ["direct", "shipped", "returning", "seller"],
    ["direct", "returning", "returned", "system"],
    ["direct", "returned", "refunded", "system"],
    ["direct", "returning", "completed", "seller"],
    ["external", "shipped", "returning", "system"],
  ] as const)("%s %s → %s by %s is refused", (kind, from, to, source) => {
    expect(canTransition(kind, from, to, source)).toBe(false);
  });

  it.each([
    ["direct", "expired", "paid", "seller"],
    ["direct", "shipped", "completed", "system"],
    ["direct", "paid", "processing", "system"],
    ["direct", "processing", "shipped", "system"],
    ["direct", "shipped", "returning", "system"],
    ["direct", "returning", "returned", "seller"],
    ["direct", "returned", "refunded", "seller"],
    ["external", "pending_payment", "paid", "channel"],
    ["external", "paid", "shipped", "seller"],
    ["external", "processing", "shipped", "seller"],
    ["external", "shipped", "completed", "channel"],
  ] as const)("%s %s → %s by %s is allowed", (kind, from, to, source) => {
    expect(canTransition(kind, from, to, source)).toBe(true);
  });
});

describe("the system cancelling a paid direct order", () => {
  it("may cancel a paid or processing direct order, never an external or shipped one", () => {
    expect(canTransition("direct", "paid", "cancelled", "system")).toBe(true);
    expect(canTransition("direct", "processing", "cancelled", "system")).toBe(true);
    expect(canTransition("direct", "shipped", "cancelled", "system")).toBe(false);
    expect(canTransition("external", "paid", "cancelled", "system")).toBe(false);
    expect(canTransition("external", "processing", "cancelled", "system")).toBe(false);
  });
});
