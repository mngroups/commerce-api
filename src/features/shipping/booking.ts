import { AppError } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import { AlreadyMovingError, QUOTA_CODE } from "../../adapters/shipping/biteship.js";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import type {
  OrderRow,
  Pickup,
  SalesChannelRow,
  ShipmentRow,
  ShopRow,
  ShopShippingAccountRow,
} from "../../db/schema/index.js";
import { shops } from "../../db/schema/index.js";
import { withShop } from "../../db/with-shop.js";
import { enqueue } from "../../jobs/outbox.js";
import type { SecretBox } from "../../lib/secret-box.js";
import type {
  BookResult,
  CourierAggregator,
  CourierContact,
  CourierItem,
  CourierOrder,
  CourierRate,
} from "../../ports/courier.js";
import { mailPayload } from "../mail/content.js";
import { ordersRepository } from "../orders/repository.js";
import { MESSAGES_ORDERS } from "../orders/service.js";
import { channelKind } from "../orders/state-machine.js";
import { shipmentsRepository } from "../shipments/repository.js";
import {
  clearQuotaProblem,
  keyOf,
  noteQuotaProblem,
  servingAccount,
  shippingAccountById,
} from "./accounts.js";
import { applyCourierOrder } from "./apply.js";
import { MESSAGES_COD } from "./cod.js";
import { BOOK_MESSAGES, MESSAGES_SHIPPING } from "./messages.js";
import type { OrderCourier, ShippingLabel } from "./schema.js";
import { pickupContact } from "./seller-service.js";

/**
 * How long Biteship's webhook gets to name an unanswered booking before the seller may give up
 * on it. Such a booking is never sent again by itself: Biteship's `reference_id` does not stop a
 * second courier (sandbox, 2026-12-17).
 */
const GIVE_UP_MS = 10 * 60_000;

type By = { source: "seller" | "system"; actor: string };
const SYSTEM: By = { source: "system", actor: "biteship" };

const bookable = (order: OrderRow, channel: SalesChannelRow | null) =>
  ["paid", "processing"].includes(order.status) &&
  channelKind(channel?.type ?? "own_store") === "direct";

/** A courier is asked for or on its way to the shop: it must be cancelled before anything else. */
export const coming = (s: ShipmentRow | null): s is ShipmentRow =>
  s?.providerKind === "aggregator" && (s.status === "booking" || s.status === "pending");

/** A booking Biteship never answered, old enough for its webhook to have named it by now. */
export const unansweredBooking = (s: ShipmentRow | null, now: Date): s is ShipmentRow =>
  s?.providerKind === "aggregator" &&
  s.status === "booking" &&
  !s.externalId &&
  now.getTime() - s.createdAt.getTime() >= GIVE_UP_MS;

/** The cash the courier collects at the door; 0 for a prepaid order. */
const codAmountOf = (order: OrderRow) => (order.paymentMethod === "cod" ? order.total : 0);

function destinationOf(order: OrderRow): CourierContact {
  const a = order.address;
  const postalCode = a.postal_code ?? "";
  if (!/^\d{5}$/.test(postalCode)) throw new AppError(422, MESSAGES_SHIPPING.noPostalCode);
  return {
    name: a.recipient ?? "",
    phone: a.phone ?? "",
    address: [a.line1, a.district, a.city, a.province].filter(Boolean).join(", "),
    postalCode,
    ...(a.note ? { note: a.note } : {}),
  };
}

async function itemsOf(tx: Db, orderId: string): Promise<CourierItem[]> {
  return (await ordersRepository.linesOf(tx, [orderId])).map((l) => ({
    name: l.productName,
    value: l.unitPrice,
    qty: l.qty,
    weightGrams: l.weightGrams,
  }));
}

/**
 * Books, cancels and follows couriers with the shop's own account. Every call to the aggregator
 * runs outside a transaction; the `booking` row written before it is what stops a second one.
 */
export function createBookingService(
  db: Db,
  deps: {
    aggregator: CourierAggregator;
    box: SecretBox | null;
    /** Never in production: lets a test account serve real orders. */
    sandboxCheckout: boolean;
    log?: { warn(obj: object, msg: string): void };
  }
) {
  function keyFor(account: ShopShippingAccountRow): string {
    if (!deps.box) throw new AppError(503, MESSAGES_SHIPPING.unavailable);
    return keyOf(deps.box, account);
  }

  async function locked(tx: Db, orderId: string): Promise<OrderRow> {
    const order = await ordersRepository.lock(tx, orderId);
    if (!order) throw new AppError(404, MESSAGES_ORDERS.notFound);
    return order;
  }

  /** The order's account, address and goods; throws when no courier can be booked for it. */
  async function readyToBook(tx: Db, orderId: string) {
    const order = await locked(tx, orderId);
    if (!bookable(order, await ordersRepository.channel(tx, order.channelId)))
      throw new AppError(422, MESSAGES_SHIPPING.notBookable);
    const account = deps.box ? await servingAccount(tx, order.shopId, deps.sandboxCheckout) : null;
    if (!account) throw new AppError(409, MESSAGES_SHIPPING.notConnected);
    const destination = destinationOf(order);
    return { order, account, destination, items: await itemsOf(tx, orderId) };
  }

  const apply = (
    shopId: string,
    shipmentId: string,
    answer: CourierOrder,
    fetchedAt: Date,
    by: By = SYSTEM
  ) =>
    withShop(db, shopId, (tx) => applyCourierOrder(tx, { shipmentId, answer, fetchedAt, ...by }));

  /** Marks the account, and tells the seller and the operators, the first time only. */
  async function reportQuota(tx: Db, shopId: string, accountId: string | null): Promise<void> {
    const account = accountId && (await shippingAccountById(tx, accountId));
    if (!account || !(await noteQuotaProblem(tx, account, QUOTA_CODE))) return;
    const [shop] = await tx
      .select({ email: shops.billingEmail, name: shops.name })
      .from(shops)
      .where(eq(shops.id, shopId));
    if (shop?.email) {
      await enqueue(tx, {
        shopId,
        topic: "notification.send",
        payload: mailPayload(shop.email, "Kuota pesanan Biteship habis", {
          title: "Kuota pesanan Biteship habis",
          intro: `Biteship menolak pesanan kurir untuk ${shop.name} karena kuota pesanan bulanan paketnya sudah habis, jadi kurir belum bisa dipesan.`,
          note: "Naikkan paket di dasbor Biteship, lalu buka Pengaturan pengiriman di Omza dan tekan “Periksa lagi”.",
          from: "omza",
        }),
      });
    }
    await enqueue(tx, {
      shopId,
      topic: "operator.alert",
      payload: { shop_id: shopId, kind: "biteship_quota" },
    });
  }

  /** The second half of a booking: what the aggregator answered goes into the database. */
  async function settle(
    shipment: ShipmentRow,
    result: BookResult,
    askedAt: Date,
    by: By
  ): Promise<void> {
    const shopId = shipment.operatorShopId;
    if (result.ok) {
      // The same transaction records the booking and clears the quota mark: it worked.
      return withShop(db, shopId, async (tx) => {
        await applyCourierOrder(tx, {
          shipmentId: shipment.id,
          answer: result.order,
          fetchedAt: askedAt,
          ...by,
        });
        if (shipment.shippingAccountId) await clearQuotaProblem(tx, shipment.shippingAccountId);
      });
    }
    switch (result.reason) {
      case "unknown":
        // The webhook or the seller (`link`) names it.
        deps.log?.warn({ shipmentId: shipment.id }, "courier booking without an answer");
        return;
      default: {
        const { reason } = result;
        await withShop(db, shopId, async (tx) => {
          const now = await shipmentsRepository.lockById(tx, shipment.id);
          if (now?.shipment.status !== "booking") return;
          await shipmentsRepository.update(tx, shipment.id, { status: "failed", failure: reason });
          if (reason === "limit") await reportQuota(tx, shopId, shipment.shippingAccountId);
        });
        if (by.source === "seller") throw new AppError(422, BOOK_MESSAGES[reason]);
      }
    }
  }

  async function ask(
    shipment: ShipmentRow,
    p: { account: ShopShippingAccountRow; destination: CourierContact; items: CourierItem[] },
    by: By
  ): Promise<void> {
    const key = keyFor(p.account);
    const askedAt = new Date();
    const result = await deps.aggregator.book(key, {
      referenceId: shipment.id,
      origin: pickupContact(p.account.pickup),
      destination: p.destination,
      courierCode: shipment.provider,
      serviceCode: shipment.service,
      items: p.items,
      ...(shipment.codAmount > 0 ? { codAmount: shipment.codAmount } : {}),
    });
    await settle(shipment, result, askedAt, by);
  }

  /**
   * Asks the aggregator how one parcel stands and applies the answer. A booking without an
   * answer has no order id to ask about; see `GIVE_UP_MS`.
   */
  async function sync(shipmentId: string, shopId: string): Promise<void> {
    const todo = await withShop(db, shopId, async (tx) => {
      const shipment = (await shipmentsRepository.lockById(tx, shipmentId))?.shipment;
      const account =
        shipment?.shippingAccountId && (await shippingAccountById(tx, shipment.shippingAccountId));
      return shipment?.externalId && account ? { externalId: shipment.externalId, account } : null;
    });
    if (!todo) return;
    const fetchedAt = new Date();
    const answer = await deps.aggregator.get(keyFor(todo.account), todo.externalId);
    await apply(shopId, shipmentId, answer, fetchedAt);
  }

  /**
   * Gives up on a booking Biteship never answered, or the order would stay locked for good.
   * It may exist there after all, so only the seller decides this, after looking in Biteship.
   */
  async function release(caller: ShopCaller, shipmentId: string): Promise<void> {
    await withShop(db, caller.shopId, async (tx) => {
      const now = (await shipmentsRepository.lockById(tx, shipmentId))?.shipment;
      // Answered a moment ago: the seller looks at the new status first.
      if (now?.status !== "booking" || now.externalId)
        throw new AppError(409, MESSAGES_SHIPPING.courierBooked);
      if (Date.now() - now.createdAt.getTime() < GIVE_UP_MS)
        throw new AppError(409, MESSAGES_SHIPPING.tooSoon);
      await shipmentsRepository.update(tx, now.id, { status: "failed", failure: "unanswered" });
    });
    deps.log?.warn({ shipmentId, actor: caller.userName }, "unanswered courier booking given up");
  }

  async function cancelShipment(shipment: ShipmentRow, shopId: string): Promise<void> {
    if (!shipment.externalId) throw new AppError(409, MESSAGES_SHIPPING.checking);
    const account = await withShop(db, shopId, (tx) =>
      shippingAccountById(tx, shipment.shippingAccountId ?? "")
    );
    const key = keyFor(account as ShopShippingAccountRow);
    try {
      await deps.aggregator.cancel(key, shipment.externalId);
    } catch (err) {
      // Refused or unanswered: what Biteship says now decides.
      await sync(shipment.id, shopId).catch(() => undefined);
      const now = await withShop(db, shopId, (tx) => shipmentsRepository.lockById(tx, shipment.id));
      if (now?.shipment.status === "failed") return;
      throw err;
    }
    await apply(
      shopId,
      shipment.id,
      {
        id: shipment.externalId,
        referenceId: shipment.id,
        status: "cancelled",
        trackingNumber: null,
        trackingUrl: null,
        price: 0,
        codFee: 0,
      },
      new Date()
    );
  }

  /** Prices for the order's route; a COD order sees only services that collect cash. */
  async function ratesFor(p: Awaited<ReturnType<typeof readyToBook>>): Promise<CourierRate[]> {
    const codAmount = codAmountOf(p.order);
    const rates = await deps.aggregator.rates(keyFor(p.account), {
      origin: p.account.pickup.postal_code,
      destination: p.destination.postalCode,
      couriers: [...new Set([...p.account.couriers, p.order.courierCode ?? ""])].filter(Boolean),
      items: p.items,
      ...(codAmount > 0 ? { codAmount } : {}),
    });
    return (codAmount > 0 ? rates.filter((r) => r.cod) : rates).sort((a, b) => a.cost - b.cost);
  }

  return {
    /** Couriers for this order's route, for the seller who wants another one. */
    async rates(
      caller: ShopCaller,
      orderId: string
    ): Promise<{ rates: CourierRate[]; order: OrderRow; pickup: Pickup }> {
      const p = await withShop(db, caller.shopId, (tx) => readyToBook(tx, orderId));
      return { rates: await ratesFor(p), order: p.order, pickup: p.account.pickup };
    },

    async book(
      caller: ShopCaller,
      orderId: string,
      choice: { courierCode: string; serviceCode: string }
    ): Promise<void> {
      const first = await withShop(db, caller.shopId, (tx) => readyToBook(tx, orderId));
      if (codAmountOf(first.order) > 0) {
        // Checked before anything is written: a service that can't collect cash is never booked.
        const takes = (await ratesFor(first)).some(
          (r) => r.courierCode === choice.courierCode && r.serviceCode === choice.serviceCode
        );
        if (!takes) throw new AppError(422, MESSAGES_COD.serviceNoCod);
      }
      const { shipment, ...p } = await withShop(db, caller.shopId, async (tx) => {
        // The order's lock makes a second press wait here, and then find the first one's row.
        await locked(tx, orderId);
        const live = await shipmentsRepository.liveForOrder(tx, orderId);
        if (live && coming(live))
          throw new AppError(
            409,
            live.status === "booking" ? MESSAGES_SHIPPING.checking : MESSAGES_SHIPPING.courierBooked
          );
        const ready = await readyToBook(tx, orderId);
        const row = await shipmentsRepository.insertBooking(tx, {
          order: ready.order,
          accountId: ready.account.id,
          ...choice,
          cost: 0,
          codAmount: codAmountOf(ready.order),
        });
        return { ...ready, shipment: row };
      });
      await ask(shipment, p, { source: "seller", actor: caller.userName });
    },

    /** Until the parcel is picked up. The order keeps its status, ready for another courier. */
    async cancel(caller: ShopCaller, orderId: string): Promise<void> {
      const live = await withShop(db, caller.shopId, async (tx) => {
        await locked(tx, orderId);
        return shipmentsRepository.liveForOrder(tx, orderId);
      });
      if (live?.providerKind !== "aggregator") throw new AppError(409, MESSAGES_SHIPPING.noCourier);
      if (!coming(live)) throw new AppError(409, MESSAGES_SHIPPING.tooLate);
      if (live.status === "booking" && !live.externalId) return release(caller, live.id);
      await cancelShipment(live, caller.shopId);
    },

    /** Cancelling an order: its courier goes first. Nothing to do when none is coming. */
    async cancelIfComing(caller: ShopCaller, orderId: string): Promise<void> {
      const live = await withShop(db, caller.shopId, (tx) =>
        shipmentsRepository.liveForOrder(tx, orderId)
      );
      if (coming(live)) await cancelShipment(live, caller.shopId);
    },

    /**
     * The system's way to cancel a courier that is still coming (no user caller). `picked`: Biteship
     * refused because the parcel already moved; its real status has been recorded. Any other
     * failure throws, for the caller to retry.
     */
    async cancelComing(shopId: string, orderId: string): Promise<"cancelled" | "none" | "picked"> {
      const live = await withShop(db, shopId, (tx) =>
        shipmentsRepository.liveForOrder(tx, orderId)
      );
      if (!coming(live)) return "none";
      if (unansweredBooking(live, new Date())) {
        // Nobody will ever name it, and no seller is pressing "release": give it up here.
        await withShop(db, shopId, async (tx) => {
          const row = (await shipmentsRepository.lockById(tx, live.id))?.shipment;
          if (row?.status === "booking" && !row.externalId)
            await shipmentsRepository.update(tx, row.id, {
              status: "failed",
              failure: "unanswered",
            });
        });
        deps.log?.warn(
          { shipmentId: live.id },
          "unanswered courier booking given up at the deadline"
        );
        return "cancelled";
      }
      try {
        await cancelShipment(live, shopId);
        return "cancelled";
      } catch (err) {
        // Only Biteship's own refusal means moved; `cancelShipment` tried a sync before rethrowing
        // (it may have failed silently), so the status can still be stale until the next sync.
        if (err instanceof AlreadyMovingError) return "picked";
        throw err;
      }
    },

    /** Under the order's lock: refuses a step that would leave a booked courier behind. */
    async assertNoneComing(tx: Db, orderId: string): Promise<void> {
      if (coming(await shipmentsRepository.liveForOrder(tx, orderId)))
        throw new AppError(409, MESSAGES_SHIPPING.courierBooked);
    },

    /** "Periksa status". */
    async check(caller: ShopCaller, orderId: string): Promise<void> {
      const latest = await withShop(db, caller.shopId, async (tx) => {
        await locked(tx, orderId);
        return shipmentsRepository.latestForOrder(tx, orderId);
      });
      if (latest?.providerKind !== "aggregator")
        throw new AppError(409, MESSAGES_SHIPPING.noCourier);
      await sync(latest.id, caller.shopId);
    },

    /**
     * The seller names the Biteship order of a booking whose answer got lost. Only an order that
     * carries this shipment's reference is accepted, so no other parcel can be attached.
     */
    async link(caller: ShopCaller, orderId: string, externalId: string): Promise<void> {
      const { shipment, account } = await withShop(db, caller.shopId, async (tx) => {
        await locked(tx, orderId);
        const live = await shipmentsRepository.liveForOrder(tx, orderId);
        if (live?.providerKind !== "aggregator")
          throw new AppError(409, MESSAGES_SHIPPING.noCourier);
        if (live.status !== "booking" || live.externalId)
          throw new AppError(409, MESSAGES_SHIPPING.courierBooked);
        return {
          shipment: live,
          account: (await shippingAccountById(
            tx,
            live.shippingAccountId ?? ""
          )) as ShopShippingAccountRow,
        };
      });
      const fetchedAt = new Date();
      const answer = await deps.aggregator.get(keyFor(account), externalId);
      if (answer.referenceId !== shipment.id)
        throw new AppError(422, MESSAGES_SHIPPING.otherCourier);
      const by: By = { source: "seller", actor: caller.userName };
      await apply(caller.shopId, shipment.id, answer, fetchedAt, by);
    },

    sync,

    /**
     * A webhook named one of the aggregator's orders. It is read from the aggregator and applied
     * only to a shipment of this account; anything else is none of our business.
     */
    async applyExternal(account: ShopShippingAccountRow, externalId: string): Promise<void> {
      const key = keyFor(account);
      const fetchedAt = new Date();
      const answer = await deps.aggregator.get(key, externalId);
      await withShop(db, account.shopId, async (tx) => {
        const shipment = await shipmentsRepository.ofAccount(tx, account.id, answer);
        if (shipment) await applyCourierOrder(tx, { shipmentId: shipment.id, answer, fetchedAt });
      });
    },

    /**
     * The order's shipping label, once it has a waybill: Biteship's own PDF when the shop's plan
     * has the label API, otherwise the facts for the admin to print one. Biteship being down
     * or not knowing the parcel falls back too; a label still being made says so.
     */
    async label(caller: ShopCaller, orderId: string): Promise<ShippingLabel> {
      const found = await withShop(db, caller.shopId, async (tx) => {
        const order = await locked(tx, orderId);
        const latest = await shipmentsRepository.latestForOrder(tx, orderId);
        const account = latest?.shippingAccountId
          ? await shippingAccountById(tx, latest.shippingAccountId)
          : null;
        const shop = (await ordersRepository.shop(tx, order.shopId)) as ShopRow;
        const lines = await ordersRepository.linesOf(tx, [orderId]);
        return { order, latest, account, shop, lines };
      });
      const { order, latest, account, shop, lines } = found;
      const tracking = latest?.trackingNumber ?? order.trackingNumber;
      if (!tracking) throw new AppError(409, MESSAGES_SHIPPING.noLabel);

      if (latest?.providerKind === "aggregator" && latest.externalId && account && deps.box) {
        try {
          const url = await deps.aggregator.label(keyFor(account), latest.externalId);
          if (url) return { source: "biteship", url };
        } catch (err) {
          if (err instanceof AppError && err.code === 503) throw err;
          deps.log?.warn({ err, orderId }, "biteship label not available, printing our own");
        }
      }

      const a = order.address;
      const own = shop.address;
      const sender = account
        ? { ...account.pickup }
        : {
            name: shop.name,
            phone: "",
            address: own
              ? [own.line1, own.district, own.city, own.province].filter(Boolean).join(", ")
              : "",
            postal_code: own?.postal_code ?? "",
          };
      return {
        source: "omza",
        label: {
          shop_name: shop.name,
          order_number: order.number,
          tracking_number: tracking,
          courier: latest?.provider ?? order.courier,
          service: latest?.service ?? order.service,
          sender,
          receiver: {
            name: a.recipient ?? "",
            phone: a.phone ?? "",
            address: [a.line1, a.district, a.city, a.province].filter(Boolean).join(", "),
            postal_code: a.postal_code ?? "",
          },
          items: lines.map((l) => ({
            name: `${l.productName}${l.variantLabel ? ` (${l.variantLabel})` : ""}`,
            qty: l.qty,
          })),
          weight_grams: lines.reduce((sum, l) => sum + l.weightGrams * l.qty, 0),
          cod_amount: codAmountOf(order),
          note: a.note || null,
        },
      };
    },

    /** What the seller's order page shows about the courier. */
    async view(
      tx: Db,
      order: OrderRow,
      channel: SalesChannelRow
    ): Promise<{ courier: OrderCourier | null; can_book: boolean }> {
      const latest = await shipmentsRepository.latestForOrder(tx, order.id);
      const account =
        latest?.providerKind === "aggregator" && latest.shippingAccountId
          ? await shippingAccountById(tx, latest.shippingAccountId)
          : null;
      const free = bookable(order, channel) && !coming(latest) && deps.box !== null;
      return {
        courier:
          latest && account
            ? {
                status: latest.status,
                courier_code: latest.provider,
                service_code: latest.service,
                cost: latest.cost,
                tracking_url: latest.trackingUrl,
                failure: latest.failure,
                mode: account.mode,
              }
            : null,
        can_book: free && (await servingAccount(tx, order.shopId, deps.sandboxCheckout)) !== null,
      };
    },
  };
}

export type BookingService = ReturnType<typeof createBookingService>;
