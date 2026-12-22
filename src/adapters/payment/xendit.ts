/**
 * Xendit Invoice (hosted payment page) behind the gateway-neutral port. Each shop uses its own
 * Xendit account: the secret key authenticates API calls (Basic, key + ":"), and the
 * account's callback verification token arrives unchanged in `x-callback-token`.
 *
 * Field mapping follows (checked 2026-12-11; re-check against the sandbox, see the
 * commerce-admin e2e walkthrough):
 * - Create invoice `POST /v2/invoices` (external_id, amount, payer_email, description,
 *   invoice_duration seconds, currency) → id, status, invoice_url:
 *   https://developers.xendit.co/api-reference/#create-invoice
 * - Get invoices `GET /v2/invoices?external_id=`, `GET /v2/invoices/:id`, expire
 *   `POST /invoices/:id/expire!`: https://developers.xendit.co/api-reference/#invoices
 * - Invoice callback (id, external_id, status PAID|SETTLED|EXPIRED, paid_amount, fees):
 *   https://github.com/xendit/xendit-php/blob/master/docs/Invoice/InvoiceCallback.md and
 *   https://cdn.jsdelivr.net/npm/xendit-node@7.0.0/docs/invoice/InvoiceCallback.md
 *   The fee is `fees_paid_amount` only: `fees[]` are extra charges added to what the payer
 *   pays, not Xendit's own fee. Without it → no `gateway_fee` entry (better none than a wrong
 *   one). Unverified against a live callback: sandbox step pending.
 * - Key check `GET /balance`: https://developers.xendit.co/api-reference/#get-balance
 */
import { timingSafeEqual } from "node:crypto";
import type { PaymentChannel } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import type {
  GatewayCredentials,
  GatewayPayment,
  PaymentGateway,
  WebhookEvent,
} from "../../ports/payment.js";
import { xenditChannel } from "./channels.js";

export const MESSAGES_XENDIT = {
  badKey: "Kunci API Xendit tidak valid",
  unreachable: "Gagal menghubungi Xendit, coba lagi",
} as const;

type Invoice = {
  id?: unknown;
  external_id?: unknown;
  status?: unknown;
  amount?: unknown;
  paid_amount?: unknown;
  invoice_url?: unknown;
  fees_paid_amount?: unknown;
  payment_method?: unknown;
  payment_channel?: unknown;
};

/** Invoice `payment_methods`; a channel not listed here is dropped, not sent. */
// These strings are unconfirmed for Invoice: a sandbox probe must confirm them.
const INVOICE_METHODS: Partial<Record<PaymentChannel, string[]>> = {
  card: ["CREDIT_CARD"],
  ewallet: ["OVO", "DANA", "LINKAJA"],
  shopeepay: ["SHOPEEPAY"],
  qris: ["QRIS"],
};

const PAID = new Set(["PAID", "SETTLED"]);

function ourStatus(status: unknown): GatewayPayment["status"] | null {
  if (typeof status !== "string") return null;
  if (PAID.has(status)) return "paid";
  if (status === "EXPIRED") return "expired";
  if (status === "PENDING") return "pending";
  return null;
}

function feeOf(inv: Invoice): number | undefined {
  return typeof inv.fees_paid_amount === "number" ? Math.round(inv.fees_paid_amount) : undefined;
}

/** A callback or fetched invoice as an event; null when it is not paid or expired. */
function toEvent(inv: Invoice): WebhookEvent | null {
  if (typeof inv.external_id !== "string" || typeof inv.id !== "string") return null;
  const status = ourStatus(inv.status);
  if (status !== "paid" && status !== "expired") return null;
  const amount = typeof inv.paid_amount === "number" ? inv.paid_amount : Number(inv.amount);
  return {
    payableId: inv.external_id,
    externalRef: inv.id,
    status,
    amount: Math.round(amount),
    fee: status === "paid" ? feeOf(inv) : undefined,
    channel: status === "paid" ? xenditChannel(inv) : undefined,
  };
}

function toPayment(inv: Invoice): GatewayPayment {
  return {
    externalRef: String(inv.id),
    redirectUrl: typeof inv.invoice_url === "string" ? inv.invoice_url : undefined,
    status: ourStatus(inv.status) ?? "pending",
  };
}

export function createXendit(
  opts: { fetch?: typeof fetch; baseUrl?: string; timeoutMs?: number; now?: () => Date } = {}
): PaymentGateway {
  const doFetch = opts.fetch ?? fetch;
  const baseUrl = opts.baseUrl ?? "https://api.xendit.co";
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const now = opts.now ?? (() => new Date());

  /** Never puts the key or Xendit's body into an error: callers may log it. */
  async function call(
    credentials: GatewayCredentials,
    method: string,
    path: string,
    body?: unknown
  ): Promise<{ status: number; json: unknown }> {
    let res: Response;
    try {
      res = await doFetch(`${baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(`${credentials.secretKey}:`).toString("base64")}`,
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new AppError(502, MESSAGES_XENDIT.unreachable);
    }
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  }

  async function ok(
    credentials: GatewayCredentials,
    method: string,
    path: string,
    body?: unknown
  ): Promise<unknown> {
    const res = await call(credentials, method, path, body);
    if (res.status < 200 || res.status >= 300) throw new AppError(502, MESSAGES_XENDIT.unreachable);
    return res.json;
  }

  return {
    method: "xendit",

    async createPayment(input) {
      const {
        credentials,
        shop,
        payable,
        amount,
        buyer,
        expiresAt,
        description,
        returnUrl,
        channels,
      } = input;
      if (!credentials) throw new AppError(502, MESSAGES_XENDIT.unreachable);
      const seconds = Math.max(60, Math.floor((expiresAt.getTime() - now().getTime()) / 1000));
      const inv = (await ok(credentials, "POST", "/v2/invoices", {
        external_id: payable.id,
        amount: Math.round(amount),
        currency: "IDR",
        payer_email: buyer.email,
        description: description ?? `${shop.name} — pesanan ${payable.number}`,
        invoice_duration: seconds,
        // Without these Xendit's page is a dead end: the buyer cannot get back to the shop.
        ...(returnUrl && { success_redirect_url: returnUrl, failure_redirect_url: returnUrl }),
        ...(channels && { payment_methods: channels.flatMap((c) => INVOICE_METHODS[c] ?? []) }),
      })) as Invoice;
      return toPayment(inv);
    },

    async findPayment(credentials, payable) {
      const list = await ok(
        credentials,
        "GET",
        `/v2/invoices?external_id=${encodeURIComponent(payable.id)}`
      );
      const invoices = (Array.isArray(list) ? list : []) as Invoice[];
      const rank = (inv: Invoice) => ({ paid: 0, pending: 1, expired: 2 })[toPayment(inv).status];
      const best = [...invoices].sort((a, b) => rank(a) - rank(b))[0];
      return best ? toPayment(best) : null;
    },

    async fetchStatus(credentials, externalRef) {
      const inv = await ok(credentials, "GET", `/v2/invoices/${encodeURIComponent(externalRef)}`);
      return toEvent(inv as Invoice);
    },

    async expirePayment(credentials, externalRef) {
      await ok(credentials, "POST", `/invoices/${encodeURIComponent(externalRef)}/expire!`);
    },

    verifyWebhook(headers, credentials) {
      const got = headers["x-callback-token"];
      if (typeof got !== "string") return false;
      const a = Buffer.from(got);
      const b = Buffer.from(credentials.callbackToken);
      return a.length === b.length && timingSafeEqual(a, b);
    },

    parseWebhook(body) {
      if (!body || typeof body !== "object") return null;
      return toEvent(body as Invoice);
    },

    async testCredentials(credentials) {
      const res = await call(credentials, "GET", "/balance");
      if (res.status === 401 || res.status === 403) throw new AppError(422, MESSAGES_XENDIT.badKey);
      if (res.status < 200 || res.status >= 300)
        throw new AppError(502, MESSAGES_XENDIT.unreachable);
    },
  };
}
