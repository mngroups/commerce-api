import { canTransition, channelKind, TRANSITIONS } from "../state-machine.js";

describe("order state machine", () => {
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
  ] as const)("%s %s → %s by %s is refused", (kind, from, to, source) => {
    expect(canTransition(kind, from, to, source)).toBe(false);
  });

  it.each([
    ["direct", "expired", "paid", "seller"],
    ["direct", "shipped", "completed", "system"],
    ["external", "pending_payment", "paid", "channel"],
    ["external", "paid", "shipped", "seller"],
    ["external", "processing", "shipped", "seller"],
    ["external", "shipped", "completed", "channel"],
  ] as const)("%s %s → %s by %s is allowed", (kind, from, to, source) => {
    expect(canTransition(kind, from, to, source)).toBe(true);
  });
});
