import type { PaymentChannel } from "@mono/commerce";
import type { ShopRow } from "../db/schema/index.js";

/** What is paid: a shop's order (its account) or MN's invoice to a shop (MN's account). */
export type Payable = {
  kind: "order" | "checkout" | "platform_invoice";
  id: string;
  number: string;
};

/** A shop's own gateway keys, opened from `shop_payment_accounts`. Never logged. */
export type GatewayCredentials = { secretKey: string; callbackToken: string };

export type GatewayPayment = {
  externalRef: string;
  redirectUrl?: string;
  instructions?: string;
  status: "pending" | "paid" | "expired";
  /** Set when the gateway caps the asked expiry (Midtrans: 7 days); the link dies then. */
  expiresAt?: Date;
};

export type WebhookEvent = {
  /** Our id for what is paid (the order id). */
  payableId: string;
  /** The gateway's id for the payment (Xendit invoice id, Midtrans order_id). */
  externalRef: string;
  status: "paid" | "failed" | "expired";
  amount: number;
  fee?: number;
  /** How the buyer paid, normalised; set on a paid event. */
  channel?: PaymentChannel;
};

export type RefundRefusal = "balance" | "not_refundable" | "window" | "other";

export type RefundResult =
  | { status: "succeeded"; gatewayRef: string }
  | { status: "pending"; gatewayRef: string }
  | { status: "refused"; reason: RefundRefusal; providerCode: string };

export type RefundEvent = {
  refundId: string;
  gatewayRef: string;
  status: "succeeded" | "failed";
  providerCode?: string;
};

/**
 * Takes a buyer's money. Gateway-neutral: credentials come per call (each shop has its own
 * account), and a webhook is verified against those credentials before it is parsed.
 */
export interface PaymentGateway {
  readonly method: "manual_transfer" | "xendit" | "midtrans";
  createPayment(input: {
    credentials: GatewayCredentials | null;
    shop: Pick<ShopRow, "id" | "name" | "bankTransfer">;
    /** Only `order` until model B (one payment per checkout). */
    payable: Payable;
    amount: number;
    buyer: { email: string };
    expiresAt: Date;
    /** Shown on the hosted page; defaults to the shop's order wording. */
    description?: string;
    /** Where the hosted page sends the buyer after paying or failing (the order page). */
    returnUrl?: string;
    /** Offer only these methods on the hosted page (trial shops: refundable ones). Absent: all. */
    channels?: PaymentChannel[];
  }): Promise<GatewayPayment>;
  /** A payment already created for this payable (dedupes after a lost response). */
  findPayment?(credentials: GatewayCredentials, payable: Payable): Promise<GatewayPayment | null>;
  /** The gateway's current view of a payment (the seller's "check"); null while pending. */
  fetchStatus?(credentials: GatewayCredentials, externalRef: string): Promise<WebhookEvent | null>;
  expirePayment?(credentials: GatewayCredentials, externalRef: string): Promise<void>;
  /** Xendit checks a header token; Midtrans a signature inside the body. */
  verifyWebhook?(
    headers: Record<string, unknown>,
    credentials: GatewayCredentials,
    body: unknown
  ): boolean;
  /** Null: not a payment event this app acts on. */
  parseWebhook?(body: unknown): WebhookEvent | null;
  /**
   * Refunds from the seller's own gateway account (MN never holds money). Idempotent by
   * `refundId`. Throws AppError(502) when there is no readable answer, so the outbox retries.
   */
  refund?(
    credentials: GatewayCredentials,
    p: {
      externalRef: string;
      refundId: string;
      amount: number;
      reason: string;
    }
  ): Promise<RefundResult>;
  fetchRefund?(credentials: GatewayCredentials, gatewayRef: string): Promise<RefundResult>;
  parseRefundWebhook?(body: unknown): RefundEvent | null;
  /** Throws when the gateway rejects the keys. */
  testCredentials?(credentials: GatewayCredentials): Promise<void>;
}

export type GatewayRegistry = Partial<Record<PaymentGateway["method"], PaymentGateway>>;
