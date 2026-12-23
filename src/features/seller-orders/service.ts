import { AppError } from "@mono/server-kit";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import type { OrderRow, SalesChannelRow } from "../../db/schema/index.js";
import { withShop } from "../../db/with-shop.js";
import { newToken } from "../../lib/tokens.js";
import type { GatewayCredentials, PaymentGateway } from "../../ports/payment.js";
import { confirmPaid, sellStock } from "../orders/confirm.js";
import { ordersRepository } from "../orders/repository.js";
import { postRefund, returnStock } from "../orders/returns.js";
import { MESSAGES_ORDERS, transitionOrder } from "../orders/service.js";
import { channelKind } from "../orders/state-machine.js";
import type { PaymentService } from "../payments/ensure.js";
import { MESSAGES_PROTECTION } from "../protection/rules.js";
import { inTrial } from "../protection/trial.js";
import { refundsRepository } from "../refunds/repository.js";
import { requestRefund } from "../refunds/service.js";
import { shipmentsRepository } from "../shipments/repository.js";
import type { BookingService } from "../shipping/booking.js";
import { codHistory, MESSAGES_COD } from "../shipping/cod.js";
import { releaseReservation } from "../stock/service.js";
import { releaseRedemption } from "../vouchers/service.js";
import { sellerOrdersRepository as repo } from "./repository.js";
import type { CancelBody, OrderDetail, OrderListItem, OrderListQuery, ShipBody } from "./schema.js";

function toItem(order: OrderRow, channel: SalesChannelRow): OrderListItem {
  return {
    id: order.id,
    number: order.number,
    status: order.status,
    channel: { id: channel.id, type: channel.type, name: channel.name },
    buyer_name: order.address.recipient ?? order.buyerSnapshot.name ?? "",
    total: order.total,
    payment_method: order.paymentMethod,
    created_at: order.createdAt.toISOString(),
  };
}

export const MESSAGES_SELLER_PAYMENTS = {
  manualOrder: "Pesanan ini dibayar lewat transfer manual",
  gatewayOrder: "Pesanan ini dibayar online: gunakan Periksa pembayaran",
} as const;

type PendingExpiry = { gateway: PaymentGateway; credentials: GatewayCredentials; ref: string };

export function createSellerOrdersService(
  db: Db,
  deps: {
    payments: PaymentService;
    booking: BookingService;
    log?: { warn(obj: object, msg: string): void };
  }
) {
  const scoped = <T>(caller: ShopCaller, fn: (tx: Db) => Promise<T>) =>
    withShop(db, caller.shopId, fn);

  async function locked(tx: Db, id: string): Promise<OrderRow> {
    const order = await ordersRepository.lock(tx, id);
    if (!order) throw new AppError(404, MESSAGES_ORDERS.notFound);
    return order;
  }

  async function detail(tx: Db, id: string): Promise<OrderDetail> {
    const found = await repo.find(tx, id);
    if (!found) throw new AppError(404, MESSAGES_ORDERS.notFound);
    const { order, channel } = found;
    const [lines, history, ledger, courier] = await Promise.all([
      ordersRepository.linesOf(tx, [id]),
      repo.history(tx, id),
      repo.ledger(tx, id),
      deps.booking.view(tx, order, channel),
    ]);
    const shop = await ordersRepository.shop(tx, order.shopId);
    const refund = (await refundsRepository.forOrders(tx, [id])).get(id);
    const phone = order.paymentMethod === "cod" ? order.buyerPhoneE164 : null;
    return {
      ...toItem(order, channel),
      external_order_id: order.externalOrderId,
      buyer_history: phone ? await codHistory(tx, order.shopId, phone, order.id) : null,
      buyer: {
        email: order.buyerSnapshot.email ?? null,
        name: order.buyerSnapshot.name ?? null,
        phone: order.buyerSnapshot.phone ?? null,
      },
      address: order.address,
      subtotal: order.subtotal,
      discount_amount: order.discountAmount,
      voucher_code: order.voucherCode,
      shipping_cost: order.shippingCost,
      tax_amount: order.taxAmount,
      payment: {
        method: order.paymentMethod,
        expires_at: order.paymentExpiresAt?.toISOString() ?? null,
        paid_at: order.paidAt?.toISOString() ?? null,
        channel: order.paymentChannel,
      },
      shipment: {
        courier: order.courier,
        service: order.service,
        tracking_number: order.trackingNumber,
      },
      ...courier,
      can_ship_manually: !(shop && inTrial(shop)) && order.paymentMethod !== "cod",
      ship_deadline_at: order.shipDeadlineAt?.toISOString() ?? null,
      buyer_protected: order.buyerProtected,
      refund: refund
        ? {
            status: refund.status,
            amount: refund.amount,
            failure: refund.failure,
            updated_at: refund.updatedAt.toISOString(),
          }
        : null,
      lines: lines.map((l) => ({
        variant_id: l.variantId,
        product_name: l.productName,
        variant_label: l.variantLabel,
        sku: l.sku,
        unit_price: l.unitPrice,
        qty: l.qty,
        line_total: l.lineTotal,
      })),
      history: history.map((e) => ({
        from_status: e.fromStatus,
        to_status: e.toStatus,
        source: e.source,
        actor: e.actor,
        note: e.note,
        created_at: e.createdAt.toISOString(),
      })),
      ledger: ledger.map((e) => ({
        type: e.type,
        amount: e.amount,
        occurred_at: e.occurredAt.toISOString(),
      })),
    };
  }

  return {
    list(caller: ShopCaller, q: OrderListQuery) {
      return scoped(caller, async (tx) => {
        const { rows, total } = await repo.list(tx, {
          offset: (q.page - 1) * q.page_size,
          limit: q.page_size,
          status: q.status,
          channelId: q.channel_id,
          search: q.search,
        });
        return { items: rows.map((r) => toItem(r.order, r.channel)), total };
      });
    },

    get(caller: ShopCaller, id: string): Promise<OrderDetail> {
      return scoped(caller, (tx) => detail(tx, id));
    },

    /**
     * Idempotent (Review Focus 3): a second confirm changes nothing. Manual transfer only: a
     * gateway order is confirmed by its gateway (webhook or "Periksa pembayaran"), which also
     * posts the gateway fee.
     */
    confirmPayment(caller: ShopCaller, id: string): Promise<OrderDetail> {
      return scoped(caller, async (tx) => {
        const order = await locked(tx, id);
        if (order.paymentAccountId) throw new AppError(422, MESSAGES_SELLER_PAYMENTS.gatewayOrder);
        await confirmPaid(tx, id, { source: "seller", actor: caller.userName, now: new Date() });
        return detail(tx, id);
      });
    },

    /**
     * "Terima pesanan" on a COD order: its reservation becomes a sale. Stock released after
     * the time limit and bought since → 409; the order keeps waiting for a reject.
     */
    accept(caller: ShopCaller, id: string): Promise<OrderDetail> {
      return scoped(caller, async (tx) => {
        const order = await locked(tx, id);
        if (order.status !== "awaiting_confirmation") {
          throw new AppError(422, MESSAGES_ORDERS.badTransition);
        }
        await sellStock(tx, order, caller.userName, new Date(), MESSAGES_COD.stockGone);
        await transitionOrder(tx, {
          order,
          to: "processing",
          source: "seller",
          actor: caller.userName,
        });
        return detail(tx, id);
      });
    },

    ship(caller: ShopCaller, id: string, body: ShipBody): Promise<OrderDetail> {
      return scoped(caller, async (tx) => {
        const order = await locked(tx, id);
        // The cash is collected by the courier booked here; a seller's own parcel can't do that.
        if (order.paymentMethod === "cod") throw new AppError(422, MESSAGES_COD.courierOnly);
        const shop = await ordersRepository.shop(tx, order.shopId);
        if (shop && inTrial(shop)) throw new AppError(422, MESSAGES_PROTECTION.shipByCourier);
        await deps.booking.assertNoneComing(tx, id);
        await transitionOrder(tx, {
          order,
          to: "shipped",
          source: "seller",
          actor: caller.userName,
          patch: {
            trackingNumber: body.tracking_number,
            ...(body.courier ? { courier: body.courier } : {}),
          },
        });
        // F6: our own checkouts get a shipment record; orders.tracking_number stays as a cached
        // copy. A marketplace ships with its own logistics, so its orders get none.
        const channel = await ordersRepository.channel(tx, order.channelId);
        if (channelKind(channel?.type ?? "own_store") !== "direct") return detail(tx, id);
        await shipmentsRepository.createForOrder(tx, {
          order,
          providerKind: "seller_own",
          provider: body.courier ?? order.courier,
          service: order.service,
          trackingNumber: body.tracking_number,
          cost: order.shippingCost,
        });
        return detail(tx, id);
      });
    },

    complete(caller: ShopCaller, id: string): Promise<OrderDetail> {
      return scoped(caller, async (tx) => {
        const order = await locked(tx, id);
        // Its income is posted when the courier reports the cash collected, never by hand.
        if (order.paymentMethod === "cod") {
          throw new AppError(422, MESSAGES_COD.completesOnDelivery);
        }
        await transitionOrder(tx, {
          order,
          to: "completed",
          source: "seller",
          actor: caller.userName,
        });
        return detail(tx, id);
      });
    },

    /** "Barang sudah kembali": the returned parcel arrived, so its units are sellable again. */
    receive(caller: ShopCaller, id: string): Promise<OrderDetail> {
      return scoped(caller, async (tx) => {
        const order = await locked(tx, id);
        await transitionOrder(tx, {
          order,
          to: "returned",
          source: "seller",
          actor: caller.userName,
        });
        await returnStock(tx, order, { actor: caller.userName, note: "Paket kembali" });
        return detail(tx, id);
      });
    },

    /**
     * The money for a returned order went back to the buyer. Only once the goods are back: a
     * paid order is refunded through `cancel`, which also returns its stock.
     */
    refund(caller: ShopCaller, id: string): Promise<OrderDetail> {
      return scoped(caller, async (tx) => {
        const order = await locked(tx, id);
        if (order.paymentMethod === "cod") throw new AppError(422, MESSAGES_COD.nothingToRefund);
        if (order.status !== "returned") throw new AppError(422, MESSAGES_ORDERS.badTransition);
        await transitionOrder(tx, {
          order,
          to: "refunded",
          source: "seller",
          actor: caller.userName,
        });
        await postRefund(tx, order);
        return detail(tx, id);
      });
    },

    /**
     * Unpaid: the reservation is released. Paid/processing: the sold units come back with a
     * `return` movement; `refunded` posts the money going back. A booked courier is cancelled
     * first; when that fails, the order stays.
     */
    async cancel(caller: ShopCaller, id: string, body: CancelBody): Promise<OrderDetail> {
      let expiry: PendingExpiry | null = null;
      await deps.booking.cancelIfComing(caller, id);
      const result = await scoped(caller, async (tx) => {
        const order = await locked(tx, id);
        await deps.booking.assertNoneComing(tx, id);
        if (body.refunded && order.paymentMethod === "cod") {
          throw new AppError(422, MESSAGES_COD.nothingToRefund);
        }
        if (order.status === "pending_payment" && order.paymentAccountId && order.paymentRef) {
          // Read under the lock; the gateway call waits until the cancel has committed.
          const g = await deps.payments.gatewayOf(tx, order).catch(() => null);
          if (g) expiry = { ...g, ref: order.paymentRef };
        }
        const wasSold = order.status === "paid" || order.status === "processing";
        await transitionOrder(tx, {
          order,
          to: "cancelled",
          source: "seller",
          actor: caller.userName,
          note: body.reason,
        });
        if (!wasSold) {
          await releaseReservation(tx, id, caller.userName);
          await releaseRedemption(tx, id);
        } else {
          await returnStock(tx, order, { actor: caller.userName, note: body.reason });
          // A protected prepaid order goes back through the seller's gateway; the ledger refund
          // is posted when that refund succeeds, never here.
          if (
            order.buyerProtected &&
            (order.paymentMethod === "midtrans" || order.paymentMethod === "xendit")
          )
            await requestRefund(tx, order, new Date());
          else if (body.refunded) await postRefund(tx, order);
        }
        return detail(tx, id);
      });
      const pending = expiry as PendingExpiry | null;
      if (pending) {
        // A failed expiry is only logged: a later payment hits a cancelled order and stays
        // recorded for a manual refund (spec §7).
        await pending.gateway.expirePayment?.(pending.credentials, pending.ref).catch((err) => {
          deps.log?.warn({ err, orderId: id }, "invoice not expired after cancel");
        });
      }
      return result;
    },

    /**
     * "Periksa pembayaran": asks the gateway with the order's own account (even when it was
     * replaced since) and confirms a paid order; a pending one is answered unchanged.
     */
    async checkPayment(caller: ShopCaller, id: string): Promise<OrderDetail> {
      const ctx = await scoped(caller, async (tx) => {
        const order = await locked(tx, id);
        if (!order.paymentAccountId) throw new AppError(422, MESSAGES_SELLER_PAYMENTS.manualOrder);
        return { order, ...(await deps.payments.gatewayOf(tx, order)) };
      });
      const { order, gateway, credentials } = ctx;
      const ref =
        order.paymentRef ??
        (
          await gateway.findPayment?.(credentials, {
            kind: "order",
            id: order.id,
            number: order.number,
          })
        )?.externalRef;
      const event = ref ? await gateway.fetchStatus?.(credentials, ref) : null;
      return scoped(caller, async (tx) => {
        if (ref && !order.paymentRef)
          await ordersRepository.setPayment(tx, id, { paymentRef: ref });
        if (event?.status === "paid" && event.payableId === order.id) {
          await deps.payments.confirmFromGateway(tx, await locked(tx, id), event, gateway.method);
        }
        return detail(tx, id);
      });
    },

    /** A new link for the buyer's status page; the old one stops working. */
    rotateStatusToken(caller: ShopCaller, id: string): Promise<{ status_token: string }> {
      return scoped(caller, async (tx) => {
        await locked(tx, id);
        const { token, hash } = newToken();
        await repo.setStatusTokenHash(tx, id, hash);
        return { status_token: token };
      });
    },
  };
}

export type SellerOrdersService = ReturnType<typeof createSellerOrdersService>;
