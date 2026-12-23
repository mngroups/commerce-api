import { createXendit } from "../xendit.js";

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };

/** Fake fetch: records each request, answers from `routes` (first match by "METHOD path"). */
function fakeFetch(routes: Record<string, { status?: number; json?: unknown } | Error>) {
  const calls: Call[] = [];
  const fn = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    calls.push({
      url: url.pathname + url.search,
      method,
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const hit = routes[`${method} ${url.pathname}`];
    if (!hit) return new Response("{}", { status: 404 });
    if (hit instanceof Error) throw hit;
    return new Response(JSON.stringify(hit.json ?? {}), { status: hit.status ?? 200 });
  }) as typeof fetch;
  return { fn, calls };
}

const creds = { secretKey: "xnd_development_SECRET", callbackToken: "cb-token-123" };
const payable = {
  kind: "order" as const,
  id: "11111111-1111-4111-8111-111111111111",
  number: "INV/261211/0001",
};
const invoice = (status: string) => ({
  id: "inv_1",
  external_id: payable.id,
  status,
  amount: 50000,
  invoice_url: "https://checkout-staging.xendit.co/web/inv_1",
});
const now = new Date("2026-12-11T00:00:00Z");

function create(fetchFn: typeof fetch) {
  return createXendit({ fetch: fetchFn, baseUrl: "https://xendit.test", now: () => now });
}

describe("xendit createPayment", () => {
  it("sends payment_methods for a trial invoice, and none without channels", async () => {
    const f = fakeFetch({ "POST /v2/invoices": { json: invoice("PENDING") } });
    const base = {
      credentials: creds,
      shop: { id: "s", name: "Toko Contoh", bankTransfer: null },
      payable,
      amount: 50000,
      buyer: { email: "a@x.com" },
      expiresAt: new Date(now.getTime() + 24 * 3600 * 1000),
    };
    await create(f.fn).createPayment({
      ...base,
      channels: ["card", "ewallet", "shopeepay", "qris", "va", "other"],
    });
    expect(
      (f.calls[0]?.body as { payment_methods?: unknown } | undefined)?.payment_methods
    ).toEqual(["CREDIT_CARD", "OVO", "DANA", "LINKAJA", "SHOPEEPAY", "QRIS"]);
    await create(f.fn).createPayment(base);
    expect(f.calls[1]?.body).not.toHaveProperty("payment_methods");
  });

  it("posts an invoice with external_id, integer amount, payer_email, description and invoice_duration", async () => {
    const f = fakeFetch({ "POST /v2/invoices": { json: invoice("PENDING") } });
    const p = await create(f.fn).createPayment({
      credentials: creds,
      shop: { id: "s", name: "Toko Contoh", bankTransfer: null },
      payable,
      amount: 50000,
      buyer: { email: "a@x.com" },
      expiresAt: new Date(now.getTime() + 24 * 3600 * 1000 + 400),
    });
    expect(f.calls[0]?.body).toEqual({
      external_id: payable.id,
      amount: 50000,
      currency: "IDR",
      payer_email: "a@x.com",
      description: "Toko Contoh — pesanan INV/261211/0001",
      invoice_duration: 86400,
    });
    expect(p).toEqual({
      externalRef: "inv_1",
      redirectUrl: "https://checkout-staging.xendit.co/web/inv_1",
      status: "pending",
    });
  });

  it("sends the buyer back to the given page after paying or failing", async () => {
    const f = fakeFetch({ "POST /v2/invoices": { json: invoice("PENDING") } });
    await create(f.fn).createPayment({
      credentials: creds,
      shop: { id: "s", name: "Toko Contoh", bankTransfer: null },
      payable,
      amount: 50000,
      buyer: { email: "a@x.com" },
      expiresAt: new Date(now.getTime() + 3600 * 1000),
      returnUrl: "https://contoh.omza.test/pesanan/tok",
    });
    expect(f.calls[0]?.body).toMatchObject({
      success_redirect_url: "https://contoh.omza.test/pesanan/tok",
      failure_redirect_url: "https://contoh.omza.test/pesanan/tok",
    });
  });

  it("uses a given description instead of the order's", async () => {
    const f = fakeFetch({ "POST /v2/invoices": { json: invoice("PENDING") } });
    await create(f.fn).createPayment({
      credentials: creds,
      shop: { id: "s", name: "Monexa", bankTransfer: null },
      payable: { ...payable, kind: "platform_invoice" },
      amount: 50000,
      buyer: { email: "a@x.com" },
      expiresAt: new Date(now.getTime() + 3600 * 1000),
      description: "Tagihan Omza OMZ/2612/0001 — Toko Contoh",
    });
    expect((f.calls[0]?.body as { description?: string } | undefined)?.description).toBe(
      "Tagihan Omza OMZ/2612/0001 — Toko Contoh"
    );
  });

  it("sends Basic auth built from the secret key", async () => {
    const f = fakeFetch({ "GET /balance": { json: { balance: 0 } } });
    await create(f.fn).testCredentials?.(creds);
    expect(f.calls[0]?.headers.authorization).toBe(
      `Basic ${Buffer.from("xnd_development_SECRET:").toString("base64")}`
    );
  });
});

describe("xendit findPayment", () => {
  it.each([
    ["PENDING", "pending"],
    ["PAID", "paid"],
    ["SETTLED", "paid"],
    ["EXPIRED", "expired"],
  ])("maps %s to %s", async (xs, ours) => {
    const f = fakeFetch({ "GET /v2/invoices": { json: [invoice(xs)] } });
    const found = await create(f.fn).findPayment?.(creds, payable);
    expect(f.calls[0]?.url).toBe(`/v2/invoices?external_id=${payable.id}`);
    expect(found?.status).toBe(ours);
    expect(found?.externalRef).toBe("inv_1");
  });

  it("prefers a live invoice and returns null for an empty list", async () => {
    const f = fakeFetch({ "GET /v2/invoices": { json: [invoice("EXPIRED"), invoice("PENDING")] } });
    expect((await create(f.fn).findPayment?.(creds, payable))?.status).toBe("pending");
    const empty = fakeFetch({ "GET /v2/invoices": { json: [] } });
    expect(await create(empty.fn).findPayment?.(creds, payable)).toBeNull();
  });
});

describe("xendit webhooks", () => {
  const x = create(fakeFetch({}).fn);
  it("verifyWebhook accepts the account's token and rejects a wrong, missing or array header", () => {
    expect(x.verifyWebhook?.({ "x-callback-token": "cb-token-123" }, creds, {})).toBe(true);
    expect(x.verifyWebhook?.({ "x-callback-token": "cb-token-124" }, creds, {})).toBe(false);
    expect(x.verifyWebhook?.({ "x-callback-token": "short" }, creds, {})).toBe(false);
    expect(x.verifyWebhook?.({}, creds, {})).toBe(false);
    expect(x.verifyWebhook?.({ "x-callback-token": ["cb-token-123"] }, creds, {})).toBe(false);
  });

  it("parseWebhook maps a PAID invoice callback to a paid event with amount and fee", () => {
    expect(
      x.parseWebhook?.({ ...invoice("PAID"), paid_amount: 50000, fees_paid_amount: 4440 })
    ).toEqual({
      payableId: payable.id,
      externalRef: "inv_1",
      status: "paid",
      amount: 50000,
      fee: 4440,
      channel: "other",
    });
    expect(
      x.parseWebhook?.({
        ...invoice("PAID"),
        paid_amount: 50000,
        fees: [
          { type: "x", value: 1000 },
          { type: "y", value: 500 },
        ],
      })?.fee
    ).toBeUndefined(); // fees[] are extra charges on the payer, not Xendit's fee
    expect(x.parseWebhook?.({ ...invoice("EXPIRED") })).toMatchObject({
      status: "expired",
      fee: undefined,
    });
  });

  it("parseWebhook carries the channel of a paid invoice", () => {
    const event = x.parseWebhook?.({
      ...invoice("PAID"),
      paid_amount: 50000,
      payment_method: "EWALLET",
      payment_channel: "SHOPEEPAY",
    });
    expect(event?.channel).toBe("shopeepay");
  });

  it("parseWebhook returns null for a body without external_id or an unknown status", () => {
    expect(x.parseWebhook?.({ id: "inv_1", status: "PAID" })).toBeNull();
    expect(x.parseWebhook?.({ ...invoice("PENDING") })).toBeNull();
    expect(x.parseWebhook?.("nope")).toBeNull();
  });
});

describe("xendit errors", () => {
  it("testCredentials passes on 200 and throws the 422 copy on 401", async () => {
    await expect(
      create(fakeFetch({ "GET /balance": { json: {} } }).fn).testCredentials?.(creds)
    ).resolves.toBeUndefined();
    await expect(
      create(fakeFetch({ "GET /balance": { status: 401 } }).fn).testCredentials?.(creds)
    ).rejects.toMatchObject({ code: 422, message: "Kunci API Xendit tidak valid" });
  });

  it("a 500 or a network error throws the 502 copy without the key in the message", async () => {
    for (const route of [{ status: 500 }, new Error(`boom ${creds.secretKey}`)]) {
      const err = await create(fakeFetch({ "GET /v2/invoices/inv_1": route }).fn)
        .fetchStatus?.(creds, "inv_1")
        .catch((e: Error & { code?: number }) => e);
      expect(err).toMatchObject({
        code: 502,
        message: "Gagal menghubungi Xendit, coba lagi",
      });
      expect(JSON.stringify(err)).not.toContain(creds.secretKey);
    }
  });

  it("a timeout throws the 502 copy", async () => {
    const hang = (async (_u: unknown, init: RequestInit = {}) =>
      new Promise((_r, reject) =>
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason))
      )) as typeof fetch;
    const x = createXendit({ fetch: hang, baseUrl: "https://xendit.test", timeoutMs: 20 });
    await expect(x.fetchStatus?.(creds, "inv_1")).rejects.toMatchObject({ code: 502 });
  });
});

describe("xendit status and expiry", () => {
  it("fetchStatus maps a paid invoice to a paid event", async () => {
    const f = fakeFetch({
      "GET /v2/invoices/inv_1": { json: { ...invoice("PAID"), paid_amount: 50000 } },
    });
    expect(await create(f.fn).fetchStatus?.(creds, "inv_1")).toMatchObject({
      payableId: payable.id,
      status: "paid",
      amount: 50000,
    });
  });

  it("fetchStatus answers null while the invoice is still pending", async () => {
    const f = fakeFetch({ "GET /v2/invoices/inv_1": { json: invoice("PENDING") } });
    expect(await create(f.fn).fetchStatus?.(creds, "inv_1")).toBeNull();
  });

  it("expirePayment posts to /invoices/:id/expire!", async () => {
    const f = fakeFetch({ "POST /invoices/inv_1/expire!": { json: invoice("EXPIRED") } });
    await create(f.fn).expirePayment?.(creds, "inv_1");
    expect(f.calls[0]).toMatchObject({ method: "POST", url: "/invoices/inv_1/expire!" });
  });
});
