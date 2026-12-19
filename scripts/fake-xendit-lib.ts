import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

/**
 * A local stand-in for Xendit Invoice, for e2e only: the invoice endpoints the adapter calls,
 * a hosted "pay" page, and the PAID callback in Xendit's documented shape. Any secret key is
 * accepted except `xnd_bad`. Never used by tests of the API itself (they fake `fetch`).
 */
type Invoice = {
  id: string;
  external_id: string;
  amount: number;
  status: "PENDING" | "PAID" | "EXPIRED";
  payer_email?: string;
  description?: string;
  invoice_url: string;
  /** Where the hosted page sends the buyer after paying, as Xendit does. */
  success_redirect_url?: string;
  paid_amount?: number;
  fees_paid_amount?: number;
  paid_at?: string;
};

export type FakeXenditConfig = { webhookUrl?: string; callbackToken?: string };

const html = (title: string, body: string) =>
  `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title></head><body style="font-family:system-ui;max-width:28rem;margin:3rem auto;padding:0 1rem">${body}</body></html>`;

const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => resolve(raw));
  });
}

function send(res: ServerResponse, status: number, body: unknown, type = "application/json") {
  res.writeHead(status, { "content-type": type });
  res.end(type === "application/json" ? JSON.stringify(body) : String(body));
}

function keyOf(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header?.startsWith("Basic ")) return null;
  return Buffer.from(header.slice(6), "base64").toString("utf8").replace(/:$/, "");
}

export function createFakeXendit(initial: FakeXenditConfig = {}): Server {
  const config = { ...initial };
  const invoices = new Map<string, Invoice>();

  async function pay(inv: Invoice, callback: boolean) {
    inv.status = "PAID";
    inv.paid_amount = inv.amount;
    inv.fees_paid_amount = Math.round(inv.amount * 0.02);
    inv.paid_at = new Date().toISOString();
    if (!callback || !config.webhookUrl) return "tanpa callback";
    const res = await fetch(config.webhookUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-callback-token": config.callbackToken ?? "",
      },
      body: JSON.stringify({ ...inv, payment_method: "QR_CODE", payment_channel: "QRIS" }),
    }).catch((err: Error) => ({ status: `gagal: ${err.message}` }));
    return `callback → ${res.status}`;
  }

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    const origin = `http://${req.headers.host}`;
    const path = url.pathname;

    if (req.method === "POST" && path === "/_fake/config") {
      const body = JSON.parse((await readBody(req)) || "{}");
      config.webhookUrl = body.webhook_url ?? config.webhookUrl;
      config.callbackToken = body.callback_token ?? config.callbackToken;
      return send(res, 200, { webhook_url: config.webhookUrl ?? null });
    }

    const pagePay = path.match(/^\/pay\/([\w-]+)$/);
    if (pagePay) {
      const inv = invoices.get(pagePay[1] as string);
      if (!inv)
        return send(
          res,
          404,
          html("Tidak ditemukan", "<p>Invoice tidak ditemukan</p>"),
          "text/html"
        );
      if (req.method === "POST") {
        const form = new URLSearchParams(await readBody(req));
        const note =
          inv.status === "PENDING" ? await pay(inv, form.get("callback") === "1") : inv.status;
        const back = inv.success_redirect_url
          ? `<meta http-equiv="refresh" content="2;url=${esc(inv.success_redirect_url)}"><p><a href="${esc(inv.success_redirect_url)}">Kembali ke toko</a></p>`
          : "";
        return send(
          res,
          200,
          html("Pembayaran", `<h1>Pembayaran berhasil (simulasi)</h1><p>${esc(note)}</p>${back}`),
          "text/html"
        );
      }
      return send(
        res,
        200,
        html(
          "Bayar",
          `<h1>Xendit (simulasi)</h1><p>${esc(inv.description ?? inv.external_id)}</p><p>Rp${inv.amount.toLocaleString("id-ID")}</p><p>Status: ${inv.status}</p>` +
            `<form method="post"><label><input type="checkbox" name="callback" value="1" checked> Kirim callback ke ${esc(config.webhookUrl ?? "(belum diatur)")}</label><p><button type="submit">Bayar (simulasi)</button></p></form>`
        ),
        "text/html"
      );
    }

    const key = keyOf(req);
    if (!key || key === "xnd_bad")
      return send(res, 401, { error_code: "INVALID_API_KEY", message: "API key is invalid" });

    if (req.method === "GET" && path === "/balance") return send(res, 200, { balance: 0 });

    if (req.method === "POST" && path === "/v2/invoices") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const id = randomUUID().replace(/-/g, "").slice(0, 24);
      const inv: Invoice = {
        id,
        external_id: String(body.external_id),
        amount: Number(body.amount),
        status: "PENDING",
        payer_email: body.payer_email,
        description: body.description,
        invoice_url: `${origin}/pay/${id}`,
        ...(body.success_redirect_url && {
          success_redirect_url: String(body.success_redirect_url),
        }),
      };
      invoices.set(id, inv);
      return send(res, 200, inv);
    }

    if (req.method === "GET" && path === "/v2/invoices") {
      const ext = url.searchParams.get("external_id");
      return send(
        res,
        200,
        [...invoices.values()].filter((i) => i.external_id === ext)
      );
    }

    const one = path.match(/^\/v2\/invoices\/([\w-]+)$/);
    if (req.method === "GET" && one) {
      const inv = invoices.get(one[1] as string);
      return inv ? send(res, 200, inv) : send(res, 404, { error_code: "INVOICE_NOT_FOUND_ERROR" });
    }

    const expire = path.match(/^\/invoices\/([\w-]+)\/expire!$/);
    if (req.method === "POST" && expire) {
      const inv = invoices.get(expire[1] as string);
      if (!inv) return send(res, 404, { error_code: "INVOICE_NOT_FOUND_ERROR" });
      if (inv.status === "PENDING") inv.status = "EXPIRED";
      return send(res, 200, inv);
    }

    return send(res, 404, { error_code: "NOT_FOUND" });
  });
}
