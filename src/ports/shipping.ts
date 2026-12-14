import type { Address, ShippingQuote } from "@mono/commerce";
import type { ShipmentStatus, ShopRow } from "../db/schema/index.js";

export type GeoPoint = { lat: number; lng: number };

/** Prices and (from project 2b) books delivery. Project 1: the shop's flat rate. */
export interface ShippingProvider {
  quote(input: {
    shop: Pick<ShopRow, "id" | "flatShippingCost">;
    destination: Address;
    items: { weightGrams: number; qty: number }[];
    /** Coordinates, when known, for providers that price by distance (2b). */
    origin?: GeoPoint;
    destinationPoint?: GeoPoint;
  }): Promise<ShippingQuote[]>;
  /** Books a pickup (2b). Prepared: no provider implements it yet. */
  createShipment?(input: {
    shopId: string;
    orderIds: string[];
    service: string;
  }): Promise<{ provider: string; trackingNumber: string | null; cost: number }>;
  /** Tracking events, oldest first (2b). */
  track?(trackingNumber: string): Promise<{ status: ShipmentStatus; at: Date }[]>;
}
