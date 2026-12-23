import type { FreezeReason } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type { OrderRefundRow, OrderRow } from "../../db/schema/index.js";
import { enqueue, type OutboxContext, type OutboxPayload } from "../../jobs/outbox.js";
import type { SecretBox } from "../../lib/secret-box.js";
import type { GatewayRegistry, PaymentGateway } from "../../ports/payment.js";
import { ordersRepository } from "../orders/repository.js";
import { postRefund } from "../orders/returns.js";
import { accountById, credentialsOf } from "../payments/accounts.js";
import { freezeShop } from "../protection/freeze.js";
import { inTrial } from "../protection/trial.js";
import { mailRefunded, mailShopMustRefund } from "./mail.js";
import { refundable } from "./refundable.js";
import { refundsRepository as repo } from "./repository.js";

export type RefundOutcome =
  | { status: "succeeded"; gatewayRef: string }
  | { status: "pending"; gatewayRef: string }
  | { status: "failed"; failure: string };

/** Gateways whose refund API is wired. Xendit is parked: its refunds go manual. */
const API_REFUND = new Set<OrderRow["paymentMethod"]>(["midtrans"]);

/** Only a shop still in its trial is frozen automatically; a graduated one is left to operators. */
export async function freezeIfTrial(
  tx: Db,
  order: Pick<OrderRow, "shopId">,
  p: { actor: string; now: Date; reason?: FreezeReason }
): Promise<void> {
  const shop = await ordersRepository.shop(tx, order.shopId);
  if (shop && inTrial(shop))
    await freezeShop(tx, {
      shopId: order.shopId,
      reason: p.reason ?? "refund_failed",
      actor: p.actor,
      now: p.now,
    });
}

async function alertRefundFailed(tx: Db, order: OrderRow): Promise<void> {
  await enqueue(tx, {
    shopId: order.shopId,
    topic: "operator.alert",
    payload: { shop_id: order.shopId, kind: "refund_failed", order_id: order.id },
  });
}

/**
 * Asks for the buyer's money back, once per order. Refundable orders queue an `order.refund`
 * job; the rest are recorded `manual`, freeze the shop and tell the buyer the shop must refund.
 * Null when the order already has a refund: nothing else happens.
 */
export async function requestRefund(
  tx: Db,
  order: OrderRow,
  now: Date
): Promise<OrderRefundRow | null> {
  const account = order.paymentAccountId ? await accountById(tx, order.paymentAccountId) : null;
  const viaApi =
    refundable(order.paymentMethod, order.paymentChannel) &&
    API_REFUND.has(order.paymentMethod) &&
    account?.status === "active" &&
    account.credentialsEnc !== "";
  const refund = await repo.insert(tx, {
    shopId: order.shopId,
    orderId: order.id,
    amount: order.total,
    provider: order.paymentMethod,
    status: viaApi ? "requested" : "manual",
  });
  if (!refund) return null;
  if (viaApi) {
    await enqueue(tx, {
      shopId: order.shopId,
      topic: "order.refund",
      payload: { refund_id: refund.id },
    });
    return refund;
  }
  await freezeIfTrial(tx, order, { actor: "system", now });
  await mailShopMustRefund(tx, order);
  await alertRefundFailed(tx, order);
  return refund;
}

/** Records the gateway's answer on a refund that is still `requested`; anything else is left alone. */
export async function settleRefund(
  tx: Db,
  refundId: string,
  outcome: RefundOutcome,
  p: { actor: string; now: Date }
): Promise<void> {
  const refund = await repo.lock(tx, refundId);
  if (refund?.status !== "requested") return;
  const order = await ordersRepository.lock(tx, refund.orderId);
  if (!order) return;
  if (outcome.status === "pending") {
    await repo.patch(tx, refund.id, { gatewayRef: outcome.gatewayRef });
    return;
  }
  if (outcome.status === "succeeded") {
    await repo.patch(tx, refund.id, {
      status: "succeeded",
      gatewayRef: outcome.gatewayRef,
      settledAt: p.now,
      settledBy: p.actor,
    });
    await postRefund(tx, order);
    await mailRefunded(tx, order);
    return;
  }
  await repo.patch(tx, refund.id, { status: "failed", failure: outcome.failure });
  await mailShopMustRefund(tx, order);
  await freezeIfTrial(tx, order, p);
  await alertRefundFailed(tx, order);
}

/**
 * Sends one refund through the order's own gateway account. The refund id is the gateway's
 * idempotency key, so a retry after a rolled-back drain never refunds twice. A thrown 502
 * propagates: the outbox retries.
 */
export function createRefundHandler(deps: {
  gateways: GatewayRegistry;
  box: SecretBox | null;
  now?: () => Date;
}) {
  const now = deps.now ?? (() => new Date());
  return async (payload: OutboxPayload, ctx: OutboxContext): Promise<void> => {
    const tx = ctx.tx;
    if (!tx || typeof payload.refund_id !== "string") return;
    const refund = await repo.lock(tx, payload.refund_id);
    if (refund?.status !== "requested" || refund.gatewayRef) return;
    const order = await ordersRepository.lock(tx, refund.orderId);
    if (!order) return;
    const settle = (o: RefundOutcome) =>
      settleRefund(tx, refund.id, o, { actor: "system", now: now() });

    const gateway = deps.gateways[order.paymentMethod as PaymentGateway["method"]];
    const account = order.paymentAccountId ? await accountById(tx, order.paymentAccountId) : null;
    // Deploy or config faults: throw so the outbox retries (then dead-letters), never fail the refund.
    if (!deps.box) throw new AppError(500, "PAYMENT_CREDENTIALS_KEY is not set in this worker");
    if (!gateway?.refund) throw new AppError(500, `no refund gateway for ${order.paymentMethod}`);
    if (!account?.credentialsEnc) return settle({ status: "failed", failure: "keys" });
    let credentials: ReturnType<typeof credentialsOf>;
    try {
      credentials = credentialsOf(deps.box, account);
    } catch {
      // Sealed with another PAYMENT_CREDENTIALS_KEY: the seller must reconnect.
      return settle({ status: "failed", failure: "keys" });
    }
    const result = await gateway.refund(credentials, {
      externalRef: order.paymentRef ?? order.number,
      refundId: refund.id,
      amount: refund.amount,
      reason: `Pesanan ${order.number} dibatalkan`,
    });
    await settle(
      result.status === "refused" ? { status: "failed", failure: result.reason } : result
    );
  };
}
