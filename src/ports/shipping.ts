import type { Address, ShippingQuote } from "@mono/commerce";
import type { ShopRow } from "../db/schema/index.js";

/** Prices delivery. Project 1: the shop's flat rate; couriers in project 2. */
export interface ShippingProvider {
  quote(input: {
    shop: Pick<ShopRow, "id" | "flatShippingCost">;
    destination: Address;
    items: { weightGrams: number; qty: number }[];
  }): Promise<ShippingQuote[]>;
  // createShipment / track come with project 2.
}
