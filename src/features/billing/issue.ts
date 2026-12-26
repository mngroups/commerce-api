import { AppError } from "@mono/server-kit";
import type { Db } from "../../db/client.js";
import type { PlatformInvoiceRow } from "../../db/schema/index.js";
import { withSystem } from "../../db/with-shop.js";
import type { Env } from "../../env.js";
import { enqueue } from "../../jobs/outbox.js";
import { formatLocal, type ShopTimezone } from "../../lib/local-time.js";
import type { GatewayCredentials, GatewayRegistry, PaymentGateway } from "../../ports/payment.js";
import { type MailContent, mailPayload } from "../mail/content.js";
import { formatRupiah } from "../vouchers/service.js";
import { MESSAGES_BILLING } from "./build.js";
import { billingRepository as repo } from "./repository.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const DUE_DAYS = 14;
/** An add-on invoice is due when its payment link lapses (Midtrans caps links at 7 days). */
export const ADDON_DUE_DAYS = 7;
/** Days an add-on purchase may wait for payment; no link outlives it (then it is cancelled). */
export const ADDON_PAY_DAYS = 14;
/** The payment link outlives the due date until the suspension point. */
const LINK_DAYS_AFTER_DUE = 30;
/** Gateways want a payer email; used when the shop has no billing email yet. */
const FALLBACK_PAYER = "billing@mngroup.id";

/**
 * MN's own gateway for invoices to shops (`PLATFORM_PAYMENT_PROVIDER`) and its keys (env);
 * credentials are null when that provider's keys are not set; `clientKey` only on Midtrans.
 */
export function platformPayment(
  env: Pick<
    Env,
    | "PLATFORM_PAYMENT_PROVIDER"
    | "PLATFORM_XENDIT_SECRET_KEY"
    | "PLATFORM_XENDIT_CALLBACK_TOKEN"
    | "PLATFORM_MIDTRANS_SERVER_KEY"
    | "PLATFORM_MIDTRANS_SIGNATURE_KEY"
    | "PLATFORM_MIDTRANS_CLIENT_KEY"
  >,
  gateways: GatewayRegistry
): {
  gateway?: PaymentGateway;
  credentials: GatewayCredentials | null;
  clientKey: string | null;
} {
  const gateway = gateways[env.PLATFORM_PAYMENT_PROVIDER];
  if (env.PLATFORM_PAYMENT_PROVIDER === "midtrans") {
    return {
      gateway,
      clientKey: env.PLATFORM_MIDTRANS_CLIENT_KEY ?? null,
      credentials: env.PLATFORM_MIDTRANS_SERVER_KEY
        ? {
            secretKey: env.PLATFORM_MIDTRANS_SERVER_KEY,
            callbackToken: env.PLATFORM_MIDTRANS_SIGNATURE_KEY ?? "",
          }
        : null,
    };
  }
  return {
    gateway,
    clientKey: null,
    credentials:
      env.PLATFORM_XENDIT_SECRET_KEY && env.PLATFORM_XENDIT_CALLBACK_TOKEN
        ? {
            secretKey: env.PLATFORM_XENDIT_SECRET_KEY,
            callbackToken: env.PLATFORM_XENDIT_CALLBACK_TOKEN,
          }
        : null,
  };
}

type PlatformKeys = Pick<
  Env,
  | "PLATFORM_XENDIT_SECRET_KEY"
  | "PLATFORM_XENDIT_CALLBACK_TOKEN"
  | "PLATFORM_MIDTRANS_SERVER_KEY"
  | "PLATFORM_MIDTRANS_SIGNATURE_KEY"
>;

export type PlatformWebhooks = Partial<
  Record<"xendit" | "midtrans", { gateway: PaymentGateway; credentials: GatewayCredentials }>
>;

/**
 * Every MN gateway whose keys are set, whatever `PLATFORM_PAYMENT_PROVIDER` says: after a
 * switch, invoices issued on the old provider still get paid until its keys are removed.
 */
export function platformWebhooks(env: PlatformKeys, gateways: GatewayRegistry): PlatformWebhooks {
  const out: PlatformWebhooks = {};
  for (const provider of ["xendit", "midtrans"] as const) {
    const { gateway, credentials } = platformPayment(
      { ...env, PLATFORM_PAYMENT_PROVIDER: provider },
      gateways
    );
    if (gateway && credentials) out[provider] = { gateway, credentials };
  }
  return out;
}

export type IssueDeps = {
  gateway?: PaymentGateway;
  credentials: GatewayCredentials | null;
  /** MN's Midtrans Client Key: seller views of open invoices carry a Snap popup with it. */
  clientKey?: string | null;
  log?: { warn(obj: object, msg: string): void };
};

/**
 * Draft → issued (due in 14 days), then a payment link on MN's account, created after
 * commit. Idempotent: an issued invoice without a link retries it, finding a payment the
 * gateway already made before creating one; an expired link is replaced. A gateway failure
 * leaves the link null. The link is stored only if nothing changed meanwhile (a void, or a
 * concurrent issue that stored its own); otherwise the new payment is expired.
 */
/** When an add-on invoice stops being payable: its purchase is cancelled after that. */
const payWindowEnd = (inv: Pick<PlatformInvoiceRow, "createdAt">) =>
  new Date(inv.createdAt.getTime() + ADDON_PAY_DAYS * DAY_MS);

export async function issueInvoice(db: Db, id: string, now: Date, deps: IssueDeps) {
  const { gateway, credentials } = deps;
  if (!gateway || !credentials) throw new AppError(503, MESSAGES_BILLING.noGateway);
  // system: operators issue any shop's invoice; the invoice names its shop.
  const { inv, shop, addonName, isSetup } = await withSystem(db, async (tx) => {
    let row = await repo.byId(tx, id, { lock: true });
    if (!row) throw new AppError(404, MESSAGES_BILLING.notFound);
    if (row.status === "draft") {
      if (row.total <= 0) throw new AppError(422, MESSAGES_BILLING.notPositive);
      row = await repo.updateInvoice(tx, row.id, {
        status: "issued",
        issuedAt: now,
        dueAt: new Date(
          now.getTime() + (row.kind === "addon" ? ADDON_DUE_DAYS : DUE_DAYS) * DAY_MS
        ),
      });
    } else if (row.status !== "issued") {
      throw new AppError(422, MESSAGES_BILLING.notDraft);
    }
    if (row.kind === "addon" && payWindowEnd(row) <= now) {
      throw new AppError(422, MESSAGES_BILLING.addonPayWindow);
    }
    const lines = await repo.lines(tx, [row.id]);
    const addonName =
      row.kind === "addon" ? (lines.find((l) => l.kind === "addon")?.description ?? "") : null;
    const isSetup = row.kind === "upfront" && lines.some((l) => l.kind === "setup");
    return { inv: row, shop: await repo.shopBilling(tx, row.shopId), addonName, isSetup };
  });
  const linkExpired = Boolean(inv.paymentExpiresAt && inv.paymentExpiresAt <= now);
  if (inv.paymentUrl && !linkExpired) return inv.id;

  const payable = { kind: "platform_invoice" as const, id: inv.id, number: inv.number };
  const dueAt = inv.dueAt as Date;
  // A monthly or setup link outlives the due date until the suspension point; an add-on link
  // lapses on its due date (a later "Bayar" makes a fresh one).
  const expiresAt =
    addonName !== null
      ? new Date(
          Math.min(
            Math.max(dueAt.getTime(), now.getTime() + ADDON_DUE_DAYS * DAY_MS),
            payWindowEnd(inv).getTime()
          )
        )
      : new Date(
          Math.max(
            dueAt.getTime() + LINK_DAYS_AFTER_DUE * DAY_MS,
            now.getTime() + DUE_DAYS * DAY_MS
          )
        );
  let payment: Awaited<ReturnType<PaymentGateway["createPayment"]>>;
  try {
    // An expired link is replaced outright; otherwise reuse a payment a lost response made.
    payment =
      (linkExpired ? null : await gateway.findPayment?.(credentials, payable)) ??
      (await gateway.createPayment({
        credentials,
        shop: { id: inv.shopId, name: "Monexa", bankTransfer: null },
        payable,
        amount: inv.total,
        buyer: { email: shop.billingEmail ?? FALLBACK_PAYER },
        expiresAt,
        description: `Tagihan Omza ${inv.number} — ${shop.name}`,
      }));
  } catch (err) {
    deps.log?.warn({ err, invoiceId: inv.id }, "billing payment link not created");
    return inv.id;
  }
  // system: the invoice names its shop.
  const stored = await withSystem(db, async (tx) => {
    const row = await repo.byId(tx, inv.id, { lock: true });
    if (row?.status !== "issued" || row.paymentRef !== inv.paymentRef) {
      return row?.paymentRef === payment.externalRef;
    }
    await repo.updateInvoice(tx, inv.id, {
      paymentRef: payment.externalRef,
      paymentUrl: payment.redirectUrl ?? null,
      // A gateway that caps the expiry (Midtrans: 7 days) wins; issuing again renews it.
      paymentExpiresAt: payment.expiresAt ?? expiresAt,
    });
    if (payment.redirectUrl && shop.billingEmail) {
      const url = payment.redirectUrl;
      const mail =
        addonName !== null
          ? addonInvoiceMail(inv, shop, addonName, url)
          : isSetup
            ? setupInvoiceMail(inv, shop, url)
            : invoiceMail(inv, shop, url);
      await enqueue(tx, {
        shopId: inv.shopId,
        topic: "notification.send",
        payload: mailPayload(shop.billingEmail, `${mail.title} ${inv.number}`, mail),
      });
    }
    return true;
  });
  if (!stored && gateway.expirePayment) {
    await gateway.expirePayment(credentials, payment.externalRef).catch((err) => {
      deps.log?.warn({ err, invoiceId: inv.id }, "superseded billing payment not expired");
    });
  }
  return inv.id;
}

/** `2026-12` → `Desember 2026`. */
const monthName = (period: string) =>
  new Intl.DateTimeFormat("id-ID", { month: "long", year: "numeric", timeZone: "UTC" }).format(
    new Date(`${period}-01T00:00:00Z`)
  );

function invoiceMail(
  inv: PlatformInvoiceRow,
  shop: { name: string; timezone: ShopTimezone },
  url: string
): MailContent {
  return {
    from: "omza",
    title: "Tagihan Omza",
    intro: `Halo ${shop.name}, ini tagihan Omza untuk ${monthName(inv.period)}.`,
    rows: [
      { label: "Nomor", value: inv.number as string },
      { label: "Total", value: formatRupiah(inv.total) },
      { label: "Jatuh tempo", value: formatLocal(inv.dueAt as Date, shop.timezone) },
    ],
    action: { label: "Bayar tagihan", url },
  };
}

function setupInvoiceMail(
  inv: PlatformInvoiceRow,
  shop: { name: string; timezone: ShopTimezone },
  url: string
): MailContent {
  return {
    ...invoiceMail(inv, shop, url),
    title: "Tagihan setup Omza",
    intro: `Halo ${shop.name}, ini tagihan setup toko Anda di Omza.`,
  };
}

function addonInvoiceMail(
  inv: PlatformInvoiceRow,
  shop: { name: string; timezone: ShopTimezone },
  addonName: string,
  url: string
): MailContent {
  return {
    from: "omza",
    title: "Tagihan add-on Omza",
    intro: `Halo ${shop.name}, ini tagihan untuk ${addonName}. Tim kami mulai mengerjakan setelah pembayaran diterima.`,
    rows: [
      { label: "Nomor", value: inv.number as string },
      { label: "Total", value: formatRupiah(inv.total) },
      { label: "Jatuh tempo", value: formatLocal(inv.dueAt as Date, shop.timezone) },
    ],
    action: { label: "Bayar sekarang", url },
  };
}

/** Draft or issued → void; an issued payment link is expired after commit (logged on failure). */
/**
 * Draft or issued → void, expiring an outstanding link. `refuseAddon` is the operator's
 * "Tagihan toko" path: an add-on invoice is voided only with its purchase (Add-ons toko).
 */
export async function voidInvoice(
  db: Db,
  id: string,
  now: Date,
  deps: IssueDeps,
  opts: { refuseAddon?: boolean } = {}
) {
  // system: operators void any shop's invoice; the invoice names its shop.
  const inv = await withSystem(db, async (tx) => {
    const row = await repo.byId(tx, id, { lock: true });
    if (!row) throw new AppError(404, MESSAGES_BILLING.notFound);
    if (row.status !== "draft" && row.status !== "issued") {
      throw new AppError(422, MESSAGES_BILLING.cannotVoid);
    }
    if (opts.refuseAddon && row.kind === "addon") {
      throw new AppError(422, MESSAGES_BILLING.addonVoid);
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
