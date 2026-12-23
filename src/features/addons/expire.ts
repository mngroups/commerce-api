import { and, eq, lt, ne } from "drizzle-orm";
import type { Db } from "../../db/client.js";
import { addonPurchases, platformInvoices } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { cancelAwaiting } from "./purchase.js";
import { CANCEL_REASONS } from "./schema.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Days a purchase may wait for payment before it is cancelled. */
export const ADDON_PAY_DAYS = 14;

/**
 * Daily: purchases still awaiting payment 14 days after they were made are cancelled and
 * their invoice voided (its link expired). An invoice paid meanwhile is left alone.
 * Returns how many were cancelled; one failing is logged and does not stop the rest.
 */
export async function expireAddonPurchases(
  db: Db,
  now: Date,
  log?: { error(obj: object, msg: string): void }
): Promise<number> {
  // system: a cross-shop job.
  const stale = await withSystem(db, (tx) =>
    tx
      .select({ id: addonPurchases.id, invoiceId: addonPurchases.invoiceId })
      .from(addonPurchases)
      .innerJoin(platformInvoices, eq(platformInvoices.id, addonPurchases.invoiceId))
      .where(
        and(
          eq(addonPurchases.status, "awaiting_payment"),
          lt(addonPurchases.createdAt, new Date(now.getTime() - ADDON_PAY_DAYS * DAY_MS)),
          ne(platformInvoices.status, "paid")
        )
      )
  );
  let cancelled = 0;
  for (const p of stale) {
    try {
      // No gateway here: the link lapsed already (7 days), so nothing to expire.
      await cancelAwaiting(db, p.id, p.invoiceId, CANCEL_REASONS.expired, now, {
        credentials: null,
      });
      cancelled += 1;
    } catch (err) {
      log?.error({ err, purchaseId: p.id }, "add-on purchase not expired");
    }
  }
  return cancelled;
}
