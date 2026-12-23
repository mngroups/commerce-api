/**
 * Biteship behind the aggregator-neutral port. Each shop uses its own Biteship account; the key
 * goes into `authorization` as it is.
 *
 * Field mapping follows the docs (read 2026-12-16; re-check against the sandbox):
 * - Couriers `GET /v1/couriers` (free): https://biteship.com/id/docs/api/couriers/retrieve
 * - Rates `POST /v1/rates/couriers`: https://biteship.com/id/docs/api/rates/retrieve
 * - Orders `POST /v1/orders`, `GET /v1/orders/:id`, `POST /v1/orders/:id/cancel`:
 *   https://biteship.com/id/docs/api/orders/create
 * - Labels `GET /v1/orders/:id/shipping_labels` (Grow plan and up; 42200002 below it, 50300000
 *   while it is made): https://biteship.com/id/docs/api/shipping_labels/retrieve
 * - Error codes: https://biteship.com/id/docs/api/orders/error. Biteship documents no HTTP
 *   statuses, so the `code` decides. There is no documented low-balance code for orders; the
 *   payment failures 40009001–40009004 are read as one.
 * - Sandbox, 2026-12-17: a used `reference_id` answers 40002060 without naming the order, and is
 *   accepted again once that order is cancelled. Couriers not switched on in Biteship are left
 *   out of the prices, or answer 40002070 when none of them is on.
 */
import { AppError } from "@mono/server-kit";
import {
  type BookFailure,
  type CourierAggregator,
  type CourierItem,
  type CourierOrder,
  type CourierRate,
  type RatesFailure,
  RatesRefused,
} from "../../ports/courier.js";

export const MESSAGES_BITESHIP = {
  badKey: "Kunci API Biteship tidak valid",
  unreachable: "Gagal menghubungi Biteship, coba lagi",
  unknownOrder: "Pesanan kurir tidak ditemukan di Biteship",
  balance: "Saldo Biteship tidak cukup. Isi saldo dulu, lalu coba lagi.",
  limit:
    "Kuota pesanan Biteship habis. Naikkan paket di dasbor Biteship, lalu tekan “Periksa lagi”.",
  plan: "Fitur ini belum ada di paket Biteship toko.",
  keyRefused: "Kunci Biteship ditolak. Hubungkan ulang di Pengaturan.",
  courierOff: "Kurir yang dipilih belum aktif di Biteship. Aktifkan di menu Courier Integration.",
  tooLate: "Paket sudah diambil kurir, jadi tidak bisa dibatalkan",
  labelBusy: "Label sedang dibuat Biteship. Coba lagi sebentar lagi.",
} as const;

/** Biteship refused a cancel because the parcel already moved (still a 409 for the seller). */
export class AlreadyMovingError extends AppError {
  constructor() {
    super(409, MESSAGES_BITESHIP.tooLate);
    this.name = "AlreadyMovingError";
  }
}

const RATES_TIMEOUT_MS = 5_000;
const TIMEOUT_MS = 15_000;
const NO_COURIER = new Set([40001001, 40001010]);
const DUPLICATE = 40002060;
const ALREADY_MOVING = 40002053;
const NO_ORDER = 40002057;
const NO_LABEL_PLAN = 42200002;
const LABEL_BUSY = 50300000;

/** Biteship's refusal for a used-up monthly order quota. */
export const QUOTA_CODE = 42200000;

const BOOK_FAILURES = new Map<number, BookFailure>([
  [40200000, "balance"],
  [40009001, "balance"],
  [40009002, "balance"],
  [40009003, "balance"],
  [40009004, "balance"],
  [QUOTA_CODE, "limit"],
  [42200002, "plan"],
]);

const COURIER_OFF = 40002070;

/** What the seller reads when Biteship will not quote for their account. */
export function ratesMessage(reason: RatesFailure, providerCode: number): string {
  switch (reason) {
    case "key":
      return MESSAGES_BITESHIP.keyRefused;
    case "courier":
      return MESSAGES_BITESHIP.courierOff;
    case "limit":
      return "Batas cek ongkir Biteship sudah habis. Naikkan paket Biteship.";
    case "refused":
      return `Biteship menolak cek ongkir (kode ${providerCode}). Periksa saldo dan kurir aktif di dasbor Biteship.`;
    default:
      return MESSAGES_BITESHIP[reason];
  }
}

type Json = Record<string, unknown>;
type Answer = { status: number; json: Json | null; code: number | null };

const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const rupiah = (v: unknown): number => Math.max(0, Math.round(Number(v) || 0));

const refusedKey = (a: Answer) =>
  a.status === 401 ||
  a.status === 403 ||
  a.code === 40000001 ||
  (a.code !== null && [40101, 40301].includes(Math.floor(a.code / 1000)));

/** `1 - 2` → `1-2`, `1 - 1` → `1`. */
function etdDays(range: unknown): string {
  const [from, to] = String(range ?? "")
    .split("-")
    .map((s) => s.trim());
  return to && to !== from ? `${from}-${to}` : (from ?? "");
}

function toRate(raw: unknown): CourierRate | null {
  const r = obj(raw);
  const methods = r.available_collection_method;
  // No drop-off, and nothing measured in hours: instant couriers need a map point (later).
  if (Array.isArray(methods) && !methods.includes("pickup")) return null;
  if (r.shipment_duration_unit === "hours") return null;
  const courierCode = str(r.courier_code);
  const serviceCode = str(r.courier_service_code);
  if (!courierCode || !serviceCode || typeof r.shipping_fee !== "number") return null;
  const cod = r.available_for_cash_on_delivery === true;
  return {
    courierCode,
    courierName: str(r.courier_name) ?? courierCode.toUpperCase(),
    serviceCode,
    serviceName: str(r.courier_service_name) ?? serviceCode.toUpperCase(),
    cost: rupiah(
      r.shipping_fee - rupiah(r.shipping_fee_discount) + rupiah(r.shipping_fee_surcharge)
    ),
    etdDays: etdDays(r.shipment_duration_range),
    cod,
    codFee: cod ? rupiah(r.cash_on_delivery_fee) : 0,
  };
}

function toOrder(json: Json | null): CourierOrder | null {
  const id = str(json?.id);
  const status = str(json?.status);
  if (!json || !id || !status) return null;
  const courier = obj(json.courier);
  const link = str(courier.link);
  return {
    id,
    referenceId: str(json.reference_id),
    status,
    trackingNumber: str(courier.waybill_id),
    trackingUrl: link?.startsWith("https://") ? link : null,
    price: rupiah(json.price),
    codFee: rupiah(obj(obj(json.destination).cash_on_delivery).fee),
  };
}

const toItems = (items: CourierItem[]) =>
  items.map((i) => ({
    name: i.name,
    value: i.value,
    quantity: i.qty,
    // Biteship refuses 0 grams; a seller may not have filled the weight in.
    weight: Math.max(1, Math.round(i.weightGrams)),
  }));

/** Paid out after 7 days: the cheapest COD fee. */
const codFields = (amount?: number) =>
  amount
    ? { destination_cash_on_delivery: amount, destination_cash_on_delivery_type: "7_days" }
    : {};

export function createBiteship(
  opts: { fetch?: typeof fetch; baseUrl?: string } = {}
): CourierAggregator {
  const doFetch = opts.fetch ?? fetch;
  const baseUrl = opts.baseUrl ?? "https://api.biteship.com";
  /** Carries Biteship's status and code into the log, never its body. */
  const unreachable = (answer: Answer | null) =>
    Object.assign(new AppError(502, MESSAGES_BITESHIP.unreachable), {
      providerStatus: answer?.status ?? null,
      providerCode: answer?.code ?? null,
    });

  function ratesRefusal(answer: Answer | null): RatesRefused | null {
    const code = answer?.code;
    // No verdict on the account: no answer, an outage, or too many calls.
    if (!answer || !code || answer.status >= 500 || answer.status === 429) return null;
    const booking = BOOK_FAILURES.get(code);
    const reason: RatesFailure = refusedKey(answer)
      ? "key"
      : code === COURIER_OFF
        ? "courier"
        : booking && booking !== "unavailable"
          ? booking
          : "refused";
    return new RatesRefused(reason, code, ratesMessage(reason, code));
  }

  /** Null when no answer came. Never puts the key or Biteship's body into an error. */
  async function call(
    key: string,
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = TIMEOUT_MS
  ): Promise<Answer | null> {
    try {
      const res = await doFetch(`${baseUrl}${path}`, {
        method,
        headers: { authorization: key, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const json = (await res.json().catch(() => null)) as Json | null;
      return { status: res.status, json, code: Number(json?.code) || null };
    } catch {
      return null;
    }
  }
  const succeeded = (a: Answer | null): a is Answer & { json: Json } =>
    a !== null && a.status >= 200 && a.status < 300 && a.json !== null;

  const orderPath = (id: string) => `/v1/orders/${encodeURIComponent(id)}`;

  return {
    async testKey(key) {
      const answer = await call(key, "GET", "/v1/couriers");
      if (answer && refusedKey(answer)) throw new AppError(422, MESSAGES_BITESHIP.badKey);
      if (!succeeded(answer)) throw unreachable(answer);
    },

    async rates(key, { origin, destination, couriers, items, codAmount }) {
      const answer = await call(
        key,
        "POST",
        "/v1/rates/couriers",
        {
          origin_postal_code: Number(origin),
          destination_postal_code: Number(destination),
          couriers: couriers.join(","),
          items: toItems(items),
          ...codFields(codAmount),
        },
        RATES_TIMEOUT_MS
      );
      if (answer?.code && NO_COURIER.has(answer.code)) return [];
      if (!succeeded(answer) || !Array.isArray(answer.json.pricing))
        throw ratesRefusal(succeeded(answer) ? null : answer) ?? unreachable(answer);
      return answer.json.pricing.map(toRate).filter((r): r is CourierRate => r !== null);
    },

    async book(key, p) {
      const answer = await call(key, "POST", "/v1/orders", {
        reference_id: p.referenceId,
        origin_contact_name: p.origin.name,
        origin_contact_phone: p.origin.phone,
        origin_address: p.origin.address,
        origin_postal_code: Number(p.origin.postalCode),
        ...(p.origin.note ? { origin_note: p.origin.note } : {}),
        destination_contact_name: p.destination.name,
        destination_contact_phone: p.destination.phone,
        destination_address: p.destination.address,
        destination_postal_code: Number(p.destination.postalCode),
        ...(p.destination.note ? { destination_note: p.destination.note } : {}),
        courier_company: p.courierCode,
        courier_type: p.serviceCode,
        delivery_type: "now",
        items: toItems(p.items),
        ...codFields(p.codAmount),
      });
      if (succeeded(answer)) {
        const order = toOrder(answer.json);
        return order ? { ok: true, order } : { ok: false, reason: "unknown" };
      }
      if (!answer || answer.status >= 500) return { ok: false, reason: "unknown" };
      // It exists, but Biteship does not say under which id.
      if (answer.code === DUPLICATE) return { ok: false, reason: "unknown" };
      if (refusedKey(answer)) return { ok: false, reason: "key" };
      // Throttled or unreadable: no verdict on the booking itself.
      if (answer.code === null || answer.status === 429) return { ok: false, reason: "unknown" };
      return { ok: false, reason: BOOK_FAILURES.get(answer.code) ?? "unavailable" };
    },

    async get(key, id) {
      const answer = await call(key, "GET", orderPath(id));
      if (answer?.code === NO_ORDER) throw new AppError(404, MESSAGES_BITESHIP.unknownOrder);
      const order = succeeded(answer) ? toOrder(answer.json) : null;
      if (!order) throw unreachable(answer);
      return order;
    },

    async cancel(key, id) {
      const answer = await call(key, "POST", `${orderPath(id)}/cancel`, {
        cancellation_reason_code: "others",
        cancellation_reason: "Dibatalkan oleh toko",
      });
      if (answer?.code === ALREADY_MOVING) throw new AlreadyMovingError();
      if (!succeeded(answer)) throw unreachable(answer);
    },

    async label(key, id) {
      const answer = await call(key, "GET", `${orderPath(id)}/shipping_labels?paper_size=10x15cm`);
      if (answer?.code === NO_LABEL_PLAN) return null;
      if (answer?.code === LABEL_BUSY) throw new AppError(503, MESSAGES_BITESHIP.labelBusy);
      if (answer?.code === NO_ORDER) throw new AppError(404, MESSAGES_BITESHIP.unknownOrder);
      const url = succeeded(answer)
        ? (answer.json.shipping_label as { file_url?: unknown } | undefined)?.file_url
        : undefined;
      if (typeof url !== "string" || !url) throw unreachable(answer);
      return url;
    },
  };
}
