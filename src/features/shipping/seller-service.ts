import { randomUUID } from "node:crypto";
import { AppError } from "@mono/server-kit";
import { eq } from "drizzle-orm";
import { MESSAGES_BITESHIP, ratesMessage } from "../../adapters/shipping/biteship.js";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import { type Pickup, type ShopShippingAccountRow, shops } from "../../db/schema/index.js";
import { withShop } from "../../db/with-shop.js";
import type { SecretBox } from "../../lib/secret-box.js";
import { newToken } from "../../lib/tokens.js";
import {
  type CourierAggregator,
  type CourierContact,
  type CourierRate,
  type RatesFailure,
  RatesRefused,
} from "../../ports/courier.js";
import { assertKeyFitsShop } from "../payments/key-mode.js";
import { shopTimezone } from "../shops/timezone.js";
import {
  activeShippingAccount,
  COURIERS,
  disconnectActiveShipping,
  insertShippingAccount,
  keyOf,
  modeOf,
  noteQuotaProblem,
  noteRatesProblem,
  updateShippingAccount,
} from "./accounts.js";
import { BOOK_MESSAGES, MESSAGES_SHIPPING } from "./messages.js";
import { BITESHIP_PLAN_LIMITS, bookingsThisMonth, quotaWarns } from "./quota.js";
import type {
  ConnectShippingBody,
  ShippingSettings,
  TryCourierBody,
  TryCourierResult,
  UpdateShippingBody,
} from "./schema.js";

type Quota = NonNullable<ShippingSettings["account"]>["quota"] & object;

export const WEBHOOK_HEADER = "x-omza-webhook-secret";

/** What the trial sends: enough for a price, obviously not a real order. */
const TRIAL_ITEMS = [{ name: "Uji coba", value: 50_000, qty: 1, weightGrams: 1000 }];

/** Central Jakarta, where every courier delivers: a price check that says whether the account works. */
const CHECK_POSTAL_CODE = "10110";

export const toRateView = (r: CourierRate) => ({
  courier_code: r.courierCode,
  courier: r.courierName,
  service_code: r.serviceCode,
  service: r.serviceName,
  cost: r.cost,
  etd_days: r.etdDays,
  cod: r.cod,
});

export const pickupContact = (p: Pickup): CourierContact => ({
  name: p.name,
  phone: p.phone,
  address: p.address,
  postalCode: p.postal_code,
});

/** A seller connects, edits, tries and disconnects the shop's own Biteship account. */
export function createShippingAccountService(
  db: Db,
  deps: {
    aggregator: CourierAggregator;
    box: SecretBox | null;
    /** Never in production: lets a test account serve real orders, and so take COD. */
    sandboxCheckout: boolean;
  }
) {
  /** COD needs an account whose couriers really come. */
  const mayTakeCod = (mode: ShopShippingAccountRow["mode"]) =>
    mode === "live" || deps.sandboxCheckout;

  function boxOrFail(): SecretBox {
    if (!deps.box) throw new AppError(503, MESSAGES_SHIPPING.unavailable);
    return deps.box;
  }

  async function settings(tx: Db, shopId: string, base: string): Promise<ShippingSettings> {
    const account = await activeShippingAccount(tx, shopId);
    const [shop] = await tx
      .select({ name: shops.name, address: shops.address })
      .from(shops)
      .where(eq(shops.id, shopId));
    const a = shop?.address;
    return {
      account: account ? view(account, base, await quotaOf(tx, account)) : null,
      suggested_pickup: a
        ? {
            name: shop.name,
            phone: "",
            address: [a.line1, a.district, a.city, a.province].filter(Boolean).join(", "),
            postal_code: a.postal_code,
          }
        : null,
      available_couriers: [...COURIERS],
    };
  }

  /** Only a Biteship account has an order quota. */
  async function quotaOf(tx: Db, row: ShopShippingAccountRow): Promise<Quota | null> {
    if (row.provider !== "biteship") return null;
    const used = await bookingsThisMonth(
      tx,
      row.shopId,
      await shopTimezone(tx, row.shopId),
      new Date()
    );
    return {
      plan: row.biteshipPlan,
      limit: BITESHIP_PLAN_LIMITS[row.biteshipPlan],
      used,
      warn: quotaWarns(row.biteshipPlan, used),
      problem: row.quotaProblem && {
        message: MESSAGES_BITESHIP.limit,
        since: row.quotaProblem.since,
      },
    };
  }

  const view = (row: ShopShippingAccountRow, base: string, quota: Quota | null) => ({
    mode: row.mode,
    couriers: row.couriers,
    pickup: row.pickup,
    connected_at: row.createdAt.toISOString(),
    last_webhook_at: row.lastWebhookAt?.toISOString() ?? null,
    cod: { enabled: row.codEnabled, limit: row.codLimit },
    problem: row.ratesProblem && {
      message: ratesMessage(row.ratesProblem.reason as RatesFailure, row.ratesProblem.code),
      since: row.ratesProblem.since,
    },
    quota,
    webhook: {
      url: `${base.replace(/\/+$/, "")}/store/v1/shipping/webhook/${row.provider}/${row.id}`,
      header: WEBHOOK_HEADER,
      // Not the API key: the seller has to paste this into Biteship.
      secret: boxOrFail().open(row.webhookSecretEnc),
    },
  });

  async function connected(tx: Db, shopId: string): Promise<ShopShippingAccountRow> {
    const account = await activeShippingAccount(tx, shopId);
    if (!account) throw new AppError(409, MESSAGES_SHIPPING.notConnected);
    return account;
  }

  /**
   * One real price check, as a checkout does it: a key can be valid while the balance is empty
   * or the couriers are off. Costs the shop about Rp 5 on a live key.
   */
  const checkRates = (key: string, p: { pickup: Pickup; couriers: string[] }) =>
    deps.aggregator.rates(key, {
      origin: p.pickup.postal_code,
      destination: CHECK_POSTAL_CODE,
      couriers: p.couriers,
      items: TRIAL_ITEMS,
    });

  /** Checks a live account and keeps the outcome for the card. Throws when Biteship is silent. */
  async function recheck(account: ShopShippingAccountRow): Promise<void> {
    if (account.mode !== "live") return;
    const refused = await checkRates(keyOf(boxOrFail(), account), account).then(
      () => null,
      (err: unknown) => {
        if (err instanceof RatesRefused) return err;
        throw err;
      }
    );
    await withShop(db, account.shopId, (tx) => noteRatesProblem(tx, account, refused));
  }

  return {
    async get(caller: ShopCaller, base: string): Promise<ShippingSettings> {
      boxOrFail();
      return withShop(db, caller.shopId, (tx) => settings(tx, caller.shopId, base));
    },

    /**
     * Tests the key with Biteship first; then the new account replaces the active one. A live
     * key must also get a price, or buyers would be the first to find out that it cannot.
     */
    async connect(
      caller: ShopCaller,
      body: ConnectShippingBody,
      base: string
    ): Promise<ShippingSettings> {
      const box = boxOrFail();
      const mode = modeOf(body.api_key);
      // A development server (`sandboxCheckout`) also lets a normal shop try a test key.
      if (!(deps.sandboxCheckout && mode === "sandbox")) {
        await withShop(db, caller.shopId, (tx) => assertKeyFitsShop(tx, caller.shopId, mode));
      }
      await deps.aggregator.testKey(body.api_key);
      if (mode === "live") await checkRates(body.api_key, body);
      return withShop(db, caller.shopId, async (tx) => {
        // A new key keeps the shop's COD choice, unless the new account cannot take COD.
        const before = await activeShippingAccount(tx, caller.shopId);
        await disconnectActiveShipping(tx, caller.shopId);
        await insertShippingAccount(tx, {
          ...(before && {
            codEnabled: before.codEnabled && mayTakeCod(mode),
            codLimit: before.codLimit,
          }),
          shopId: caller.shopId,
          credentialsEnc: box.seal(body.api_key),
          webhookSecretEnc: box.seal(newToken().token),
          mode,
          couriers: body.couriers,
          pickup: body.pickup,
        });
        return settings(tx, caller.shopId, base);
      });
    },

    async update(
      caller: ShopCaller,
      body: UpdateShippingBody,
      base: string
    ): Promise<ShippingSettings> {
      boxOrFail();
      const saved = await withShop(db, caller.shopId, async (tx) => {
        const account = await connected(tx, caller.shopId);
        const { cod, biteship_plan, ...rest } = body;
        if (cod?.enabled && !mayTakeCod(account.mode))
          throw new AppError(409, MESSAGES_SHIPPING.codLiveOnly);
        return updateShippingAccount(tx, account.id, {
          ...rest,
          ...(biteship_plan && { biteshipPlan: biteship_plan }),
          ...(cod && { codEnabled: cod.enabled, codLimit: cod.limit }),
        });
      });
      // Saved either way; a silent Biteship only leaves the last known state.
      await recheck(saved).catch(() => undefined);
      return withShop(db, caller.shopId, (tx) => settings(tx, caller.shopId, base));
    },

    /** "Periksa lagi", after the seller topped up or switched couriers on. */
    async check(caller: ShopCaller, base: string): Promise<ShippingSettings> {
      boxOrFail();
      await recheck(await withShop(db, caller.shopId, (tx) => connected(tx, caller.shopId)));
      return withShop(db, caller.shopId, (tx) => settings(tx, caller.shopId, base));
    },

    /**
     * "Periksa lagi" for the order quota. Omza cannot read the quota, so this only clears the
     * mark; the next refused booking sets it again.
     */
    async checkQuota(caller: ShopCaller, base: string): Promise<ShippingSettings> {
      boxOrFail();
      return withShop(db, caller.shopId, async (tx) => {
        await noteQuotaProblem(tx, await connected(tx, caller.shopId), null);
        return settings(tx, caller.shopId, base);
      });
    },

    /** New checkouts use the flat rate; parcels on their way keep their account. */
    async disconnect(caller: ShopCaller, base: string): Promise<ShippingSettings> {
      boxOrFail();
      return withShop(db, caller.shopId, async (tx) => {
        await disconnectActiveShipping(tx, caller.shopId);
        return settings(tx, caller.shopId, base);
      });
    },

    /** Sandbox only: prices, and optionally a booking, that touch no order. */
    async trial(caller: ShopCaller, body: TryCourierBody): Promise<TryCourierResult> {
      const box = boxOrFail();
      const account = await withShop(db, caller.shopId, (tx) => connected(tx, caller.shopId));
      if (account.mode !== "sandbox") throw new AppError(409, MESSAGES_SHIPPING.liveOnly);
      const key = keyOf(box, account);
      if (!body.book) {
        const rates = await deps.aggregator.rates(key, {
          origin: account.pickup.postal_code,
          destination: body.postal_code,
          couriers: account.couriers,
          items: TRIAL_ITEMS,
        });
        return { rates: rates.map(toRateView), booking: null };
      }
      const origin = pickupContact(account.pickup);
      const result = await deps.aggregator.book(key, {
        referenceId: randomUUID(),
        origin,
        destination: { ...origin, name: "Pembeli uji coba", postalCode: body.postal_code },
        courierCode: body.book.courier_code,
        serviceCode: body.book.service_code,
        items: TRIAL_ITEMS,
      });
      if (!result.ok) {
        if (result.reason === "unknown") throw new AppError(502, MESSAGES_BITESHIP.unreachable);
        throw new AppError(422, BOOK_MESSAGES[result.reason]);
      }
      return {
        rates: [],
        booking: { tracking_number: result.order.trackingNumber, status: result.order.status },
      };
    },
  };
}

export type ShippingAccountService = ReturnType<typeof createShippingAccountService>;
