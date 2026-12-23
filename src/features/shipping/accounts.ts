import { and, eq, inArray, isNotNull, isNull, ne, notExists, sql } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import {
  type BiteshipPlan,
  type Pickup,
  type QuotaProblem,
  type RatesProblem,
  type ShipmentStatus,
  type ShopShippingAccountRow,
  shipments,
  shops,
  shopShippingAccounts as t,
} from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import type { SecretBox } from "../../lib/secret-box.js";
import type { RatesRefused } from "../../ports/courier.js";

/** Couriers that collect from the shop, in Biteship's codes. Instant ones come later. */
export const COURIERS = [
  { code: "jne", name: "JNE" },
  { code: "jnt", name: "J&T Express" },
  { code: "sicepat", name: "SiCepat" },
  { code: "anteraja", name: "AnterAja" },
  { code: "idexpress", name: "ID Express" },
  { code: "ninja", name: "Ninja Xpress" },
  { code: "tiki", name: "TIKI" },
  { code: "lion", name: "Lion Parcel" },
  { code: "pos", name: "Pos Indonesia" },
  { code: "sap", name: "SAP Express" },
] as const;

/** A parcel in one of these still needs its account's key. */
export const UNFINISHED_SHIPMENTS: ShipmentStatus[] = [
  "booking",
  "pending",
  "picked_up",
  "in_transit",
  "returning",
];

/** Anything but a known live key is a test key: the mistake that promises no courier. */
export const modeOf = (apiKey: string): ShopShippingAccountRow["mode"] =>
  apiKey.startsWith("biteship_live.") ? "live" : "sandbox";

export async function activeShippingAccount(
  tx: Db,
  shopId: string
): Promise<ShopShippingAccountRow | null> {
  const [row] = await tx
    .select()
    .from(t)
    .where(and(eq(t.shopId, shopId), eq(t.status, "active")));
  return row ?? null;
}

export async function shippingAccountById(
  tx: Db,
  id: string
): Promise<ShopShippingAccountRow | null> {
  const [row] = await tx.select().from(t).where(eq(t.id, id));
  return row ?? null;
}

/**
 * The account that may serve this shop's orders: a live one in a normal shop, a test one in a
 * sandbox shop (mode uji), whose orders are simulated too. `sandboxCheckout` (never in
 * production) lets a test account serve a normal shop as well, for local e2e.
 */
export async function servingAccount(
  tx: Db,
  shopId: string,
  sandboxCheckout: boolean
): Promise<ShopShippingAccountRow | null> {
  const account = await activeShippingAccount(tx, shopId);
  if (!account) return null;
  const [shop] = await tx
    .select({ isSandbox: shops.isSandbox })
    .from(shops)
    .where(eq(shops.id, shopId));
  const sandboxShop = Boolean(shop?.isSandbox);
  if (account.mode === "live") return sandboxShop ? null : account;
  return sandboxShop || sandboxCheckout ? account : null;
}

export async function insertShippingAccount(
  tx: Db,
  values: Pick<
    ShopShippingAccountRow,
    "shopId" | "credentialsEnc" | "webhookSecretEnc" | "mode" | "couriers" | "pickup"
  > &
    Partial<Pick<ShopShippingAccountRow, "codEnabled" | "codLimit">>
): Promise<ShopShippingAccountRow> {
  const [row] = await tx.insert(t).values(values).returning();
  return row as ShopShippingAccountRow;
}

export async function updateShippingAccount(
  tx: Db,
  id: string,
  patch: {
    couriers?: string[];
    pickup?: Pickup;
    lastWebhookAt?: Date;
    ratesProblem?: RatesProblem | null;
    quotaProblem?: QuotaProblem | null;
    biteshipPlan?: BiteshipPlan;
    codEnabled?: boolean;
    codLimit?: number;
  }
): Promise<ShopShippingAccountRow> {
  const [row] = await tx.update(t).set(patch).where(eq(t.id, id)).returning();
  return row as ShopShippingAccountRow;
}

/** Keeps or clears why prices are refused. Writes only when that changed. */
export async function noteRatesProblem(
  tx: Db,
  account: ShopShippingAccountRow,
  refused: RatesRefused | null
): Promise<void> {
  const before = account.ratesProblem;
  if (before?.reason === refused?.reason && before?.code === refused?.providerCode) return;
  await updateShippingAccount(tx, account.id, {
    ratesProblem: refused && {
      reason: refused.reason,
      code: refused.providerCode,
      since: new Date().toISOString(),
    },
  });
}

/** Clears the order-quota mark. Writes (and locks) only when one is set. */
export async function clearQuotaProblem(tx: Db, accountId: string): Promise<void> {
  await tx
    .update(t)
    .set({ quotaProblem: null })
    .where(and(eq(t.id, accountId), isNotNull(t.quotaProblem)));
}

/**
 * Marks the order-quota refusal, or clears it (`code` null). True only when a mark was newly
 * set, so the seller is mailed once per problem; a second refusal changes nothing.
 */
export async function noteQuotaProblem(
  tx: Db,
  account: ShopShippingAccountRow,
  code: number | null
): Promise<boolean> {
  if (code === null) {
    await clearQuotaProblem(tx, account.id);
    return false;
  }
  // Set only where none is: two refusals at once cannot both count as the first.
  const marked = await tx
    .update(t)
    .set({ quotaProblem: { code, since: new Date().toISOString() } })
    .where(and(eq(t.id, account.id), isNull(t.quotaProblem)))
    .returning({ id: t.id });
  return marked.length > 0;
}

export async function disconnectActiveShipping(tx: Db, shopId: string): Promise<void> {
  await tx
    .update(t)
    .set({ status: "disconnected" })
    .where(and(eq(t.shopId, shopId), eq(t.status, "active")));
}

/** Throws when the key was purged (`""`) or cannot be opened. */
export const keyOf = (box: SecretBox, account: ShopShippingAccountRow): string =>
  box.open(account.credentialsEnc);

/** Wipes the keys of disconnected accounts with no parcel on the way. */
export async function purgeDisconnectedShippingKeys(db: Db): Promise<number> {
  // system: platform-wide housekeeping across shops; it returns no shop data.
  return withSystem(db, async (tx) => {
    const moving = tx
      .select({ one: sql`1` })
      .from(shipments)
      .where(
        and(eq(shipments.shippingAccountId, t.id), inArray(shipments.status, UNFINISHED_SHIPMENTS))
      );
    const purged = await tx
      .update(t)
      .set({ credentialsEnc: "" })
      .where(and(eq(t.status, "disconnected"), ne(t.credentialsEnc, ""), notExists(moving)))
      .returning({ id: t.id });
    return purged.length;
  });
}
