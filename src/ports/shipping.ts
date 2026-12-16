import type { Address, ShippingQuote } from "@mono/commerce";
import type { ShopRow } from "../db/schema/index.js";

/** Prices a shop can give without asking anyone: its flat rate. Couriers: `ports/courier.ts`. */
export interface ShippingProvider {
  quote(input: {
    shop: Pick<ShopRow, "id" | "flatShippingCost">;
    destination: Address;
    items: { weightGrams: number; qty: number }[];
  }): Promise<ShippingQuote[]>;
}
