import { createHash } from "node:crypto";
import { createMidtrans, MESSAGES_MIDTRANS } from "../midtrans.js";

type Call = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
};

/** Fake fetch: records each request, answers from `routes` (first match by "METHOD host+path"). */
function fakeFetch(routes: Record<string, { status?: number; json?: unknown } | Error>) {
  const calls: Call[] = [];
  const fn = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    calls.push({
      url: url.origin + url.pathname,
      method,
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const key = `${method} ${url.origin}${url.pathname}`;
    const hit = routes[key] ?? routes[`${method} *`];
    if (!hit) return new Response("{}", { status: 404 });
    if (hit instanceof Error) throw hit;
    return new Response(JSON.stringify(hit.json ?? {}), {
      status: hit.status ?? 200,
    });
  }) as typeof fetch;
  return { fn, calls };
}

const sandbox = { secretKey: "SB-Mid-server-KEY", callbackToken: "" };
const live = { secretKey: "Mid-server-KEY", callbackToken: "" };
const payable = {
  kind: "order" as const,
  id: "11111111-1111-4111-8111-111111111111",
  number: "INV/261219/0001",
};
const now = new Date("2026-12-19T03:00:00Z");
const orderId = `${payable.id}-${now.getTime().toString(36)}`;
const SNAP_SB = "https://app.sandbox.midtrans.com/snap/v1/transactions";
const API_SB = "https://api.sandbox.midtrans.com/v2";

const create = (fetchFn: typeof fetch, baseUrl?: string) =>
  createMidtrans({ fetch: fetchFn, now: () => now, baseUrl });

const input = (over: Record<string, unknown> = {}) => ({
  credentials: sandbox,
  shop: { id: "s", name: "Toko Contoh", bankTransfer: null },
  payable,
  amount: 50000.4,
  buyer: { email: "a@x.com" },
  expiresAt: new Date(now.getTime() + 24 * 3600 * 1000),
  ...over,
});

const signed = (n: Record<string, string>, key = sandbox.secretKey) => ({
  ...n,
  signature_key: createHash("sha512")
    .update(`${n.order_id}${n.status_code}${n.gross_amount}${key}`)
    .digest("hex"),
});

describe("midtrans createPayment", () => {
  it("sends enabled_payments only when channels are given, dropping unmapped ones", async () => {
    const ok = {
      status: 201,
      json: { redirect_url: "https://app.sandbox.midtrans.com/snap/v4/t" },
    };
    const f = fakeFetch({ [`POST ${SNAP_SB}`]: ok });
    await create(f.fn).createPayment(
      input({
        channels: ["card", "gopay", "shopeepay", "qris", "va", "ewallet", "other"],
      })
    );
    expect(
      (f.calls[0]?.body as { enabled_payments?: unknown } | undefined)?.enabled_payments
    ).toEqual(["credit_card", "gopay", "shopeepay", "other_qris"]);
    await create(f.fn).createPayment(input());
    expect(f.calls[1]?.body).not.toHaveProperty("enabled_payments");
  });

  it("creates a Snap transaction with its own order_id, item, buyer, expiry and finish URL", async () => {
    const f = fakeFetch({
      [`POST ${SNAP_SB}`]: {
        status: 201,
        json: {
          token: "tok",
          redirect_url: "https://app.sandbox.midtrans.com/snap/v4/tok",
        },
      },
    });
    const p = await create(f.fn).createPayment(
      input({ returnUrl: "https://contoh.omza.test/pesanan/abc" })
    );
    expect(f.calls[0]?.headers.authorization).toBe(
      `Basic ${Buffer.from("SB-Mid-server-KEY:").toString("base64")}`
    );
    expect(f.calls[0]?.body).toEqual({
      transaction_details: { order_id: orderId, gross_amount: 50000 },
      item_details: [
        {
          id: payable.number,
          price: 50000,
          quantity: 1,
          name: "Toko Contoh — pesanan INV/261219/0001",
        },
      ],
      customer_details: { email: "a@x.com" },
      expiry: {
        start_time: "2026-12-19 10:00:00 +0700",
        unit: "minute",
        duration: 1440,
      },
      page_expiry: { unit: "minute", duration: 1440 },
      callbacks: { finish: "https://contoh.omza.test/pesanan/abc" },
    });
    expect(p).toEqual({
      externalRef: orderId,
      redirectUrl: "https://app.sandbox.midtrans.com/snap/v4/tok",
      status: "pending",
      expiresAt: new Date(now.getTime() + 1440 * 60_000),
    });
  });

  it("goes to the production host for a live key, and leaves out empty buyer and finish URL", async () => {
    const f = fakeFetch({
      "POST https://app.midtrans.com/snap/v1/transactions": {
        status: 201,
        json: { redirect_url: "https://app.midtrans.com/snap/v4/tok" },
      },
    });
    await create(f.fn).createPayment(
      input({
        credentials: live,
        buyer: { email: "" },
        description: "x".repeat(80),
      })
    );
    const body = f.calls[0]?.body as Record<string, unknown>;
    expect(body.customer_details).toBeUndefined();
    expect(body.callbacks).toBeUndefined();
    expect((body.item_details as { name: string }[])[0]?.name).toHaveLength(50);
  });

  it("caps the expiry at 7 days and keeps at least 5 minutes", async () => {
    const f = fakeFetch({
      "POST *": { status: 201, json: { redirect_url: "https://x" } },
    });
    const far = await create(f.fn).createPayment(
      input({ expiresAt: new Date(now.getTime() + 44 * 24 * 3600 * 1000) })
    );
    type Body = { expiry: { duration: number } };
    const duration = (i: number) =>
      (f.calls[i]?.body as Body | undefined)?.expiry ?? { duration: 0 };
    expect(duration(0).duration).toBe(10080);
    expect(far.expiresAt).toEqual(new Date(now.getTime() + 7 * 24 * 3600 * 1000));
    await create(f.fn).createPayment(input({ expiresAt: now }));
    expect(duration(1).duration).toBe(5);
  });

  it("uses one origin for Snap and the Core API when a base URL is set", async () => {
    const f = fakeFetch({
      "POST *": { status: 201, json: { redirect_url: "https://x" } },
    });
    await create(f.fn, "http://fake.test").createPayment(input());
    expect(f.calls[0]?.url).toBe("http://fake.test/snap/v1/transactions");
  });

  it("fails without keys, on an error answer, without a link, and when unreachable", async () => {
    const m = create(fakeFetch({ "POST *": { status: 201, json: {} } }).fn);
    await expect(m.createPayment(input({ credentials: null }))).rejects.toMatchObject({
      code: 502,
    });
    await expect(m.createPayment(input())).rejects.toMatchObject({
      message: MESSAGES_MIDTRANS.unreachable,
    });
    const bad = create(
      fakeFetch({ "POST *": { status: 400, json: { error_messages: ["x"] } } }).fn
    );
    await expect(bad.createPayment(input())).rejects.toMatchObject({
      code: 502,
    });
    const down = create(fakeFetch({ "POST *": new Error("ECONNRESET") }).fn);
    await expect(down.createPayment(input())).rejects.toMatchObject({
      code: 502,
    });
  });
});

describe("midtrans fetchStatus", () => {
  const status = (json: unknown, httpStatus = 200) =>
    create(
      fakeFetch({
        [`GET ${API_SB}/${orderId}/status`]: { status: httpStatus, json },
      }).fn
    );

  it("reads a settled transaction as paid", async () => {
    const event = await status({
      order_id: orderId,
      status_code: "200",
      gross_amount: "50000.00",
      transaction_status: "settlement",
    }).fetchStatus?.(sandbox, orderId);
    expect(event).toEqual({
      payableId: payable.id,
      externalRef: orderId,
      status: "paid",
      amount: 50000,
      channel: "other",
    });
  });

  it("carries the channel of a paid transaction", async () => {
    const event = await status({
      order_id: orderId,
      status_code: "200",
      gross_amount: "50000.00",
      transaction_status: "settlement",
      payment_type: "qris",
    }).fetchStatus?.(sandbox, orderId);
    expect(event?.channel).toBe("qris");
  });

  it("is null while pending or unknown to Midtrans, and fails on an error", async () => {
    const pending = {
      order_id: orderId,
      gross_amount: "1.00",
      transaction_status: "pending",
    };
    expect(await status(pending).fetchStatus?.(sandbox, orderId)).toBeNull();
    expect(await status({ status_code: "404" }).fetchStatus?.(sandbox, orderId)).toBeNull();
    expect(await status({}, 404).fetchStatus?.(sandbox, orderId)).toBeNull();
    await expect(status({}, 500).fetchStatus?.(sandbox, orderId)).rejects.toMatchObject({
      code: 502,
    });
  });
});

describe("midtrans expirePayment", () => {
  const expire = (json: unknown, httpStatus = 200) =>
    create(
      fakeFetch({
        [`POST ${API_SB}/${orderId}/expire`]: { status: httpStatus, json },
      }).fn
    );

  it("accepts expired (407) and not-yet-opened (404) payments, and fails otherwise", async () => {
    await expect(expire({ status_code: "407" }).expirePayment?.(sandbox, orderId)).resolves.toBe(
      undefined
    );
    await expect(expire({ status_code: "404" }).expirePayment?.(sandbox, orderId)).resolves.toBe(
      undefined
    );
    await expect(expire({}, 404).expirePayment?.(sandbox, orderId)).resolves.toBe(undefined);
    await expect(
      expire({ status_code: "412" }).expirePayment?.(sandbox, orderId)
    ).rejects.toMatchObject({ code: 502 });
  });
});

describe("midtrans notifications", () => {
  const m = create(fakeFetch({}).fn);
  const base = {
    order_id: orderId,
    status_code: "200",
    gross_amount: "50000.00",
    transaction_status: "settlement",
  };

  it("verifies the signature with the account's Signature Secret Key (Midtrans since 2026-10-28)", () => {
    const keys = {
      secretKey: "SB-Mid-server-KEY",
      callbackToken: "sig-secret-1",
    };
    expect(m.verifyWebhook?.({}, keys, signed(base, "sig-secret-1"))).toBe(true);
    expect(m.verifyWebhook?.({}, keys, signed(base, "SB-Mid-server-KEY"))).toBe(false);
  });

  it("falls back to the server key for an account connected without a Signature Secret Key", () => {
    expect(m.verifyWebhook?.({}, sandbox, signed(base))).toBe(true);
    expect(m.verifyWebhook?.({}, sandbox, signed(base, "SB-Mid-server-OTHER"))).toBe(false);
    expect(m.verifyWebhook?.({}, sandbox, { ...signed(base), gross_amount: "1.00" })).toBe(false);
    expect(
      m.verifyWebhook?.({}, sandbox, {
        ...signed(base),
        signature_key: "short",
      })
    ).toBe(false);
    expect(m.verifyWebhook?.({}, sandbox, base)).toBe(false);
    expect(m.verifyWebhook?.({}, sandbox, null)).toBe(false);
  });

  it("maps transaction statuses to paid, expired and failed", () => {
    const of = (over: Record<string, unknown>) => m.parseWebhook?.({ ...base, ...over })?.status;
    expect(of({})).toBe("paid");
    expect(of({ transaction_status: "capture", fraud_status: "accept" })).toBe("paid");
    expect(of({ transaction_status: "capture", fraud_status: "challenge" })).toBeUndefined();
    expect(of({ transaction_status: "expire" })).toBe("expired");
    for (const s of ["deny", "cancel", "failure"])
      expect(of({ transaction_status: s })).toBe("failed");
    expect(of({ transaction_status: "pending" })).toBeUndefined();
  });

  it("ignores bodies that are not one of our payments", () => {
    expect(m.parseWebhook?.(null)).toBeNull();
    expect(m.parseWebhook?.({ ...base, order_id: "short" })).toBeNull();
    expect(m.parseWebhook?.({ ...base, gross_amount: "abc" })).toBeNull();
  });
});

describe("midtrans testCredentials", () => {
  const check = (answer: { status?: number; json?: unknown } | Error) =>
    create(fakeFetch({ "GET *": answer }).fn).testCredentials?.(sandbox);

  it("accepts a key that gets 'not found', rejects a wrong key and reports an outage", async () => {
    await expect(check({ json: { status_code: "404" } })).resolves.toBe(undefined);
    await expect(check({ status: 401, json: { status_code: "401" } })).rejects.toMatchObject({
      code: 422,
      message: MESSAGES_MIDTRANS.badKey,
    });
    await expect(check({ json: { status_code: "401" } })).rejects.toMatchObject({
      code: 422,
    });
    await expect(check({ status: 500 })).rejects.toMatchObject({ code: 502 });
    await expect(check(new Error("down"))).rejects.toMatchObject({ code: 502 });
  });
});

describe("midtrans refund", () => {
  const REFUND = `${API_SB}/ord-abc/refund`;
  const STATUS = `${API_SB}/ord-abc/status`;
  const p = {
    externalRef: "ord-abc",
    refundId: "r-1",
    amount: 125000,
    reason: "Tidak dikirim",
  };
  const run = (routes: Parameters<typeof fakeFetch>[0]) => {
    const f = fakeFetch(routes);
    return { f, go: () => create(f.fn).refund!(sandbox, p) };
  };

  it("refunds with refund_key = our refund id", async () => {
    const { f, go } = run({
      [`POST ${REFUND}`]: {
        json: {
          status_code: "200",
          transaction_status: "refund",
          refund_key: "r-1",
        },
      },
    });
    expect(await go()).toEqual({ status: "succeeded", gatewayRef: "r-1" });
    expect(f.calls[0]?.url).toBe(REFUND);
    expect(f.calls[0]?.body).toEqual({
      refund_key: "r-1",
      amount: 125000,
      reason: "Tidak dikirim",
    });
  });

  it("maps 412 to not_refundable", async () => {
    const { go } = run({
      [`POST ${REFUND}`]: { json: { status_code: "412", status_message: "x" } },
      [`GET ${STATUS}`]: { json: { status_code: "200", transaction_status: "settlement" } },
    });
    expect(await go()).toEqual({
      status: "refused",
      reason: "not_refundable",
      providerCode: "412",
    });
  });

  it("412 on a transaction still in capture is retry-later (502), not a refusal", async () => {
    const { go } = run({
      [`POST ${REFUND}`]: { json: { status_code: "412", status_message: "x" } },
      [`GET ${STATUS}`]: { json: { status_code: "200", transaction_status: "capture" } },
    });
    await expect(go()).rejects.toMatchObject({ code: 502 });
  });

  it("412 whose status lookup fails (5xx, 404 or network) is retry-later, not a refusal", async () => {
    const post = { json: { status_code: "412", status_message: "x" } };
    for (const lookup of [{ status: 503 }, { status: 404 }, new Error("down")]) {
      const { go } = run({ [`POST ${REFUND}`]: post, [`GET ${STATUS}`]: lookup });
      await expect(go()).rejects.toMatchObject({ code: 502 });
    }
  });

  it("412 on a settled transaction stays not_refundable", async () => {
    const { go } = run({
      [`POST ${REFUND}`]: { json: { status_code: "412", status_message: "x" } },
      [`GET ${STATUS}`]: { json: { status_code: "200", transaction_status: "settlement" } },
    });
    expect(await go()).toMatchObject({ status: "refused", reason: "not_refundable" });
  });

  it("maps 414 to balance only when the message mentions funds or balance", async () => {
    const funds = run({
      [`POST ${REFUND}`]: {
        json: {
          status_code: "414",
          status_message: "Refund rejected due to merchant Insufficient Funds",
        },
      },
    });
    expect(await funds.go()).toMatchObject({
      status: "refused",
      reason: "balance",
    });
    const bal = run({
      [`POST ${REFUND}`]: {
        json: { status_code: "414", status_message: "Low BALANCE" },
      },
    });
    expect(await bal.go()).toMatchObject({ reason: "balance" });
    const amount = run({
      [`POST ${REFUND}`]: {
        json: { status_code: "414", status_message: "Invalid amount" },
      },
    });
    expect(await amount.go()).toEqual({
      status: "refused",
      reason: "other",
      providerCode: "414",
    });
  });

  it("on 406 duplicate asks the status: full refund succeeded, otherwise pending", async () => {
    const full = run({
      [`POST ${REFUND}`]: { json: { status_code: "406" } },
      [`GET ${STATUS}`]: {
        json: { status_code: "200", refund_amount: "125000.00" },
      },
    });
    expect(await full.go()).toEqual({ status: "succeeded", gatewayRef: "r-1" });
    const part = run({
      [`POST ${REFUND}`]: { json: { status_code: "406" } },
      [`GET ${STATUS}`]: {
        json: { status_code: "200", refund_amount: "0.00" },
      },
    });
    expect(await part.go()).toEqual({ status: "pending", gatewayRef: "r-1" });
    const none = run({
      [`POST ${REFUND}`]: { json: { status_code: "406" } },
      [`GET ${STATUS}`]: { json: { status_code: "200" } },
    });
    expect(await none.go()).toEqual({ status: "pending", gatewayRef: "r-1" });
  });

  it("throws 502 when the duplicate status lookup fails", async () => {
    const { go } = run({
      [`POST ${REFUND}`]: { json: { status_code: "406" } },
      [`GET ${STATUS}`]: { status: 500 },
    });
    await expect(go()).rejects.toMatchObject({ code: 502 });
  });

  it("maps 401 and other 4xx to refused/other, also by HTTP status", async () => {
    const a = run({ [`POST ${REFUND}`]: { status: 401, json: {} } });
    expect(await a.go()).toEqual({
      status: "refused",
      reason: "other",
      providerCode: "401",
    });
    const b = run({ [`POST ${REFUND}`]: { json: { status_code: "418" } } });
    expect(await b.go()).toMatchObject({
      reason: "other",
      providerCode: "418",
    });
  });

  it("throws 502 unless the refund status is confirmed", async () => {
    const shapes: [number, unknown][] = [
      [200, { status_code: "201", transaction_status: "refund" }],
      [200, { status_code: "200" }],
      [200, { status_code: "200", transaction_status: "settlement" }],
      [500, { status_code: "200", transaction_status: "refund" }],
    ];
    for (const [status, json] of shapes)
      await expect(run({ [`POST ${REFUND}`]: { status, json } }).go()).rejects.toMatchObject({
        code: 502,
      });
  });

  it("accepts partial_refund as succeeded", async () => {
    const { go } = run({
      [`POST ${REFUND}`]: { json: { status_code: "200", transaction_status: "partial_refund" } },
    });
    expect(await go()).toEqual({ status: "succeeded", gatewayRef: "r-1" });
  });

  it("throws 502 on 5xx, network error, or an unreadable body", async () => {
    await expect(run({ [`POST ${REFUND}`]: { status: 503 } }).go()).rejects.toMatchObject({
      code: 502,
    });
    await expect(
      run({ [`POST ${REFUND}`]: { json: { status_code: "500" } } }).go()
    ).rejects.toMatchObject({ code: 502 });
    await expect(run({ [`POST ${REFUND}`]: new Error("boom") }).go()).rejects.toMatchObject({
      code: 502,
    });
    await expect(run({ [`POST ${REFUND}`]: { json: { hello: 1 } } }).go()).rejects.toMatchObject({
      code: 502,
    });
  });

  it("never puts the server key in an error", async () => {
    const err = await run({ [`POST ${REFUND}`]: new Error(sandbox.secretKey) })
      .go()
      .catch((e: Error) => e);
    expect((err as Error).message).not.toContain(sandbox.secretKey);
  });
});
