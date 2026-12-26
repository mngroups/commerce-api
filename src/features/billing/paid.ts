import { z } from "zod";
import type { Db } from "../../db/client.js";
import { paymentEvents } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { isUniqueViolation } from "../../lib/db-errors.js";
import type { WebhookEvent } from "../../ports/payment.js";
import { onAddonInvoicePaid, onLatePayment } from "../addons/paid.js";
import { billingRepository as repo } from "./repository.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Days past due before a shop is past_due (hidden from the mall). */
export const PAST_DUE_DAYS = 7;

export type PaidOutcome = { duplicate: boolean; ignored: boolean };
const IGNORED: PaidOutcome = { duplicate: false, ignored: true };

/**
 * One verified gateway event for MN's invoices, first-write-wins on
 * `(provider, external_ref, event)`; an event on a void invoice is kept on record (and a
 * payment logged for a refund, with a mail to the team for an add-on or setup). A paid event for
 * the full total marks the invoice paid and lifts `past_due` when no other invoice of the shop
 * is overdue (a suspension on the shop stays until an operator lifts it).
 */
export async function applyBillingEvent(
  db: Db,
  event: WebhookEvent | null,
  payload: unknown,
  now: Date,
  opts: {
    provider: string;
    log?: { warn(obj: object, msg: string): void };
    /** Who hears about paid add-ons and refunds owed (`ADDONS_NOTIFY_EMAIL`). */
    notify?: readonly string[];
  }
): Promise<PaidOutcome> {
  const { provider, log, notify = [] } = opts;
  // system: a webhook names no shop; the invoice it names carries its shop.
  return withSystem(db, async (tx) => {
    if (!event || !z.uuid().safeParse(event.payableId).success) return IGNORED;
    const inv = await repo.byId(tx, event.payableId, { lock: true });
    if (!inv || inv.status === "draft") return IGNORED;
    try {
      await tx.transaction(async (sp) => {
        await sp.insert(paymentEvents).values({
          provider,
          externalRef: event.externalRef,
          event: event.status,
          payload: payload ?? {},
        });
      });
    } catch (err) {
      if (isUniqueViolation(err)) return { duplicate: true, ignored: false };
      throw err;
    }
    if (inv.status === "void") {
      if (event.status === "paid") {
        log?.warn(
          { invoiceId: inv.id, externalRef: event.externalRef, amount: event.amount },
          "billing payment on a void invoice; refund needed"
        );
        if (inv.kind === "addon" || inv.kind === "upfront") {
          await onLatePayment(tx, inv, event.amount, notify);
        }
      }
      return IGNORED;
    }
    if (event.status !== "paid" || inv.status !== "issued") {
      return { duplicate: false, ignored: false };
    }
    if (event.amount !== inv.total) {
      log?.warn(
        { invoiceId: inv.id, expected: inv.total, got: event.amount },
        "billing payment amount mismatch; kept for review"
      );
      return IGNORED;
    }
    await repo.updateInvoice(tx, inv.id, { status: "paid", paidAt: now });
    if (inv.kind === "addon") await onAddonInvoicePaid(tx, inv, now, notify);
    if (
      !(await repo.hasOverdue(tx, inv.shopId, new Date(now.getTime() - PAST_DUE_DAYS * DAY_MS)))
    ) {
      await repo.liftPastDue(tx, inv.shopId);
    }
    return { duplicate: false, ignored: false };
  });
}
