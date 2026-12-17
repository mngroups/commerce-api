import { ORDER_STATUSES, type OrderStatus } from "@mono/commerce";
import { moneyReceived, stockHasLeft } from "../paid.js";

const having = (test: (s: OrderStatus) => boolean) => ORDER_STATUSES.filter(test).sort();

describe("what a status means for goods and money", () => {
  it("counts the stock as gone until the parcel is back", () => {
    expect(having(stockHasLeft)).toEqual(
      ["paid", "processing", "shipped", "completed", "returning"].sort()
    );
  });

  it("keeps the money counted on a returned order until it is refunded", () => {
    expect(having((status) => moneyReceived({ status, paymentMethod: "manual_transfer" }))).toEqual(
      ["paid", "processing", "shipped", "completed", "returning", "returned"].sort()
    );
  });

  it("is not paid while shipped", () => {
    expect(moneyReceived({ status: "shipped", paymentMethod: "cod" })).toBe(false);
  });

  it("counts a COD order as paid only once completed", () => {
    expect(having((status) => moneyReceived({ status, paymentMethod: "cod" }))).toEqual([
      "completed",
    ]);
  });
});
