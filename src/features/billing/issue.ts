import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type { PlatformInvoiceRow } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import type { Env } from "../../env.js";
import { enqueue } from "../../jobs/outbox.js";
import { formatLocal } from "../../lib/local-time.js";
import type { GatewayCredentials, PaymentGateway } from "../../ports/payment.js";
import { formatRupiah } from "../vouchers/service.js";
import { MESSAGES_BILLING } from "./build.js";
import { billingRepository as repo } from "./repository.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const DUE_DAYS = 14;
/** The payment link outlives the due date until the suspension point. */
const LINK_DAYS_AFTER_DUE = 30;
/** Xendit wants a payer email; used when the shop has no billing email yet. */
const FALLBACK_PAYER = "billing@monexa.id";

/** MN's own Xendit keys (env), or null when billing payments are not configured. */
export function platformCredentials(
  env: Pick<Env, "PLATFORM_XENDIT_SECRET_KEY" | "PLATFORM_XENDIT_CALLBACK_TOKEN">
): GatewayCredentials | null {
  return env.PLATFORM_XENDIT_SECRET_KEY && env.PLATFORM_XENDIT_CALLBACK_TOKEN
    ? {
        secretKey: env.PLATFORM_XENDIT_SECRET_KEY,
        callbackToken: env.PLATFORM_XENDIT_CALLBACK_TOKEN,
      }
    : null;
}

export type IssueDeps = {
  gateway?: PaymentGateway;
  credentials: GatewayCredentials | null;
  log?: { warn(obj: object, msg: string): void };
};

/**
 * Draft → issued (due in 14 days), then a payment link on MN's account, created after
 * commit. Idempotent: an issued invoice without a link retries it, finding a payment the
 * gateway already made before creating one. A gateway failure leaves the link null.
 */
export async function issueInvoice(db: Db, id: string, now: Date, deps: IssueDeps) {
  const { gateway, credentials } = deps;
  if (!gateway || !credentials) throw new AppError(503, MESSAGES_BILLING.noGateway);
  // system: operators issue any shop's invoice; the invoice names its shop.
  const ctx = await withSystem(db, async (tx) => {
    let inv = await repo.byId(tx, id, { lock: true });
    if (!inv) throw new AppError(404, MESSAGES_BILLING.notFound);
    if (inv.status === "draft") {
      if (inv.total <= 0) throw new AppError(422, MESSAGES_BILLING.notPositive);
      inv = await repo.updateInvoice(tx, inv.id, {
        status: "issued",
        issuedAt: now,
        dueAt: new Date(now.getTime() + DUE_DAYS * DAY_MS),
      });
    } else if (inv.status !== "issued") {
      throw new AppError(422, MESSAGES_BILLING.notDraft);
    }
    return { inv, shop: await repo.shopBilling(tx, inv.shopId) };
  });
  const { inv, shop } = ctx;
  if (inv.paymentUrl) return inv.id;

  const payable = { kind: "platform_invoice" as const, id: inv.id, number: inv.number };
  let payment: Awaited<ReturnType<PaymentGateway["createPayment"]>> | null = null;
  try {
    payment =
      (await gateway.findPayment?.(credentials, payable)) ??
      (await gateway.createPayment({
        credentials,
        shop: { id: inv.shopId, name: "Monexa", bankTransfer: null },
        payable,
        amount: inv.total,
        buyer: { email: shop.billingEmail ?? FALLBACK_PAYER },
        expiresAt: new Date((inv.dueAt as Date).getTime() + LINK_DAYS_AFTER_DUE * DAY_MS),
        description: `Tagihan Omza ${inv.number} — ${shop.name}`,
      }));
  } catch (err) {
    deps.log?.warn({ err, invoiceId: inv.id }, "billing payment link not created");
    return inv.id;
  }
  // system: the invoice names its shop.
  await withSystem(db, async (tx) => {
    await repo.updateInvoice(tx, inv.id, {
      paymentRef: payment.externalRef,
      paymentUrl: payment.redirectUrl ?? null,
    });
    if (payment.redirectUrl && shop.billingEmail) {
      await enqueue(tx, {
        shopId: inv.shopId,
        topic: "notification.send",
        payload: {
          to: shop.billingEmail,
          subject: `Tagihan Omza ${inv.number}`,
          text: invoiceMail(inv, shop.name, payment.redirectUrl),
        },
      });
    }
  });
  return inv.id;
}

function invoiceMail(inv: PlatformInvoiceRow, shopName: string, url: string): string {
  return [
    `Halo ${shopName},`,
    `Tagihan Omza ${inv.number} untuk periode ${inv.period} sebesar ${formatRupiah(inv.total)}.`,
    `Jatuh tempo ${formatLocal(inv.dueAt as Date)}.`,
    `Bayar di: ${url}`,
  ].join("\n");
}

/** Draft or issued → void; an issued payment link is expired after commit (logged on failure). */
export async function voidInvoice(db: Db, id: string, now: Date, deps: IssueDeps) {
  // system: operators void any shop's invoice; the invoice names its shop.
  const inv = await withSystem(db, async (tx) => {
    const row = await repo.byId(tx, id, { lock: true });
    if (!row) throw new AppError(404, MESSAGES_BILLING.notFound);
    if (row.status !== "draft" && row.status !== "issued") {
      throw new AppError(422, MESSAGES_BILLING.cannotVoid);
    }
    return repo.updateInvoice(tx, row.id, { status: "void", voidedAt: now });
  });
  if (inv.paymentRef && deps.gateway?.expirePayment && deps.credentials) {
    await deps.gateway.expirePayment(deps.credentials, inv.paymentRef).catch((err) => {
      deps.log?.warn({ err, invoiceId: inv.id }, "billing payment not expired after void");
    });
  }
  return inv.id;
}
