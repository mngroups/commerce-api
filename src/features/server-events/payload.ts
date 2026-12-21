import { createHash } from "node:crypto";
import type { OrderLineRow, OrderRow } from "../../db/schema/index.js";
import { normalizePhone } from "../../lib/phone.js";

export type ServerEventProvider = "meta" | "tiktok";

/** What both providers' Purchase events are built from. */
export type PurchaseFacts = {
  order: Pick<
    OrderRow,
    "id" | "buyerId" | "buyerSnapshot" | "buyerPhoneE164" | "total" | "paidAt" | "attribution"
  >;
  lines: Pick<OrderLineRow, "variantId" | "qty" | "unitPrice">[];
  /** The shop's storefront, `https://<host>/`; null when the shop has no public host. */
  url: string | null;
};

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** Drops null and undefined values, so providers never see an empty field. */
function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== null && v !== undefined)
  ) as Partial<T>;
}

function hashedEmail(facts: PurchaseFacts): string | null {
  const email = facts.order.buyerSnapshot.email?.trim().toLowerCase();
  return email ? sha256(email) : null;
}

/** `+62812…`, from the stored E.164 or the address phone; null when it is not a number. */
function e164(facts: PurchaseFacts): string | null {
  const raw = facts.order.buyerPhoneE164 ?? facts.order.buyerSnapshot.phone;
  return raw ? normalizePhone(raw) : null;
}

const eventTime = (facts: PurchaseFacts) =>
  Math.floor((facts.order.paidAt ?? new Date()).getTime() / 1000);

/** Meta Conversions API body, without the token (the client adds it). */
export function metaPurchase(
  facts: PurchaseFacts,
  opts: { testEventCode?: string | null } = {}
): Record<string, unknown> {
  const { order, lines } = facts;
  const a = order.attribution;
  const email = hashedEmail(facts);
  const phone = e164(facts);
  const user = compact({
    em: email ? [email] : null,
    // Meta wants digits only, with the country code: 62812….
    ph: phone ? [sha256(phone.replace(/\D/g, ""))] : null,
    external_id: order.buyerId ? [sha256(order.buyerId)] : null,
    fbp: a?.fbp ?? null,
    fbc: a?.fbc ?? null,
    client_user_agent: a?.user_agent ?? null,
  });
  const event = compact({
    event_name: "Purchase",
    event_time: eventTime(facts),
    event_id: order.id,
    action_source: "website",
    event_source_url: facts.url,
    user_data: user,
    custom_data: {
      currency: "IDR",
      value: order.total,
      content_type: "product",
      content_ids: [...new Set(lines.map((l) => l.variantId))],
      num_items: lines.reduce((n, l) => n + l.qty, 0),
    },
  });
  return compact({ data: [event], test_event_code: opts.testEventCode ?? null });
}

/** TikTok Events API body (`CompletePayment`, the same name the browser pixel sends). */
export function tiktokPurchase(facts: PurchaseFacts, pixelId: string): Record<string, unknown> {
  const { order, lines } = facts;
  const a = order.attribution;
  const email = hashedEmail(facts);
  const phone = e164(facts);
  const user = compact({
    email: email,
    phone: phone ? sha256(phone) : null,
    external_id: order.buyerId ? sha256(order.buyerId) : null,
    ttp: a?.ttp ?? null,
    ttclid: a?.ttclid ?? null,
    user_agent: a?.user_agent ?? null,
  });
  const event = compact({
    event: "CompletePayment",
    event_time: eventTime(facts),
    event_id: order.id,
    user,
    page: facts.url ? { url: facts.url } : null,
    properties: {
      currency: "IDR",
      value: order.total,
      content_type: "product",
      contents: lines.map((l) => ({
        content_id: l.variantId,
        quantity: l.qty,
        price: l.unitPrice,
      })),
    },
  });
  return { event_source: "web", event_source_id: pixelId, data: [event] };
}
