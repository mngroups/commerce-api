import type { OrderStatus, StoreOrder } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import { transferInstructions } from "../../adapters/payment/manual-transfer.js";
import type { Db } from "../../db/client.js";
import type {
  BuyerSnapshot,
  OrderLineRow,
  OrderRefundRow,
  OrderRow,
  ShipmentRow,
  ShopRow,
  StatusSource,
} from "../../db/schema/index.js";
import { enqueue } from "../../jobs/outbox.js";
import { newToken } from "../../lib/tokens.js";
import { variantLabel } from "../cart/service.js";
import { type MailContent, mailPayload } from "../mail/content.js";
import { clientKeyMode } from "../payments/key-mode.js";
import { graduateIfEarned } from "../protection/trial.js";
import { refundViaApi } from "../refunds/refundable.js";
import { MESSAGES_STOCK, recordMovement } from "../stock/service.js";
import { formatRupiah } from "../vouchers/service.js";
import { postLedger } from "./ledger.js";
import { nextOrderNumber } from "./numbering.js";
import { stockHasLeft } from "./paid.js";
import { ordersRepository as repo } from "./repository.js";
import { canTransition, channelKind } from "./state-machine.js";

export const MESSAGES_ORDERS = {
  badTransition: "Status pesanan tidak bisa diubah",
  notFound: "Pesanan tidak ditemukan",
} as const;

/** A COD order accepted, rejected or lapsed; its other mails are the prepaid ones. */
function codMail(
  order: OrderRow,
  source: StatusSource
): { subject: string; content: MailContent } | null {
  const rows = [
    { label: "Pesanan", value: order.number },
    { label: "Total", value: formatRupiah(order.total) },
  ];
  if (order.status === "processing") {
    return {
      subject: `Pesanan dikonfirmasi — ${order.number}`,
      content: {
        title: "Pesanan dikonfirmasi",
        intro: `Toko sudah mengonfirmasi pesananmu. Siapkan uang tunai ${formatRupiah(order.total)} saat kurir datang.`,
        rows,
      },
    };
  }
  if (order.status !== "cancelled" || source === "buyer") return null;
  const lapsed = source === "system";
  return {
    subject: `Pesanan dibatalkan — ${order.number}`,
    content: {
      title: "Pesanan dibatalkan",
      intro: lapsed
        ? "Toko tidak mengonfirmasi pesananmu dalam 24 jam, jadi pesanan ini dibatalkan."
        : "Toko membatalkan pesananmu.",
      rows,
      note: "Kamu tidak perlu membayar apa pun.",
    },
  };
}

/** What the buyer is told when the order reaches these statuses. */
function buyerMail(
  order: OrderRow,
  source: StatusSource,
  refundByShop = false
): { subject: string; content: MailContent } | null {
  const number = { label: "Pesanan", value: order.number };
  const total = { label: "Total", value: formatRupiah(order.total) };
  if (order.paymentMethod === "cod" && order.status !== "shipped") return codMail(order, source);
  switch (order.status) {
    case "paid":
      return {
        subject: `Pembayaran diterima — ${order.number}`,
        content: {
          title: "Pembayaran diterima",
          intro: "Terima kasih! Pesananmu segera diproses.",
          rows: [number, total],
        },
      };
    case "shipped":
      return {
        subject: `Pesanan dikirim — ${order.number}`,
        content: {
          title: "Pesanan dikirim",
          intro: "Pesananmu sedang dalam perjalanan.",
          rows: [
            number,
            { label: "Kurir", value: `${order.courier} ${order.service}` },
            ...(order.trackingNumber ? [{ label: "Nomor resi", value: order.trackingNumber }] : []),
          ],
          ...(order.trackingUrl && { action: { label: "Lacak paket", url: order.trackingUrl } }),
        },
      };
    case "cancelled":
      if (source !== "system" || !order.paidAt) return null;
      return {
        subject: `Pesanan dibatalkan — ${order.number}`,
        content: {
          title: "Pesanan dibatalkan",
          intro: refundByShop
            ? "Toko tidak mengirim pesananmu tepat waktu, jadi pesanan ini dibatalkan. Toko akan mengembalikan dana kamu langsung. Kalau belum ada kabar, hubungi toko ya."
            : "Toko tidak mengirim pesananmu tepat waktu, jadi pesanan ini dibatalkan. Dana kamu sedang dikembalikan.",
          rows: [number, total],
        },
      };
    case "expired":
      return {
        subject: `Pesanan kedaluwarsa — ${order.number}`,
        content: {
          title: "Pesanan kedaluwarsa",
          intro: "Batas waktu pembayarannya sudah lewat, jadi pesanan ini dibatalkan.",
          rows: [number, total],
        },
      };
    default:
      return null;
  }
}

/**
 * The only way an order's status changes: checks the transition table for the order's
 * channel kind, writes history, and enqueues `order.status_changed` (plus a buyer mail).
 * Stock and ledger effects belong to the caller (payment, cancel, sweep).
 */
export async function transitionOrder(
  tx: Db,
  p: {
    order: OrderRow;
    to: OrderStatus;
    source: StatusSource;
    actor: string;
    note?: string;
    patch?: Partial<OrderRow>;
  }
): Promise<OrderRow> {
  const channel = await repo.channel(tx, p.order.channelId);
  const kind = channelKind(channel?.type ?? "own_store");
  if (!canTransition(kind, p.order.status, p.to, p.source)) {
    throw new AppError(422, MESSAGES_ORDERS.badTransition);
  }
  const row = await repo.setStatus(tx, p.order, {
    ...p.patch,
    status: p.to,
    ...(p.to === "paid" ? { paidAt: p.patch?.paidAt ?? new Date() } : {}),
  });
  if (!row) throw new AppError(422, MESSAGES_ORDERS.badTransition);
  await repo.insertHistory(tx, {
    shopId: row.shopId,
    orderId: row.id,
    fromStatus: p.order.status,
    toStatus: p.to,
    source: p.source,
    actor: p.actor,
    note: p.note ?? "",
  });
  await enqueue(tx, {
    shopId: row.shopId,
    topic: "order.status_changed",
    payload: { order_id: row.id, number: row.number, from: p.order.status, to: p.to },
  });
  // Inside this transaction, so the shipment that just became delivered is counted.
  if (p.to === "completed") await graduateIfEarned(tx, row.shopId, new Date());
  // A protected order is refunded by Omza when its gateway allows it, else by the shop.
  const refundByShop = p.to === "cancelled" && row.buyerProtected && !(await refundViaApi(tx, row));
  const mail = buyerMail(row, p.source, refundByShop);
  if (mail && row.buyerSnapshot.email) {
    await enqueue(tx, {
      shopId: row.shopId,
      topic: "notification.send",
      payload: mailPayload(row.buyerSnapshot.email, mail.subject, mail.content),
    });
  }
  return row;
}

/**
 * An order from an external channel (OMS, project 5). Idempotent on the channel's order id.
 * Marketplace buyers are not the shop's customers (`buyer_id` null). A sold order takes
 * stock straight away (no reservation) and posts `sale` and `marketplace_fee`.
 */
export async function createOrderFromChannel(
  tx: Db,
  p: {
    shopId: string;
    channelId: string;
    externalOrderId: string;
    buyerSnapshot: BuyerSnapshot;
    lines: { variantId: string; qty: number; unitPrice: number }[];
    status: OrderStatus;
    marketplaceFee?: number;
    occurredAt: Date;
  }
): Promise<OrderRow> {
  const existing = await repo.byExternal(tx, p.channelId, p.externalOrderId);
  if (existing) return existing;
  const found = new Map(
    (
      await repo.shopVariants(
        tx,
        p.shopId,
        p.lines.map((l) => l.variantId)
      )
    ).map((v) => [v.id, v])
  );
  if (p.lines.some((l) => !found.has(l.variantId)))
    throw new AppError(404, MESSAGES_STOCK.notFound);
  const subtotal = p.lines.reduce((s, l) => s + l.unitPrice * l.qty, 0);
  const sold = stockHasLeft(p.status);
  const order = await repo.insertOrder(tx, {
    shopId: p.shopId,
    channelId: p.channelId,
    externalOrderId: p.externalOrderId,
    buyerId: null,
    buyerSnapshot: p.buyerSnapshot,
    number: await nextOrderNumber(tx, p.shopId, p.occurredAt),
    status: p.status,
    statusTokenHash: newToken().hash,
    subtotal,
    total: subtotal,
    paymentMethod: "marketplace",
    paidAt: sold ? p.occurredAt : null,
    address: {},
    courier: "",
    service: "",
  });
  await repo.insertLines(
    tx,
    p.lines.map((l) => {
      const v = found.get(l.variantId) as VariantWithName;
      return {
        orderId: order.id,
        shopId: p.shopId,
        variantId: v.id,
        productName: v.productName,
        variantLabel: variantLabel(v),
        sku: v.sku,
        unitPrice: l.unitPrice,
        qty: l.qty,
        weightGrams: v.weightGrams,
        lineTotal: l.unitPrice * l.qty,
      };
    })
  );
  await repo.insertHistory(tx, {
    shopId: p.shopId,
    orderId: order.id,
    fromStatus: null,
    toStatus: p.status,
    source: "channel",
    actor: "channel",
  });
  if (sold) {
    for (const l of p.lines) {
      if (!(found.get(l.variantId) as VariantWithName).trackStock) continue;
      await recordMovement(tx, {
        shopId: p.shopId,
        variantId: l.variantId,
        type: "sale",
        qty: l.qty,
        channelId: p.channelId,
        refType: "order",
        refId: order.id,
        actor: "channel",
        fromReservation: false,
      });
    }
    const base = {
      shopId: p.shopId,
      orderId: order.id,
      channelId: p.channelId,
      externalRef: p.externalOrderId,
      occurredAt: p.occurredAt,
    };
    await postLedger(tx, [
      { ...base, type: "sale", amount: subtotal },
      ...(p.marketplaceFee
        ? [{ ...base, type: "marketplace_fee" as const, amount: -p.marketplaceFee }]
        : []),
    ]);
  }
  await enqueue(tx, {
    shopId: p.shopId,
    topic: "order.status_changed",
    payload: { order_id: order.id, number: order.number, from: null, to: p.status },
  });
  return order;
}

type VariantWithName = Awaited<ReturnType<typeof repo.shopVariants>>[number];

/** `Budi, Jakarta Selatan, 08*******890`: enough to recognise, not to find. */
export function maskAddress(address: Record<string, string>): string {
  const first = (address.recipient ?? "").trim().split(/\s+/)[0] ?? "";
  const phone = address.phone ?? "";
  const masked =
    phone.length > 5 ? `${phone.slice(0, 2)}${"*".repeat(phone.length - 5)}${phone.slice(-3)}` : "";
  return [first, address.city, masked].filter(Boolean).join(", ");
}

/**
 * Midtrans Snap in a popup: the Snap token ends the hosted page's URL
 * (`…/snap/v4/redirection/<token>`), so the stored link is enough. Only for an open payment
 * of an account with a Client Key; anything else keeps the hosted page.
 */
export function snapPopup(
  order: OrderRow,
  clientKey: string | null
): StoreOrder["payment"]["popup"] {
  if (order.paymentMethod !== "midtrans" || order.status !== "pending_payment") return null;
  const token = order.paymentUrl?.match(/\/snap\/v\d+\/redirection\/([^/?#]+)/)?.[1];
  if (!token || !clientKey) return null;
  return {
    provider: "midtrans",
    token,
    client_key: clientKey,
    sandbox: clientKeyMode(clientKey) === "sandbox",
  };
}

/**
 * The Store API view of an order. `statusToken` only in the checkout result; `clientKey` (the
 * order's gateway account's) only where the buyer pays.
 */
export type OrderTracking = {
  timeline: StoreOrder["timeline"];
  shipment: { status: ShipmentRow["status"]; updated_at: string } | null;
};

/** Status history, oldest first, one entry per status (the first time it was reached). */
export function buildTimeline(
  order: Pick<OrderRow, "status" | "createdAt">,
  history: { toStatus: OrderStatus; createdAt: Date }[]
): StoreOrder["timeline"] {
  if (history.length === 0) return [{ status: order.status, at: order.createdAt.toISOString() }];
  const seen = new Set<OrderStatus>();
  const out: StoreOrder["timeline"] = [];
  for (const h of history) {
    if (seen.has(h.toStatus)) continue;
    seen.add(h.toStatus);
    out.push({ status: h.toStatus, at: h.createdAt.toISOString() });
  }
  return out;
}

/** Timelines and latest shipments of `rows` in two queries, keyed by order id. */
export async function trackingOf(tx: Db, rows: OrderRow[]): Promise<Map<string, OrderTracking>> {
  const ids = rows.map((o) => o.id);
  const [history, shipments] = await Promise.all([
    repo.historyOf(tx, ids),
    repo.latestShipments(tx, ids),
  ]);
  const byOrder = new Map<string, typeof history>();
  for (const h of history) byOrder.set(h.orderId, [...(byOrder.get(h.orderId) ?? []), h]);
  return new Map(
    rows.map((o) => {
      const sh = shipments.get(o.id);
      return [
        o.id,
        {
          timeline: buildTimeline(o, byOrder.get(o.id) ?? []),
          shipment: sh ? { status: sh.status, updated_at: sh.updatedAt.toISOString() } : null,
        },
      ];
    })
  );
}

export function toStoreOrder(
  order: OrderRow,
  lines: OrderLineRow[],
  shop: Pick<ShopRow, "name" | "bankTransfer" | "timezone">,
  statusToken: string | null = null,
  clientKey: string | null = null,
  tracking?: OrderTracking,
  refund: Pick<OrderRefundRow, "status" | "amount" | "updatedAt"> | null = null
): StoreOrder {
  const awaiting = order.status === "pending_payment" && order.paymentMethod === "manual_transfer";
  return {
    id: order.id,
    number: order.number,
    status_token: statusToken,
    shop_id: order.shopId,
    shop_name: shop.name,
    shop_timezone: shop.timezone,
    status: order.status,
    lines: lines
      .filter((l) => l.orderId === order.id)
      .map((l) => ({
        variant_id: l.variantId,
        product_name: l.productName,
        variant_label: l.variantLabel,
        sku: l.sku,
        unit_price: l.unitPrice,
        qty: l.qty,
        line_total: l.lineTotal,
      })),
    subtotal: order.subtotal,
    discount_amount: order.discountAmount,
    shipping_cost: order.shippingCost,
    tax_amount: order.taxAmount,
    total: order.total,
    payment: {
      method: order.paymentMethod,
      instructions: awaiting ? transferInstructions(shop.bankTransfer, order.total) : null,
      expires_at: order.paymentExpiresAt?.toISOString() ?? null,
      url: order.paymentUrl ?? null,
      popup: snapPopup(order, clientKey),
    },
    shipment: {
      courier: order.courier,
      service: order.service,
      tracking_number: order.trackingNumber,
      tracking_url: order.trackingUrl,
      status: tracking?.shipment?.status ?? null,
      updated_at: tracking?.shipment?.updated_at ?? null,
    },
    timeline: tracking?.timeline ?? buildTimeline(order, []),
    address_masked: maskAddress(order.address),
    refund: refund
      ? { status: refund.status, amount: refund.amount, updated_at: refund.updatedAt.toISOString() }
      : null,
    created_at: order.createdAt.toISOString(),
  };
}
