import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type { OrderRow, ShopRow } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { enqueue } from "../../jobs/outbox.js";
import { formatLocal } from "../../lib/local-time.js";
import type { SecretBox } from "../../lib/secret-box.js";
import type {
  GatewayCredentials,
  GatewayPayment,
  GatewayRegistry,
  PaymentGateway,
  WebhookEvent,
} from "../../ports/payment.js";
import { confirmPaid } from "../orders/confirm.js";
import { ordersRepository as orders } from "../orders/repository.js";
import { accountById, credentialsOf } from "./accounts.js";

export const MESSAGES_PAYMENTS = {
  badWebhook: "Webhook tidak sah",
  orderNotFound: "Pesanan tidak ditemukan",
  amount: "Jumlah pembayaran tidak sesuai",
  expired: "Batas waktu pembayaran sudah lewat",
  notAwaiting: "Pesanan ini sudah tidak menunggu pembayaran",
  unavailable: "Pembayaran online belum tersedia",
} as const;

/** What a gateway call needs, read under the order lock and used after it is released. */
type Context = {
  order: OrderRow;
  shop: ShopRow;
  gateway: PaymentGateway;
  credentials: GatewayCredentials;
};

export type PaymentService = ReturnType<typeof createPaymentService>;

export function createPaymentService(
  db: Db,
  deps: { gateways: GatewayRegistry; box: SecretBox | null; now?: () => Date }
) {
  const now = deps.now ?? (() => new Date());

  /**
   * A gateway's word that an order is paid: the amount must be the order total exactly, then
   * `confirmPaid` (idempotent) posts the sale and the gateway fee.
   */
  async function confirmFromGateway(
    tx: Db,
    order: OrderRow,
    event: WebhookEvent,
    actor: string
  ): Promise<void> {
    if (event.amount !== order.total) throw new AppError(422, MESSAGES_PAYMENTS.amount);
    await confirmPaid(tx, order.id, {
      source: "system",
      actor,
      now: now(),
      gatewayFee: event.fee,
      externalRef: event.externalRef,
    });
  }

  /** Gateway and opened keys of the account that owns this order's payment. */
  async function gatewayOf(
    tx: Db,
    order: OrderRow
  ): Promise<{ gateway: PaymentGateway; credentials: GatewayCredentials }> {
    const gateway = deps.gateways[order.paymentMethod as PaymentGateway["method"]];
    const account = order.paymentAccountId ? await accountById(tx, order.paymentAccountId) : null;
    if (!gateway || !account || !deps.box || !account.credentialsEnc)
      throw new AppError(503, MESSAGES_PAYMENTS.unavailable);
    try {
      return { gateway, credentials: credentialsOf(deps.box, account) };
    } catch {
      // Sealed with another PAYMENT_CREDENTIALS_KEY: the seller must reconnect.
      throw new AppError(503, MESSAGES_PAYMENTS.unavailable);
    }
  }

  /** Stores the payment once and mails its link in the same transaction. */
  async function store(orderId: string, payment: GatewayPayment): Promise<OrderRow> {
    // system: called from the Store API and checkout, which name no shop; locked by order id.
    return withSystem(db, async (tx) => {
      const order = (await orders.lock(tx, orderId)) as OrderRow;
      if (order.paymentUrl || order.status !== "pending_payment" || !payment.redirectUrl)
        return order;
      const [saved] = await orders.setPayment(tx, order.id, {
        paymentRef: payment.externalRef,
        paymentUrl: payment.redirectUrl,
      });
      const shop = (await orders.shop(tx, order.shopId)) as ShopRow;
      const email = order.buyerSnapshot.email;
      if (email) {
        await enqueue(tx, {
          shopId: order.shopId,
          topic: "notification.send",
          payload: {
            to: email,
            subject: `Menunggu pembayaran — ${order.number}`,
            text: `Terima kasih, pesanan ${order.number} dari ${shop.name} sudah kami terima.\nBayar di: ${payment.redirectUrl}\nBayar sebelum ${formatLocal(order.paymentExpiresAt ?? now())}.`,
          },
        });
      }
      return saved as OrderRow;
    });
  }

  /**
   * The order's hosted payment, created at most once (spec §3): an existing link is returned,
   * a payment the gateway already has for this order is reused, else one is created. Gateway
   * calls run outside any transaction.
   */
  async function ensurePayment(orderId: string): Promise<OrderRow> {
    // system: called from the Store API and checkout, which name no shop; locked by order id.
    const ctx = await withSystem(db, async (tx): Promise<Context | OrderRow> => {
      const order = await orders.lock(tx, orderId);
      if (!order) throw new AppError(404, MESSAGES_PAYMENTS.orderNotFound);
      if (order.status === "expired") throw new AppError(409, MESSAGES_PAYMENTS.expired);
      if (order.status !== "pending_payment")
        throw new AppError(409, MESSAGES_PAYMENTS.notAwaiting);
      if (order.paymentUrl) return order;
      const shop = (await orders.shop(tx, order.shopId)) as ShopRow;
      return { order, shop, ...(await gatewayOf(tx, order)) };
    });
    if (!("gateway" in ctx)) return ctx;

    const { order, shop, gateway, credentials } = ctx;
    const payable = { kind: "order" as const, id: order.id, number: order.number };
    const found = (await gateway.findPayment?.(credentials, payable)) ?? null;
    if (found?.status === "expired") throw new AppError(409, MESSAGES_PAYMENTS.expired);
    if (found?.status === "paid") {
      const event = await gateway.fetchStatus?.(credentials, found.externalRef);
      // system: as above; the order names its shop.
      return withSystem(db, async (tx) => {
        const locked = (await orders.lock(tx, order.id)) as OrderRow;
        await orders.setPayment(tx, order.id, { paymentRef: found.externalRef });
        if (event?.status === "paid") await confirmFromGateway(tx, locked, event, gateway.method);
        return (await orders.lock(tx, order.id)) as OrderRow;
      });
    }
    const payment =
      found ??
      (await gateway.createPayment({
        credentials,
        shop,
        payable,
        amount: order.total,
        buyer: { email: order.buyerSnapshot.email ?? "" },
        expiresAt: order.paymentExpiresAt ?? now(),
      }));
    return store(order.id, payment);
  }

  return { ensurePayment, confirmFromGateway, gatewayOf };
}
