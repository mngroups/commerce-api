import type { ChannelType, OrderStatus } from "@mono/commerce";
import type { BuyerSnapshot, ChannelListingRow, OrderRow } from "../db/schema/index.js";

/** A marketplace connection's decrypted credentials (project 5). */
export type ChannelConnection = { channelId: string; externalShopId: string; credentials: unknown };

export type ExternalOrder = {
  externalOrderId: string;
  status: OrderStatus;
  buyerSnapshot: BuyerSnapshot;
  lines: { externalItemId: string; externalSku?: string; qty: number; unitPrice: number }[];
  marketplaceFee?: number;
  occurredAt: Date;
};

export type ChannelEvent =
  | { kind: "order"; order: ExternalOrder }
  | { kind: "status"; externalOrderId: string; status: OrderStatus; occurredAt: Date };

/**
 * One external sales channel (Shopee, TikTok/Tokopedia, Lazada, Shopify, WooCommerce).
 * Interface only in project 1; inbound orders go through `createOrderFromChannel`.
 */
export interface ChannelAdapter {
  readonly type: ChannelType;
  pullOrders(conn: ChannelConnection, since: Date): Promise<ExternalOrder[]>;
  parseWebhook(request: {
    headers: Record<string, unknown>;
    body: unknown;
  }): Promise<ChannelEvent[]>;
  pushStock(
    conn: ChannelConnection,
    items: { listing: ChannelListingRow; available: number }[]
  ): Promise<void>;
  pushListing(conn: ChannelConnection, listing: ChannelListingRow): Promise<{ externalId: string }>;
  confirmShipment(
    conn: ChannelConnection,
    order: OrderRow,
    shipment: { courier: string; trackingNumber: string }
  ): Promise<void>;
}
