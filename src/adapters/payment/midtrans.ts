/**
 * Midtrans Snap (hosted payment page) behind the gateway-neutral port. Each shop uses its own
 * Midtrans account: the server key (`secretKey`) authenticates API calls (Basic, key + ":"), and
 * the Signature Secret Key (`callbackToken`) signs each notification. Before 2026-10-28 Midtrans
 * signed with the server key, so an account stored without a signature key falls back to it
 * (https://docs.midtrans.com/docs/access-keys). A server key starting `SB-` is a sandbox key and
 * goes to the sandbox hosts.
 *
 * Field mapping (checked 2026-12-19 against docs.midtrans.com):
 * - Create `POST {app}/snap/v1/transactions` (transaction_details.order_id ≤ 50 chars and
 *   gross_amount, expiry {start_time, unit, duration}, page_expiry, callbacks.finish) →
 *   201 {token, redirect_url}. A Snap token lives at most 7 days.
 *   https://docs.midtrans.com/reference/backend-integration,
 *   https://docs.midtrans.com/reference/json-objects
 * - Status `GET {api}/v2/:order_id/status`, expire `POST {api}/v2/:order_id/expire`:
 *   https://docs.midtrans.com/reference/get-transaction-status,
 *   https://docs.midtrans.com/reference/expire-transaction
 * - Notification (order_id, status_code, gross_amount "10000.00", transaction_status,
 *   fraud_status, signature_key = SHA512(order_id + status_code + gross_amount + Signature
 *   Secret Key)):
 *   https://docs.midtrans.com/docs/https-notification-webhooks
 *   Notifications carry no fee: no `gateway_fee` entry for Midtrans payments.
 *
 * The notification URL is set per account in the Midtrans dashboard (Settings → Payment),
 * like Xendit's callback URL. Each payment gets its own order_id (`<payable id>-<base36 time>`)
 * because Midtrans takes an order_id once; the payable id is its first 36 characters.
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { PaymentChannel } from "@mono/commerce";
import { AppError } from "@mono/server-kit";
import type {
  GatewayCredentials,
  GatewayPayment,
  PaymentGateway,
  RefundResult,
  WebhookEvent,
} from "../../ports/payment.js";
import { midtransChannel } from "./channels.js";

export const MESSAGES_MIDTRANS = {
  badKey: "Server key Midtrans tidak valid",
  unreachable: "Gagal menghubungi Midtrans, coba lagi",
} as const;

const UUID_LENGTH = 36;
const MINUTE_MS = 60_000;
/** Snap's limits: a token lives 7 days at most; keep at least 5 minutes. */
const MAX_MINUTES = 7 * 24 * 60;
const MIN_MINUTES = 5;
/** Midtrans takes an item name of 50 characters at most. */
const ITEM_NAME_MAX = 50;
const WIB_OFFSET_MS = 7 * 60 * MINUTE_MS;

/** Snap `enabled_payments` codes; a channel not listed here is dropped, not sent. */
// qris -> "other_qris": a sandbox probe must confirm the Snap code, with fallback "qris".
const SNAP_METHODS: Partial<Record<PaymentChannel, string>> = {
  card: "credit_card",
  gopay: "gopay",
  shopeepay: "shopeepay",
  qris: "other_qris",
};

type Notification = {
  order_id?: unknown;
  status_code?: unknown;
  gross_amount?: unknown;
  transaction_status?: unknown;
  payment_type?: unknown;
  issuer?: unknown;
  acquirer?: unknown;
  fraud_status?: unknown;
  signature_key?: unknown;
};

/** `yyyy-MM-dd HH:mm:ss +0700`, the format Snap's `expiry.start_time` takes. */
function wibTime(at: Date): string {
  const iso = new Date(at.getTime() + WIB_OFFSET_MS).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} +0700`;
}

/** Our status for a Midtrans transaction_status; null for one this app does not act on. */
function ourStatus(n: Notification): WebhookEvent["status"] | null {
  const fraudOk = n.fraud_status === undefined || n.fraud_status === "accept";
  switch (n.transaction_status) {
    case "settlement":
      return "paid";
    case "capture":
      return fraudOk ? "paid" : null;
    case "expire":
      return "expired";
    case "deny":
    case "cancel":
    case "failure":
      return "failed";
    default:
      return null;
  }
}

function toEvent(n: Notification): WebhookEvent | null {
  if (typeof n.order_id !== "string" || n.order_id.length < UUID_LENGTH) return null;
  const status = ourStatus(n);
  const amount = Number(n.gross_amount);
  if (!status || !Number.isFinite(amount)) return null;
  return {
    payableId: n.order_id.slice(0, UUID_LENGTH),
    externalRef: n.order_id,
    status,
    amount: Math.round(amount),
    channel: status === "paid" ? midtransChannel(n) : undefined,
  };
}

const sha512 = (text: string) => createHash("sha512").update(text).digest("hex");

export function createMidtrans(
  opts: { fetch?: typeof fetch; baseUrl?: string; timeoutMs?: number; now?: () => Date } = {}
): PaymentGateway {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const now = opts.now ?? (() => new Date());

  /** Snap and Core API hosts for this key; one origin for both when `baseUrl` is set (fakes). */
  function hosts(credentials: GatewayCredentials): {
    app: string;
    api: string;
  } {
    if (opts.baseUrl) return { app: opts.baseUrl, api: opts.baseUrl };
    const sandbox = credentials.secretKey.startsWith("SB-") ? ".sandbox" : "";
    return {
      app: `https://app${sandbox}.midtrans.com`,
      api: `https://api${sandbox}.midtrans.com`,
    };
  }

  /** Never puts the key or Midtrans' body into an error: callers may log it. */
  async function call(
    credentials: GatewayCredentials,
    method: string,
    url: string,
    body?: unknown
  ): Promise<{ status: number; json: Record<string, unknown> | null }> {
    let res: Response;
    try {
      res = await doFetch(url, {
        method,
        headers: {
          accept: "application/json",
          authorization: `Basic ${Buffer.from(`${credentials.secretKey}:`).toString("base64")}`,
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new AppError(502, MESSAGES_MIDTRANS.unreachable);
    }
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return { status: res.status, json };
  }

  /** The Core API answers some outcomes in the body's `status_code` rather than the HTTP one. */
  const codeOf = (res: { status: number; json: Record<string, unknown> | null }) =>
    res.status >= 300 ? res.status : Number(res.json?.status_code ?? res.status);

  return {
    method: "midtrans",

    async createPayment({
      credentials,
      shop,
      payable,
      amount,
      buyer,
      expiresAt,
      description,
      returnUrl,
      channels,
    }) {
      if (!credentials) throw new AppError(502, MESSAGES_MIDTRANS.unreachable);
      const at = now();
      const minutes = Math.min(
        MAX_MINUTES,
        Math.max(MIN_MINUTES, Math.ceil((expiresAt.getTime() - at.getTime()) / MINUTE_MS))
      );
      const orderId = `${payable.id}-${at.getTime().toString(36)}`;
      const gross = Math.round(amount);
      const name = description ?? `${shop.name} — pesanan ${payable.number}`;
      const res = await call(
        credentials,
        "POST",
        `${hosts(credentials).app}/snap/v1/transactions`,
        {
          transaction_details: { order_id: orderId, gross_amount: gross },
          item_details: [
            {
              id: payable.number,
              price: gross,
              quantity: 1,
              name: name.slice(0, ITEM_NAME_MAX),
            },
          ],
          ...(buyer.email && { customer_details: { email: buyer.email } }),
          expiry: {
            start_time: wibTime(at),
            unit: "minute",
            duration: minutes,
          },
          page_expiry: { unit: "minute", duration: minutes },
          ...(returnUrl && { callbacks: { finish: returnUrl } }),
          ...(channels && {
            enabled_payments: channels.flatMap((c) => SNAP_METHODS[c] ?? []),
          }),
        }
      );
      const url = res.json?.redirect_url;
      if (res.status < 200 || res.status >= 300 || typeof url !== "string")
        throw new AppError(502, MESSAGES_MIDTRANS.unreachable);
      return {
        externalRef: orderId,
        redirectUrl: url,
        status: "pending",
        expiresAt: new Date(at.getTime() + minutes * MINUTE_MS),
      } satisfies GatewayPayment;
    },

    async fetchStatus(credentials, externalRef) {
      const res = await call(
        credentials,
        "GET",
        `${hosts(credentials).api}/v2/${encodeURIComponent(externalRef)}/status`
      );
      const code = codeOf(res);
      if (code === 404) return null;
      if (code < 200 || code >= 300) throw new AppError(502, MESSAGES_MIDTRANS.unreachable);
      const event = toEvent((res.json ?? {}) as Notification);
      return event?.status === "paid" || event?.status === "expired" ? event : null;
    },

    /** A token nobody opened has no transaction yet (404): nothing to expire. */
    async expirePayment(credentials, externalRef) {
      const res = await call(
        credentials,
        "POST",
        `${hosts(credentials).api}/v2/${encodeURIComponent(externalRef)}/expire`
      );
      const code = codeOf(res);
      if (code === 404 || (code >= 200 && code < 300) || code === 407) return;
      throw new AppError(502, MESSAGES_MIDTRANS.unreachable);
    },

    /**
     * Synchronous: Midtrans answers in the body's status_code. A sandbox probe must still confirm
     * the 406 repeat behaviour and the "window passed" code (none documented: refused/other).
     */
    async refund(credentials, p) {
      const api = hosts(credentials).api;
      const ref = encodeURIComponent(p.externalRef);
      const res = await call(credentials, "POST", `${api}/v2/${ref}/refund`, {
        refund_key: p.refundId,
        amount: p.amount,
        reason: p.reason,
      });
      if (res.status >= 500) throw new AppError(502, MESSAGES_MIDTRANS.unreachable);
      const raw = res.json?.status_code;
      // No body code on an HTTP 2xx is no readable answer; a non-2xx HTTP status stands in.
      const code = raw === undefined && res.status >= 300 ? res.status : Number(raw);
      if (!Number.isInteger(code)) throw new AppError(502, MESSAGES_MIDTRANS.unreachable);
      const providerCode = String(code);
      if (code >= 200 && code < 300) {
        // Only a confirmed refund status counts; 201 (pending) or a bare 200 is retried.
        const ts = res.json?.transaction_status;
        if (res.status < 300 && code === 200 && (ts === "refund" || ts === "partial_refund"))
          return { status: "succeeded", gatewayRef: p.refundId };
        throw new AppError(502, MESSAGES_MIDTRANS.unreachable);
      }
      if (code === 406) {
        const st = await call(credentials, "GET", `${api}/v2/${ref}/status`);
        const sc = codeOf(st);
        if (sc < 200 || sc >= 300) throw new AppError(502, MESSAGES_MIDTRANS.unreachable);
        const done = Number(st.json?.refund_amount ?? 0) >= p.amount;
        return {
          status: done ? "succeeded" : "pending",
          gatewayRef: p.refundId,
        };
      }
      if (code < 400 || code >= 500) throw new AppError(502, MESSAGES_MIDTRANS.unreachable);
      if (code === 412) {
        // A card payment still in `capture` is not settled yet: it is refundable tomorrow, so
        // this is "retry later" (the outbox and the stale-refund sweep re-send), not a refusal.
        const st = await call(credentials, "GET", `${api}/v2/${ref}/status`);
        // No readable answer is not an answer: retry too, never a wrong "not refundable".
        if (codeOf(st) < 200 || codeOf(st) >= 300)
          throw new AppError(502, MESSAGES_MIDTRANS.unreachable);
        if (st.json?.transaction_status === "capture")
          throw new AppError(502, MESSAGES_MIDTRANS.unreachable);
      }
      const message = String(res.json?.status_message ?? "");
      const reason: Extract<RefundResult, { status: "refused" }>["reason"] =
        code === 412
          ? "not_refundable"
          : code === 414 && /funds|balance/i.test(message)
            ? "balance"
            : "other";
      return { status: "refused", reason, providerCode };
    },

    verifyWebhook(_headers, credentials, body) {
      if (!body || typeof body !== "object") return false;
      const n = body as Notification;
      if (
        typeof n.order_id !== "string" ||
        typeof n.status_code !== "string" ||
        typeof n.gross_amount !== "string" ||
        typeof n.signature_key !== "string"
      )
        return false;
      const key = credentials.callbackToken || credentials.secretKey;
      const want = Buffer.from(sha512(`${n.order_id}${n.status_code}${n.gross_amount}${key}`));
      const got = Buffer.from(n.signature_key.toLowerCase());
      return want.length === got.length && timingSafeEqual(want, got);
    },

    parseWebhook(body) {
      if (!body || typeof body !== "object") return null;
      return toEvent(body as Notification);
    },

    /** Asks for an order that cannot exist: a valid key gets "not found", a wrong one 401. */
    async testCredentials(credentials) {
      const res = await call(
        credentials,
        "GET",
        `${hosts(credentials).api}/v2/omza-key-check-${randomUUID()}/status`
      );
      const code = codeOf(res);
      if (code === 401 || code === 403) throw new AppError(422, MESSAGES_MIDTRANS.badKey);
      if (code !== 404 && (code < 200 || code >= 300))
        throw new AppError(502, MESSAGES_MIDTRANS.unreachable);
    },
  };
}
