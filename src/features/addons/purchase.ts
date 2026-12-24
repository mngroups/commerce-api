import { AppError } from "@mono/server-kit";
import type { ShopCaller } from "../../auth-context.js";
import type { Db } from "../../db/client.js";
import type { ShopRow } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import { isUniqueViolation } from "../../lib/db-errors.js";
import { periodOf } from "../../lib/local-time.js";
import { MESSAGES_BILLING } from "../billing/build.js";
import { type IssueDeps, issueInvoice, voidInvoice } from "../billing/issue.js";
import { billingRepository as billing } from "../billing/repository.js";
import { addonsRepository as repo } from "./repository.js";
import {
  type AddonAnswers,
  addonAnswersSchema,
  CANCEL_REASONS,
  MESSAGES_ADDONS,
} from "./schema.js";

/** Why the shop cannot buy, or null when it can. Past-due and plan-less shops can. */
export function blockedReason(
  shop: Pick<ShopRow, "isSandbox" | "isDemo" | "status">
): string | null {
  if (shop.isSandbox || shop.isDemo) return MESSAGES_ADDONS.notBuyable;
  if (shop.status === "suspended") return MESSAGES_ADDONS.suspended;
  return null;
}

/** Validated answers; the first problem is the 422 message. */
export function parseAnswers(fields: readonly string[], raw: unknown): AddonAnswers {
  const parsed = addonAnswersSchema(fields).safeParse(raw);
  if (!parsed.success) {
    throw new AppError(422, parsed.error.issues[0]?.message ?? "Isian tidak valid");
  }
  return parsed.data as AddonAnswers;
}

/** Makes (or renews) the payment link; true when the invoice has a live one afterwards. */
async function linkReady(db: Db, invoiceId: string, now: Date, deps: IssueDeps) {
  await issueInvoice(db, invoiceId, now, deps);
  // system: the invoice was just issued for this caller's own purchase.
  const inv = await withSystem(db, (tx) => billing.byId(tx, invoiceId));
  return Boolean(inv?.paymentUrl);
}

/**
 * Buys an add-on: a purchase awaiting payment, its own `addon` invoice (one line, the
 * catalog price at this moment), issued at once on MN's gateway. A second call while one
 * awaits payment returns that one. Returns the purchase id.
 */
export async function buyAddon(
  db: Db,
  caller: ShopCaller,
  code: string,
  rawAnswers: unknown,
  now: Date,
  deps: IssueDeps
): Promise<string> {
  if (!deps.gateway || !deps.credentials) throw new AppError(503, MESSAGES_BILLING.noGateway);

  const create = () =>
    // system: invoice numbers count every shop's invoices of the period.
    withSystem(db, async (tx) => {
      const shop = await repo.shop(tx, caller.shopId);
      if (!shop) throw new AppError(404, MESSAGES_ADDONS.notFound);
      const blocked = blockedReason(shop);
      if (blocked) throw new AppError(403, blocked);
      const addon = await repo.byCode(tx, code);
      if (!addon?.active) throw new AppError(404, MESSAGES_ADDONS.notFound);
      const answers = parseAnswers(addon.formFields, rawAnswers);
      const ids = [...new Set(answers.product_ids ?? [])];
      if (ids.length && (await repo.ownProductCount(tx, shop.id, ids)) !== ids.length) {
        throw new AppError(422, MESSAGES_ADDONS.foreignProduct);
      }

      const open = await repo.openPurchase(tx, shop.id, addon.id);
      if (open) return { purchaseId: open.id, invoiceId: open.invoiceId, fresh: false };

      const period = periodOf(now, shop.timezone);
      const invoice = await billing.insertInvoice(tx, {
        shopId: shop.id,
        period,
        kind: "addon",
        number: await billing.nextNumber(tx, period),
        total: addon.price,
      });
      await billing.insertLine(tx, {
        invoiceId: invoice.id,
        shopId: shop.id,
        kind: "addon",
        description: addon.name,
        amount: addon.price,
        createdBy: "system",
      });
      const purchase = await repo.insertPurchase(tx, {
        shopId: shop.id,
        addonId: addon.id,
        addonName: addon.name,
        price: addon.price,
        invoiceId: invoice.id,
        answers,
        boughtBy: caller.userId,
      });
      return { purchaseId: purchase.id, invoiceId: invoice.id, fresh: true };
    });

  let made: Awaited<ReturnType<typeof create>>;
  try {
    made = await create();
  } catch (err) {
    // A concurrent click made the purchase first: the second run finds it.
    if (!isUniqueViolation(err)) throw err;
    made = await create();
  }

  if (await linkReady(db, made.invoiceId, now, deps)) return made.purchaseId;
  if (made.fresh) {
    await voidInvoice(db, made.invoiceId, now, deps);
    // system: the purchase this caller just made.
    await withSystem(db, (tx) =>
      repo.updatePurchase(tx, made.purchaseId, {
        status: "cancelled",
        cancelledAt: now,
        cancelReason: CANCEL_REASONS.linkFailed,
      })
    );
  }
  throw new AppError(502, MESSAGES_ADDONS.linkFailed);
}

async function ownAwaiting(db: Db, caller: ShopCaller, id: string, message: string) {
  // system: filtered to the caller's own shop.
  const row = await withSystem(db, (tx) => repo.purchase(tx, id, { shopId: caller.shopId }));
  if (!row) throw new AppError(404, MESSAGES_ADDONS.purchaseNotFound);
  if (row.purchase.status !== "awaiting_payment") throw new AppError(422, message);
  return row;
}

/** Seller "Bayar": a fresh link when the old one lapsed; the invoice total never changes. */
export async function payAgain(
  db: Db,
  caller: ShopCaller,
  id: string,
  now: Date,
  deps: IssueDeps
): Promise<void> {
  const row = await ownAwaiting(db, caller, id, MESSAGES_ADDONS.notAwaitingPayment);
  if (!deps.gateway || !deps.credentials) throw new AppError(503, MESSAGES_BILLING.noGateway);
  if (!(await linkReady(db, row.invoice.id, now, deps))) {
    throw new AppError(502, MESSAGES_ADDONS.linkFailed);
  }
}

/**
 * Cancels a purchase awaiting payment and voids its invoice (expiring the link). The void
 * goes first: an invoice paid meanwhile cannot be voided, so the purchase is not cancelled.
 */
export async function cancelAwaiting(
  db: Db,
  purchaseId: string,
  invoiceId: string,
  reason: string,
  now: Date,
  deps: IssueDeps
): Promise<void> {
  try {
    await voidInvoice(db, invoiceId, now, deps);
  } catch (err) {
    // Already void (a crash between the two steps, or an older void): finish the cancel.
    if (!(err instanceof AppError && err.message === MESSAGES_BILLING.cannotVoid)) throw err;
    // system: reading the invoice the purchase names.
    const inv = await withSystem(db, (tx) => billing.byId(tx, invoiceId));
    if (inv?.status !== "void") throw err;
  }
  // system: the caller checked the purchase belongs to them (seller) or is an operator/job.
  await withSystem(db, (tx) =>
    repo.updatePurchase(tx, purchaseId, {
      status: "cancelled",
      cancelledAt: now,
      cancelReason: reason,
    })
  );
}

export async function sellerCancel(
  db: Db,
  caller: ShopCaller,
  id: string,
  now: Date,
  deps: IssueDeps
): Promise<void> {
  const row = await ownAwaiting(db, caller, id, MESSAGES_ADDONS.cannotCancel);
  await cancelAwaiting(db, row.purchase.id, row.invoice.id, CANCEL_REASONS.seller, now, deps);
}
