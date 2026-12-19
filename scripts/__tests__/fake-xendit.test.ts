import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createFakeXendit } from "../fake-xendit-lib.js";

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
    )
  );
const auth = (key: string) => ({
  authorization: `Basic ${Buffer.from(`${key}:`).toString("base64")}`,
  "content-type": "application/json",
});

type Inv = { id: string; invoice_url: string; status: string; [k: string]: unknown };
/** Typed JSON of a response. */
const body = async <T = Inv>(r: Response | Promise<Response>) => (await (await r).json()) as T;

let fake: Server;
let base: string;
let hooks: { token: unknown; body: Record<string, unknown> }[];
let receiver: Server;
let hookUrl: string;

beforeEach(async () => {
  hooks = [];
  receiver = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      hooks.push({ token: req.headers["x-callback-token"], body: JSON.parse(raw) });
      res.end("{}");
    });
  });
  hookUrl = `${await listen(receiver)}/hook`;
  fake = createFakeXendit({ webhookUrl: hookUrl, callbackToken: "cb-tok" });
  base = await listen(fake);
});
afterEach(() => {
  fake.close();
  receiver.close();
});

describe("fake xendit", () => {
  it("creates an invoice and finds it by external_id", async () => {
    const created = await fetch(`${base}/v2/invoices`, {
      method: "POST",
      headers: auth("xnd_dev"),
      body: JSON.stringify({ external_id: "order-1", amount: 50000, payer_email: "a@x.com" }),
    });
    expect(created.status).toBe(200);
    const inv = await body(created);
    expect(inv).toMatchObject({ external_id: "order-1", amount: 50000, status: "PENDING" });
    expect(inv.invoice_url).toBe(`${base}/pay/${inv.id}`);
    const list = await body<Inv[]>(
      fetch(`${base}/v2/invoices?external_id=order-1`, { headers: auth("xnd_dev") })
    );
    expect(list.map((i: { id: string }) => i.id)).toEqual([inv.id]);
  });

  it("after paying, links back to the invoice's success_redirect_url", async () => {
    const inv = await body(
      fetch(`${base}/v2/invoices`, {
        method: "POST",
        headers: auth("xnd_dev"),
        body: JSON.stringify({
          external_id: "order-9",
          amount: 1000,
          success_redirect_url: "https://toko.test/pesanan/t?a=1&b=2",
        }),
      })
    );
    const page = await fetch(`${base}/pay/${inv.id}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "",
    });
    const html = await page.text();
    expect(html).toContain('href="https://toko.test/pesanan/t?a=1&amp;b=2"');
    expect(html).toContain('http-equiv="refresh"');
  });

  it("rejects the bad key and a missing key", async () => {
    expect((await fetch(`${base}/balance`, { headers: auth("xnd_bad") })).status).toBe(401);
    expect((await fetch(`${base}/balance`)).status).toBe(401);
    expect((await fetch(`${base}/balance`, { headers: auth("xnd_dev") })).status).toBe(200);
  });

  it("paying posts a PAID callback with the token, and can skip it", async () => {
    const inv = await body(
      fetch(`${base}/v2/invoices`, {
        method: "POST",
        headers: auth("xnd_dev"),
        body: JSON.stringify({ external_id: "order-2", amount: 50000 }),
      })
    );
    expect((await fetch(inv.invoice_url)).status).toBe(200);
    const paid = await fetch(`${base}/pay/${inv.id}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "callback=1",
    });
    expect(paid.status).toBe(200);
    expect(hooks).toHaveLength(1);
    expect(hooks[0]).toMatchObject({
      token: "cb-tok",
      body: { id: inv.id, external_id: "order-2", status: "PAID", paid_amount: 50000 },
    });
    expect(hooks[0]?.body.fees_paid_amount).toEqual(expect.any(Number));
    const got = await body(fetch(`${base}/v2/invoices/${inv.id}`, { headers: auth("x") }));
    expect(got.status).toBe("PAID");

    const second = await body(
      fetch(`${base}/v2/invoices`, {
        method: "POST",
        headers: auth("xnd_dev"),
        body: JSON.stringify({ external_id: "order-3", amount: 1000 }),
      })
    );
    await fetch(`${base}/pay/${second.id}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "",
    });
    expect(hooks).toHaveLength(1);
  });

  it("expires an invoice and takes new callback config", async () => {
    const inv = await body(
      fetch(`${base}/v2/invoices`, {
        method: "POST",
        headers: auth("xnd_dev"),
        body: JSON.stringify({ external_id: "order-4", amount: 1000 }),
      })
    );
    const exp = await fetch(`${base}/invoices/${inv.id}/expire!`, {
      method: "POST",
      headers: auth("xnd_dev"),
    });
    expect((await body(exp)).status).toBe("EXPIRED");
    const cfg = await fetch(`${base}/_fake/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ webhook_url: hookUrl, callback_token: "new-tok" }),
    });
    expect(cfg.status).toBe(200);
  });
});
