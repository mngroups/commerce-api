import { createHash } from "node:crypto";
import type { Address, ShippingQuote } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import { and, asc, eq, gt, lte, ne } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  type ShippingQuoteRow,
  type ShopRow,
  type ShopShippingAccountRow,
  shippingQuotes as t,
} from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { normalizePhone } from "../../lib/phone.js";
import type { SecretBox } from "../../lib/secret-box.js";
import { type CourierAggregator, type CourierRate, RatesRefused } from "../../ports/courier.js";
import type { ShippingProvider } from "../../ports/shipping.js";
import { MESSAGES_PROTECTION } from "../protection/rules.js";
import { inTrial } from "../protection/trial.js";
import { keyOf, noteRatesProblem, servingAccount } from "./accounts.js";
import { codHistory, codOffer } from "./cod.js";
import { MESSAGES_SHIPPING } from "./messages.js";

const QUOTE_MS = 60 * 60 * 1000;
const FLAT = "flat";

export type QuoteItem = {
  variantId: string;
  name: string;
  price: number;
  qty: number;
  weightGrams: number;
};
type QuoteFor = { shop: ShopRow; cartId: string; destination: Address; items: QuoteItem[] };

/** What the order stores. The codes are null for the flat rate: no courier was chosen. */
export type ChosenQuote = {
  courier: string;
  service: string;
  cost: number;
  courierCode: string | null;
  serviceCode: string | null;
  cod: boolean;
  /** The courier account that priced it; null for the shop's flat rate. COD checks its rules. */
  account: ShopShippingAccountRow | null;
};

/** Everything a price depends on. Names and street are left out: they do not change it. */
function fingerprint(account: ShopShippingAccountRow, p: QuoteFor): string {
  const parts = [
    account.id,
    account.pickup.postal_code,
    p.destination.postal_code,
    [...account.couriers].sort(),
    // Asking with a COD amount can change which services answer.
    account.codEnabled,
    p.items
      .map((i) => [i.variantId, i.qty, i.weightGrams, i.price])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  ];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

const itemsTotal = (items: QuoteItem[]) => items.reduce((s, i) => s + i.price * i.qty, 0);

/** `cod` follows the shop's rules for this buyer; `cod_available` only says the courier could. */
const toQuote =
  (offer: (row: ShippingQuoteRow) => boolean) =>
  (row: ShippingQuoteRow): ShippingQuote => ({
    option_id: row.id,
    courier: row.courierName,
    service: row.serviceName,
    cost: row.cost,
    etd_days: row.etdDays,
    cod: offer(row),
  });

/** Two requests at once save every service twice; both stay valid, one is shown. */
const oncePerService = (rows: ShippingQuoteRow[]) => [
  ...new Map(rows.map((r) => [`${r.courierCode}/${r.serviceCode}`, r])).values(),
];

/**
 * Prices shown at checkout. A courier price is saved for an hour and the order is placed
 * against the saved row, so the buyer pays what they saw and Biteship is never called inside
 * the checkout transaction.
 */
export function createShippingQuotes(
  db: Db,
  deps: {
    aggregator: CourierAggregator;
    flat: ShippingProvider;
    box: SecretBox | null;
    sandboxCheckout: boolean;
    log?: { warn(obj: object, msg: string): void };
  }
) {
  const serving = async (tx: Db, shop: ShopRow) =>
    deps.box && !shop.isDemo ? servingAccount(tx, shop.id, deps.sandboxCheckout) : null;

  /** Empty when Biteship cannot answer or no courier serves the route. */
  async function askCouriers(account: ShopShippingAccountRow, p: QuoteFor): Promise<CourierRate[]> {
    const note = (refused: RatesRefused | null) =>
      // system: the account names its shop, and only its own row is touched.
      withSystem(db, (tx) => noteRatesProblem(tx, account, refused));
    try {
      const rates = await deps.aggregator.rates(keyOf(deps.box as SecretBox, account), {
        origin: account.pickup.postal_code,
        destination: p.destination.postal_code,
        couriers: account.couriers,
        items: p.items.map((i) => ({
          name: i.name,
          value: i.price,
          qty: i.qty,
          weightGrams: i.weightGrams,
        })),
        ...(account.codEnabled ? { codAmount: itemsTotal(p.items) } : {}),
      });
      await note(null);
      return rates;
    } catch (err) {
      // The seller sees it on the Pengiriman card; a silent Biteship is not their problem.
      if (err instanceof RatesRefused) await note(err);
      deps.log?.warn({ err, shopId: p.shop.id }, "courier prices not available");
      return [];
    }
  }

  return {
    async quote(p: QuoteFor & { now: Date }): Promise<ShippingQuote[]> {
      const { shop, cartId, now } = p;
      const phone = normalizePhone(p.destination.phone);
      // system: a checkout is not yet any shop's; the query names the shop.
      const { account, saved, refused } = await withSystem(db, async (tx) => {
        const found = p.items.length > 0 ? await serving(tx, shop) : null;
        const history =
          found?.codEnabled && phone ? await codHistory(tx, shop.id, phone) : { refused: 0 };
        const rows = found
          ? await tx
              .select()
              .from(t)
              .where(
                and(
                  eq(t.shopId, shop.id),
                  eq(t.cartId, cartId),
                  eq(t.fingerprint, fingerprint(found, p)),
                  gt(t.expiresAt, now),
                  ne(t.courierCode, FLAT)
                )
              )
              .orderBy(asc(t.cost), asc(t.courierCode), asc(t.serviceCode))
          : [];
        return { account: found, saved: rows, refused: history.refused };
      });
      // A trial shop sells through Biteship only: no flat rate, even without an account.
      if (!account && inTrial(shop) && !shop.isDemo)
        throw new AppError(409, MESSAGES_PROTECTION.needsBiteship);
      if (!account) return deps.flat.quote({ shop, destination: p.destination, items: p.items });
      // Before any voucher: a voucher only lowers the total, so checkout never allows less.
      // A sandbox shop (mode uji) never offers COD: no courier would really collect the cash.
      const offer = (row: ShippingQuoteRow) =>
        !shop.isSandbox &&
        codOffer({
          account,
          serviceCod: row.codAvailable,
          total: itemsTotal(p.items) + row.cost,
          phoneE164: phone,
          refused,
        });
      if (saved.length > 0) return oncePerService(saved).map(toQuote(offer));

      const rates = await askCouriers(account, p);
      // Zero means "free" only for a shop that chose it, never because Biteship was down.
      // A trial shop never falls back to its flat rate.
      if (rates.length === 0 && (inTrial(shop) || shop.flatShippingCost <= 0))
        throw new AppError(503, MESSAGES_SHIPPING.cannotQuote);
      const base = {
        shopId: shop.id,
        cartId,
        fingerprint: fingerprint(account, p),
        expiresAt: new Date(now.getTime() + QUOTE_MS),
      };
      const values =
        rates.length > 0
          ? rates.map((r) => ({
              ...base,
              courierCode: r.courierCode,
              courierName: r.courierName.slice(0, 60),
              serviceCode: r.serviceCode,
              serviceName: r.serviceName.slice(0, 60),
              cost: r.cost,
              etdDays: r.etdDays.slice(0, 20),
              codAvailable: r.cod,
              codFee: r.codFee,
            }))
          : [
              {
                ...base,
                courierCode: FLAT,
                courierName: "Kurir pilihan toko",
                serviceCode: FLAT,
                serviceName: "Reguler",
                cost: shop.flatShippingCost,
                etdDays: "2-4",
              },
            ];
      // system: as above.
      const rows = await withSystem(db, (tx) => tx.insert(t).values(values).returning());
      return rows.sort((a, b) => a.cost - b.cost).map(toQuote(offer));
    },

    /**
     * The option the buyer picked, inside the checkout transaction; never calls out. Null when
     * it no longer fits this cart, address or shop: the buyer must see the new prices.
     */
    async chosen(
      tx: Db,
      p: QuoteFor & { optionId: string; now: Date }
    ): Promise<ChosenQuote | null> {
      const account = await serving(tx, p.shop);
      if (!account && inTrial(p.shop) && !p.shop.isDemo) return null;
      if (!account) {
        const options = await deps.flat.quote({
          shop: p.shop,
          destination: p.destination,
          items: p.items,
        });
        const option = options.find((q) => q.option_id === p.optionId);
        return option ? { ...option, courierCode: null, serviceCode: null, account: null } : null;
      }
      // Ids are compared in code: a stray `flat` is no uuid and would fail the query.
      const rows = await tx
        .select()
        .from(t)
        .where(
          and(
            eq(t.shopId, p.shop.id),
            eq(t.cartId, p.cartId),
            eq(t.fingerprint, fingerprint(account, p)),
            gt(t.expiresAt, p.now)
          )
        );
      const row = rows.find((r) => r.id === p.optionId);
      if (!row) return null;
      const flat = row.courierCode === FLAT;
      return {
        courier: row.courierName,
        service: row.serviceName,
        cost: row.cost,
        courierCode: flat ? null : row.courierCode,
        serviceCode: flat ? null : row.serviceCode,
        cod: row.codAvailable,
        account,
      };
    },
  };
}

export type ShippingQuotes = ReturnType<typeof createShippingQuotes>;

export async function deleteExpiredQuotes(db: Db, now: Date): Promise<number> {
  // system: platform-wide housekeeping across shops; it returns no shop data.
  return withSystem(db, async (tx) => {
    const gone = await tx.delete(t).where(lte(t.expiresAt, now)).returning({ id: t.id });
    return gone.length;
  });
}
