import type { Db } from "../../db/client.js";
import { withSystem } from "../../db/with-shop.js";
import { enqueue } from "../../jobs/outbox.js";
import { PAST_DUE_DAYS } from "./paid.js";
import { billingRepository as repo } from "./repository.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Days past due before an active shop is suspended (an operator lifts it). */
export const SUSPEND_DAYS = 30;

const before = (now: Date, days: number) => new Date(now.getTime() - days * DAY_MS);

/**
 * The daily overdue rules, idempotent, for monthly invoices only: an issued one more than 7 days
 * past due makes the shop's trial/active subscription past_due (off the mall); more than 30 days
 * suspends an active shop, unless it is in setup. Each rule acts once per invoice, so an
 * operator's lift is not undone.
 */
export async function applyOverdue(
  db: Db,
  now: Date,
  /** When a suspension happens: later than `now`, which the job read before its other work. */
  clock: () => Date = () => new Date()
): Promise<{ pastDue: number; suspended: number }> {
  // system: a cross-shop job; each update names the shops it found.
  return withSystem(db, async (tx) => {
    const pastDue = await repo.markPastDue(
      tx,
      await repo.claimOverdue(tx, before(now, PAST_DUE_DAYS), "pastDue", now)
    );
    const suspended = await repo.suspendShops(
      tx,
      await repo.claimOverdue(tx, before(now, SUSPEND_DAYS), "suspend", now),
      clock
    );
    // The storefront caches the shop view; without this a closed store stays open for a while.
    for (const shopId of suspended) {
      await enqueue(tx, { shopId, topic: "storefront.changed", payload: { tags: ["config"] } });
    }
    return { pastDue, suspended: suspended.length };
  });
}

/** What operators should look at, computed on read: ended trials and overdue invoices. */
export async function attentionOf(db: Db, now: Date) {
  // system: operators see every shop.
  return withSystem(db, async (tx) => {
    const trials = await repo.trialsEnded(tx, now);
    const overdue = await repo.overdueInvoices(tx, now);
    return {
      trials_ended: trials.map((t) => ({
        shop_id: t.shopId,
        shop_name: t.shopName,
        plan_code: t.planCode,
        trial_ended_at: t.trialEndedAt.toISOString(),
      })),
      overdue: overdue.map((o) => {
        const dueAt = o.dueAt as Date;
        return {
          invoice_id: o.invoiceId,
          kind: o.kind,
          number: o.number,
          shop_id: o.shopId,
          shop_name: o.shopName,
          total: o.total,
          due_at: dueAt.toISOString(),
          days_overdue: Math.floor((now.getTime() - dueAt.getTime()) / DAY_MS),
        };
      }),
    };
  });
}
