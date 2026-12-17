import { AppError } from "@mono/server-kit";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import type {
  OrderRow,
  Pickup,
  SalesChannelRow,
  ShipmentRow,
  ShopShippingAccountRow,
} from "../../db/schema/index.js";
import { withShop } from "../../db/with-shop.js";
import type { SecretBox } from "../../lib/secret-box.js";
import type {
  BookResult,
  CourierAggregator,
  CourierContact,
  CourierItem,
  CourierOrder,
  CourierRate,
} from "../../ports/courier.js";
import { ordersRepository } from "../orders/repository.js";
import { MESSAGES_ORDERS } from "../orders/service.js";
import { channelKind } from "../orders/state-machine.js";
import { shipmentsRepository } from "../shipments/repository.js";
import { keyOf, servingAccount, shippingAccountById } from "./accounts.js";
import { applyCourierOrder } from "./apply.js";
import { BOOK_MESSAGES, MESSAGES_SHIPPING } from "./messages.js";
import type { OrderCourier } from "./schema.js";
import { pickupContact } from "./seller-service.js";

/**
 * How long a booking call may still be under way: longer than the aggregator's own timeout.
 * Asking again sooner could book two couriers.
 */
const IN_FLIGHT_MS = 30_000;
/** How long an unanswered booking is looked for before the seller may give up on it. */
const GIVE_UP_MS = 10 * 60_000;
/**
 * `failure` of a `booking` row refused as a duplicate without an order id: a courier exists, but
 * we cannot name it. Such a booking is never sent again: Biteship frees the reference once that
 * courier is cancelled, so a repeat would send a second, paid one (sandbox, 2026-12-17).
 */
const DUPLICATE = "duplicate";

type By = { source: "seller" | "system"; actor: string };
const SYSTEM: By = { source: "system", actor: "biteship" };

const bookable = (order: OrderRow, channel: SalesChannelRow | null) =>
  ["paid", "processing"].includes(order.status) &&
  channelKind(channel?.type ?? "own_store") === "direct";

/** A courier is asked for or on its way to the shop: it must be cancelled before anything else. */
const coming = (s: ShipmentRow | null): s is ShipmentRow =>
  s?.providerKind === "aggregator" && (s.status === "booking" || s.status === "pending");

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

  /** The second half of a booking: what the aggregator answered goes into the database. */
  async function settle(
    shipment: ShipmentRow,
    key: string,
    result: BookResult,
    askedAt: Date,
    by: By
  ): Promise<void> {
    const shopId = shipment.operatorShopId;
    if (result.ok) return apply(shopId, shipment.id, result.order, askedAt, by);
    switch (result.reason) {
      case "duplicate": {
        // Booked by an earlier try. Without an id, the webhook or the seller (`link`) names it.
        const { orderId } = result;
        // An id is kept even when reading it fails: it can be followed and cancelled from here on.
        await withShop(db, shopId, async (tx) => {
          const now = await shipmentsRepository.lockById(tx, shipment.id);
          if (now?.shipment.status === "booking" && !now.shipment.externalId)
            await shipmentsRepository.update(
              tx,
              shipment.id,
              orderId ? { externalId: orderId } : { failure: DUPLICATE }
            );
        });
        if (!orderId) {
          deps.log?.warn({ shipmentId: shipment.id }, "courier booked before, order id unknown");
          return;
        }
        const fetchedAt = new Date();
        const answer = await deps.aggregator.get(key, orderId);
        return apply(shopId, shipment.id, answer, fetchedAt, by);
      }
      case "unknown":
        deps.log?.warn({ shipmentId: shipment.id }, "courier booking without an answer");
        return;
      default: {
        const { reason } = result;
        await withShop(db, shopId, async (tx) => {
          const now = await shipmentsRepository.lockById(tx, shipment.id);
          if (now?.shipment.status !== "booking") return;
          await shipmentsRepository.update(tx, shipment.id, { status: "failed", failure: reason });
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
    await settle(shipment, key, result, askedAt, by);
  }

  /**
   * Asks the aggregator how one parcel stands and applies the answer. An unanswered booking is
   * sent again with the same reference, which either finds the first try or makes the booking.
   * One already refused as a duplicate is left alone.
   */
  async function sync(shipmentId: string, shopId: string): Promise<void> {
    const todo = await withShop(db, shopId, async (tx) => {
      const found = await shipmentsRepository.lockById(tx, shipmentId);
      const account =
        found?.shipment.shippingAccountId &&
        (await shippingAccountById(tx, found.shipment.shippingAccountId));
      if (!found || !account) return null;
      const { shipment, order } = found;
      if (shipment.status !== "booking" || shipment.externalId)
        return { shipment, account, repeat: null };
      if (shipment.failure === DUPLICATE) return null;
      if (Date.now() - shipment.updatedAt.getTime() < IN_FLIGHT_MS) return null;
      // Claims this try: `updated_at` keeps the next one waiting.
      await shipmentsRepository.update(tx, shipment.id, { updatedAt: new Date() });
      const repeat = { destination: destinationOf(order), items: await itemsOf(tx, order.id) };
      return { shipment, account, repeat };
    });
    if (!todo) return;
    const { shipment, account, repeat } = todo;
    if (repeat) return ask(shipment, { account, ...repeat }, SYSTEM);
    if (!shipment.externalId) return;
    const key = keyFor(account);
    const fetchedAt = new Date();
    const answer = await deps.aggregator.get(key, shipment.externalId);
    await apply(shopId, shipment.id, answer, fetchedAt);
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
        throw new AppError(409, MESSAGES_SHIPPING.checking);
      const age = (at: Date) => Date.now() - at.getTime();
      if (age(now.createdAt) < GIVE_UP_MS || age(now.updatedAt) < IN_FLIGHT_MS)
        throw new AppError(409, MESSAGES_SHIPPING.tooSoon);
      await shipmentsRepository.update(tx, now.id, { status: "failed", failure: "unanswered" });
    });
    deps.log?.warn({ shipmentId, actor: caller.userName }, "unanswered courier booking given up");
  }

  async function cancelShipment(shipment: ShipmentRow, caller: ShopCaller): Promise<void> {
    if (!shipment.externalId) throw new AppError(409, MESSAGES_SHIPPING.checking);
    const account = await withShop(db, caller.shopId, (tx) =>
      shippingAccountById(tx, shipment.shippingAccountId ?? "")
    );
    const key = keyFor(account as ShopShippingAccountRow);
    try {
      await deps.aggregator.cancel(key, shipment.externalId);
    } catch (err) {
      // Refused or unanswered: what Biteship says now decides.
      await sync(shipment.id, caller.shopId).catch(() => undefined);
      const now = await withShop(db, caller.shopId, (tx) =>
        shipmentsRepository.lockById(tx, shipment.id)
      );
      if (now?.shipment.status === "failed") return;
      throw err;
    }
    await apply(
      caller.shopId,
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

  return {
    /** Couriers for this order's route, for the seller who wants another one. */
    async rates(
      caller: ShopCaller,
      orderId: string
    ): Promise<{ rates: CourierRate[]; order: OrderRow; pickup: Pickup }> {
      const p = await withShop(db, caller.shopId, (tx) => readyToBook(tx, orderId));
      const rates = await deps.aggregator.rates(keyFor(p.account), {
        origin: p.account.pickup.postal_code,
        destination: p.destination.postalCode,
        couriers: [...new Set([...p.account.couriers, p.order.courierCode ?? ""])].filter(Boolean),
        items: p.items,
      });
      rates.sort((a, b) => a.cost - b.cost);
      return { rates, order: p.order, pickup: p.account.pickup };
    },

    async book(
      caller: ShopCaller,
      orderId: string,
      choice: { courierCode: string; serviceCode: string }
    ): Promise<void> {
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
          codAmount: 0,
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
      await cancelShipment(live, caller);
    },

    /** Cancelling an order: its courier goes first. Nothing to do when none is coming. */
    async cancelIfComing(caller: ShopCaller, orderId: string): Promise<void> {
      const live = await withShop(db, caller.shopId, (tx) =>
        shipmentsRepository.liveForOrder(tx, orderId)
      );
      if (coming(live)) await cancelShipment(live, caller);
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
