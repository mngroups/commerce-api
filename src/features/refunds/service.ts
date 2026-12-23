import type { FreezeReason } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type { OrderRefundRow, OrderRow, ShopPaymentAccountRow } from "../../db/schema/index.js";
import { withShop, withSystem } from "../../db/with-shop.js";
import { enqueue, type OutboxContext, type OutboxPayload } from "../../jobs/outbox.js";
import type { SecretBox } from "../../lib/secret-box.js";
import type {
  GatewayCredentials,
  GatewayRegistry,
  PaymentGateway,
  RefundResult,
} from "../../ports/payment.js";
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

/** The shared succeeded path: marks the refund done and posts its one ledger entry. */
async function succeed(
  tx: Db,
  refundId: string,
  order: OrderRow,
  p: { gatewayRef?: string; actor: string; now: Date }
): Promise<void> {
  await repo.patch(tx, refundId, {
    status: "succeeded",
    ...(p.gatewayRef ? { gatewayRef: p.gatewayRef } : {}),
    settledAt: p.now,
    settledBy: p.actor,
  });
  await postRefund(tx, order);
}

export const MESSAGES_REFUNDS = {
  notFound: "Pengembalian dana tidak ditemukan",
  notRetryable: "Pengembalian dana ini tidak bisa dicoba ulang",
  notSettleable: "Pengembalian dana ini sudah selesai atau masih berjalan",
} as const;

/**
 * Operator: sends a `failed`/`manual` refund again. The same refund id (the gateway's
 * idempotency key) goes back to `requested` and the handler re-sends it. 409 when the refund
 * is in another state or its gateway has no refund API.
 */
export async function retryRefund(
  tx: Db,
  refundId: string,
  gateways: GatewayRegistry
): Promise<OrderRefundRow> {
  const refund = await repo.lock(tx, refundId);
  if (!refund) throw new AppError(404, MESSAGES_REFUNDS.notFound);
  const gateway = gateways[refund.provider as PaymentGateway["method"]];
  if (!["failed", "manual"].includes(refund.status) || !gateway?.refund)
    throw new AppError(409, MESSAGES_REFUNDS.notRetryable);
  await repo.patch(tx, refund.id, { status: "requested", gatewayRef: null, failure: null });
  await enqueue(tx, {
    shopId: refund.shopId,
    topic: "order.refund",
    payload: { refund_id: refund.id },
  });
  return (await repo.get(tx, refund.id)) as OrderRefundRow;
}

/**
 * Operator: the seller refunded the buyer outside Omza. Allowed only from `failed`/`manual`;
 * posts the ledger refund once and sends the buyer no mail. 409 otherwise.
 */
export async function settleOutsideOmza(
  tx: Db,
  refundId: string,
  p: { actor: string; now: Date }
): Promise<OrderRefundRow> {
  const refund = await repo.lock(tx, refundId);
  if (!refund) throw new AppError(404, MESSAGES_REFUNDS.notFound);
  if (!["failed", "manual"].includes(refund.status))
    throw new AppError(409, MESSAGES_REFUNDS.notSettleable);
  const order = await ordersRepository.lock(tx, refund.orderId);
  if (!order) throw new AppError(404, MESSAGES_REFUNDS.notFound);
  await succeed(tx, refund.id, order, p);
  return (await repo.get(tx, refund.id)) as OrderRefundRow;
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
    await succeed(tx, refund.id, order, { gatewayRef: outcome.gatewayRef, ...p });
    await mailRefunded(tx, order);
    return;
  }
  await repo.patch(tx, refund.id, { status: "failed", failure: outcome.failure });
  await mailShopMustRefund(tx, order);
  await freezeIfTrial(tx, order, p);
  await alertRefundFailed(tx, order);
}

/** The seller's keys, or null when they are gone or sealed with another key: the seller must reconnect. */
function openKeys(
  box: SecretBox,
  account: ShopPaymentAccountRow | null
): GatewayCredentials | null {
  if (!account?.credentialsEnc) return null;
  try {
    return credentialsOf(box, account);
  } catch {
    return null;
  }
}

/** The one gateway call for a refund; the refund id is the idempotency key, so a re-send never pays twice. */
function sendRefund(
  gateway: PaymentGateway,
  credentials: GatewayCredentials,
  order: OrderRow,
  refund: OrderRefundRow
): Promise<RefundResult> {
  return gateway.refund!(credentials, {
    externalRef: order.paymentRef ?? order.number,
    refundId: refund.id,
    amount: refund.amount,
    reason: `Pesanan ${order.number} dibatalkan`,
  });
}

const toOutcome = (r: RefundResult): RefundOutcome =>
  r.status === "refused" ? { status: "failed", failure: r.reason } : r;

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
    const credentials = openKeys(deps.box, account);
    if (!credentials) return settle({ status: "failed", failure: "keys" });
    const result = await sendRefund(gateway, credentials, order, refund);
    await settle(toOutcome(result));
  };
}

const STALE_AFTER_MS = 24 * 3_600_000;
const GIVE_UP_AFTER_MS = 72 * 3_600_000;
const STALE_BATCH = 100;

/**
 * Recovers `requested` refunds older than 24h (a dead-lettered or lost `order.refund` job).
 * Asks the gateway, outside any transaction, then settles through settleRefund. Midtrans
 * re-sends are idempotent by refund id. A gateway that stays unreachable for 72h is failed
 * "unanswered". Returns how many refunds were settled.
 */
export async function settleStaleRefunds(
  db: Db,
  deps: {
    gateways: GatewayRegistry;
    box: SecretBox | null;
    log?: { error(obj: object, msg: string): void };
  },
  now: Date
): Promise<number> {
  // system: stale refunds span shops; each is then handled inside its own shop.
  const stale = await withSystem(db, (tx) =>
    repo.stale(tx, new Date(now.getTime() - STALE_AFTER_MS), STALE_BATCH)
  );
  let settled = 0;
  for (const row of stale) {
    try {
      const load = await withShop(db, row.shopId, async (tx) => {
        const refund = await repo.get(tx, row.id);
        if (refund?.status !== "requested") return null;
        const order = await ordersRepository.lock(tx, refund.orderId);
        if (!order) return null;
        const account = order.paymentAccountId
          ? await accountById(tx, order.paymentAccountId)
          : null;
        return { refund, order, account };
      });
      if (!load) continue;
      const { refund, order, account } = load;
      const gateway = deps.gateways[order.paymentMethod as PaymentGateway["method"]];
      if (!gateway?.fetchRefund && !gateway?.refund) continue;
      // Without a box the worker is misconfigured: leave the refund for the next run.
      if (!deps.box) continue;
      const credentials = openKeys(deps.box, account);
      let outcome: RefundOutcome;
      if (!credentials) outcome = { status: "failed", failure: "keys" };
      else if (gateway.fetchRefund && refund.gatewayRef)
        outcome = toOutcome(await gateway.fetchRefund(credentials, refund.gatewayRef));
      else {
        try {
          outcome = toOutcome(await sendRefund(gateway, credentials, order, refund));
        } catch (err) {
          if (now.getTime() - refund.createdAt.getTime() <= GIVE_UP_AFTER_MS) throw err;
          outcome = { status: "failed", failure: "unanswered" };
        }
      }
      if (outcome.status === "pending") outcome = { status: "failed", failure: "unanswered" };
      const final = outcome;
      await withShop(db, row.shopId, (tx) =>
        settleRefund(tx, refund.id, final, { actor: "system", now })
      );
      settled += 1;
    } catch (err) {
      deps.log?.error({ err, refundId: row.id }, "stale refund recovery failed");
    }
  }
  return settled;
}
