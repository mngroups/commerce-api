import type { ShopRow } from "../db/schema/index.js";

export type Payable = { kind: "order" | "checkout"; id: string; number: string };

/** Takes a buyer's money. Project 1: manual transfer; gateways (per shop) in project 2. */
export interface PaymentProvider {
  readonly method: "manual_transfer";
  createPayment(input: {
    shop: Pick<ShopRow, "id" | "bankTransfer">;
    /** Only `order` until model B (one payment per checkout). */
    payable: Payable;
    amount: number;
    buyer: { email: string };
  }): Promise<{ redirectUrl?: string; instructions?: string; externalRef: string }>;
  parseWebhook(request: { headers: Record<string, unknown>; body: unknown }): Promise<{
    externalRef: string;
    status: "paid" | "failed" | "expired";
    amount: number;
    fee?: number;
  }>;
}
