import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A local stand-in for Biteship, for tests and local runs: the endpoints the adapter calls, in
 * Biteship's documented shapes, plus `/_fake/*` to move a parcel along and send the webhook.
 * Any key is accepted except one ending in `bad`.
 */
export type FakeRate = {
  courier_code: string;
  courier_name: string;
  courier_service_code: string;
  courier_service_name: string;
  shipping_fee: number;
  shipping_fee_discount: number;
  shipping_fee_surcharge: number;
  cash_on_delivery_fee: number;
  available_for_cash_on_delivery: boolean;
  available_collection_method: string[];
  shipment_duration_range: string;
  shipment_duration_unit: string;
};

type Parcel = {
  id: string;
  reference_id: string;
  status: string;
  price: number;
  waybill_id: string;
  cod: { amount: number; fee: number } | null;
  company: string;
  type: string;
};

/** `timeout` drops the connection; a booking is still made first, as in real life. */
export type FakeFailure =
  | "timeout"
  | "garbage"
  | "server"
  | "balance"
  | "limit"
  | "unavailable"
  | "courierOff"
  | "refused"
  | "noLabelPlan"
  | "labelBusy";
export type FakeRequest = { method: string; path: string; key: string; body: unknown };

const FAILURES: Record<Exclude<FakeFailure, "timeout" | "garbage">, [number, number]> = {
  server: [500, 50000000],
  balance: [402, 40200000],
  limit: [422, 42200000],
  unavailable: [400, 40001010],
  courierOff: [400, 40002070],
  refused: [400, 40001234],
  noLabelPlan: [422, 42200002],
  labelBusy: [503, 50300000],
};

const rate = (over: Partial<FakeRate>): FakeRate => ({
  courier_code: "jne",
  courier_name: "JNE",
  courier_service_code: "reg",
  courier_service_name: "Reguler",
  shipping_fee: 20000,
  shipping_fee_discount: 2000,
  shipping_fee_surcharge: 500,
  cash_on_delivery_fee: 4000,
  available_for_cash_on_delivery: true,
  available_collection_method: ["pickup"],
  shipment_duration_range: "1 - 2",
  shipment_duration_unit: "days",
  ...over,
});

export const FAKE_RATES: FakeRate[] = [
  rate({}),
  rate({
    courier_code: "sicepat",
    courier_name: "SiCepat",
    shipping_fee: 15000,
    shipping_fee_discount: 0,
    shipping_fee_surcharge: 0,
    available_for_cash_on_delivery: false,
    cash_on_delivery_fee: 0,
    shipment_duration_range: "2 - 3",
  }),
];

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => resolve(raw));
  });

const view = (p: Parcel) => ({
  success: true,
  object: "order",
  id: p.id,
  reference_id: p.reference_id,
  status: p.status,
  price: p.price,
  courier: {
    company: p.company,
    type: p.type,
    waybill_id: p.waybill_id,
    link: `https://track.biteship.test/${p.id}`,
  },
  destination: { cash_on_delivery: p.cod },
});

export async function startFakeBiteship(port = 0) {
  const parcels = new Map<string, Parcel>();
  const requests: FakeRequest[] = [];
  const webhook: { url?: string; secret?: string } = {};
  let rates = FAKE_RATES;
  let failures: FakeFailure[] = [];
  /** Runs while a call is being answered, e.g. to prove no transaction is open. */
  let during: (() => Promise<unknown>) | null = null;

  function send(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }
  const refuse = (res: ServerResponse, status: number, code: number, details?: unknown) =>
    send(res, status, { success: false, error: `fake ${code}`, code, details });
  const find = (id: string) => {
    const parcel = parcels.get(id);
    if (!parcel) throw new Error(`fake biteship: no order ${id}`);
    return parcel;
  };

  function book(body: Record<string, unknown>): Parcel | null {
    const reference = String(body.reference_id);
    // As the sandbox does it (2026-12-17): a cancelled order frees its reference.
    const before = [...parcels.values()].find(
      (p) => p.reference_id === reference && p.status !== "cancelled"
    );
    if (before) return null;
    const priced = rates.find(
      (r) => r.courier_code === body.courier_company && r.courier_service_code === body.courier_type
    );
    const amount = Number(body.destination_cash_on_delivery ?? 0);
    const parcel: Parcel = {
      id: randomUUID().replaceAll("-", "").slice(0, 24),
      reference_id: reference,
      status: "confirmed",
      // As the sandbox answers: a COD parcel's price includes the COD fee.
      price:
        (priced
          ? priced.shipping_fee - priced.shipping_fee_discount + priced.shipping_fee_surcharge
          : 10000) + (amount > 0 ? (priced?.cash_on_delivery_fee ?? 0) : 0),
      waybill_id: `WYB-${parcels.size + 1}`,
      cod: amount > 0 ? { amount, fee: priced?.cash_on_delivery_fee ?? 0 } : null,
      company: String(body.courier_company),
      type: String(body.courier_type),
    };
    parcels.set(parcel.id, parcel);
    return parcel;
  }

  async function notify(parcel: Parcel): Promise<string> {
    if (!webhook.url) return "no webhook set";
    const res = await fetch(webhook.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-omza-webhook-secret": webhook.secret ?? "",
      },
      body: JSON.stringify({ event: "order.status", order_id: parcel.id, status: parcel.status }),
    });
    return `webhook ${res.status}`;
  }

  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://fake").pathname;
    const raw = await readBody(req);
    const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;

    if (path === "/_fake/config") {
      Object.assign(webhook, body);
      return send(res, 200, { webhook_url: webhook.url ?? null });
    }
    if (path === "/_fake/status") {
      const parcel = body.id ? parcels.get(String(body.id)) : [...parcels.values()].at(-1);
      if (!parcel) return send(res, 404, { error: "no order" });
      parcel.status = String(body.status);
      if (typeof body.price === "number") parcel.price = body.price;
      return send(res, 200, { id: parcel.id, result: await notify(parcel) });
    }

    const key = req.headers.authorization ?? "";
    requests.push({ method: req.method ?? "", path, key, body });
    await during?.();
    if (!key || key.endsWith("bad")) return refuse(res, 401, 40101001);

    const failure = failures.shift();
    if (failure === "timeout") {
      if (path === "/v1/orders" && req.method === "POST") book(body);
      return req.socket.destroy();
    }
    if (failure === "garbage") return res.writeHead(200).end("<html>");
    if (failure) return refuse(res, ...FAILURES[failure]);

    if (path === "/v1/couriers") return send(res, 200, { success: true, couriers: [] });
    if (path === "/v1/rates/couriers") {
      const asked = String(body.couriers).split(",");
      const pricing = rates.filter((r) => asked.includes(r.courier_code));
      return pricing.length
        ? send(res, 200, { success: true, pricing })
        : refuse(res, 400, 40001010);
    }
    if (path === "/v1/orders" && req.method === "POST") {
      const result = book(body);
      return result ? send(res, 200, view(result)) : refuse(res, 400, 40002060);
    }
    const labelOf = path.match(/^\/v1\/orders\/([\w-]+)\/shipping_labels$/);
    if (labelOf) {
      if (!parcels.has(labelOf[1] as string)) return refuse(res, 400, 40002057);
      return send(res, 200, {
        success: true,
        shipping_label: { order_id: labelOf[1], file_url: `https://label.test/${labelOf[1]}.pdf` },
      });
    }
    const one = path.match(/^\/v1\/orders\/([\w-]+)(\/cancel)?$/);
    const parcel = one ? parcels.get(one[1] as string) : undefined;
    if (!one || !parcel) return refuse(res, 404, 40002057);
    if (one[2]) {
      if (!["confirmed", "scheduled", "allocated", "picking_up"].includes(parcel.status))
        return refuse(res, 400, 40002053);
      parcel.status = "cancelled";
    }
    return send(res, 200, view(parcel));
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    parcels,
    setRates: (next: Partial<FakeRate>[]) => {
      rates = next.map(rate);
    },
    setStatus: (id: string, status: string) => {
      find(id).status = status;
    },
    setPrice: (id: string, price: number) => {
      find(id).price = price;
    },
    failNext: (...how: FakeFailure[]) => {
      failures = how;
    },
    whileAnswering: (fn: (() => Promise<unknown>) | null) => {
      during = fn;
    },
    /** Back to the start, so one server can serve a whole test file. */
    reset: () => {
      parcels.clear();
      requests.length = 0;
      rates = FAKE_RATES;
      failures = [];
      during = null;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export type FakeBiteship = Awaited<ReturnType<typeof startFakeBiteship>>;
