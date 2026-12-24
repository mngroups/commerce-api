import { createHmac } from "node:crypto";
import {
  createMetaMarketing,
  META_GRAPH_VERSION,
  MetaApiError,
  MetaTokenError,
} from "../meta-marketing.js";

const TOKEN = "secret-token-value-123456";
const SECRET = "app-secret-xyz";
type Call = { url: string; init: RequestInit | undefined };

function seqFetch(replies: Array<{ status?: number; json: unknown }>) {
  const calls: Call[] = [];
  let i = 0;
  const fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const r = replies[Math.min(i++, replies.length - 1)] as { status?: number; json: unknown };
    return new Response(JSON.stringify(r.json), {
      status: r.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const make = (f: typeof globalThis.fetch) =>
  createMetaMarketing({ appId: "app1", appSecret: SECRET, fetch: f });
const proof = createHmac("sha256", SECRET).update(TOKEN).digest("hex");

describe("Meta Marketing API client", () => {
  it("builds the authorize url with scope and encoded state", () => {
    const url = new URL(make(seqFetch([]).fetch).authorizeUrl("a b&c", "https://x.id/cb"));
    expect(url.origin + url.pathname).toBe(
      `https://www.facebook.com/${META_GRAPH_VERSION}/dialog/oauth`
    );
    expect(url.searchParams.get("scope")).toBe("ads_read");
    expect(url.searchParams.get("state")).toBe("a b&c");
    expect(url.searchParams.get("client_id")).toBe("app1");
    expect(url.searchParams.get("redirect_uri")).toBe("https://x.id/cb");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.search).toContain("%26c");
  });

  it("exchanges the code twice and returns the long-lived token with expiry", async () => {
    const f = seqFetch([
      { json: { access_token: "short" } },
      { json: { access_token: TOKEN, expires_in: 5_184_000 } },
    ]);
    const before = Date.now();
    const r = await make(f.fetch).exchangeCode("CODE", "https://x.id/cb");
    expect(r.token).toBe(TOKEN);
    expect(r.expiresAt!.getTime()).toBeGreaterThanOrEqual(before + 5_184_000_000);
    expect(f.calls).toHaveLength(2);
    const first = new URL(f.calls[0]!.url);
    expect(first.pathname).toBe(`/${META_GRAPH_VERSION}/oauth/access_token`);
    expect(first.searchParams.get("code")).toBe("CODE");
    expect(first.searchParams.get("client_secret")).toBe(SECRET);
    expect(first.searchParams.get("appsecret_proof")).toBeNull();
    const second = new URL(f.calls[1]!.url);
    expect(second.searchParams.get("grant_type")).toBe("fb_exchange_token");
    expect(second.searchParams.get("fb_exchange_token")).toBe("short");
  });

  it("returns null expiry when none is given", async () => {
    const f = seqFetch([{ json: { access_token: "s" } }, { json: { access_token: TOKEN } }]);
    expect((await make(f.fetch).exchangeCode("C", "r")).expiresAt).toBeNull();
  });

  it("lists ad accounts, strips act_ and sends appsecret_proof", async () => {
    const f = seqFetch([
      {
        json: {
          data: [
            {
              id: "act_111",
              name: "A",
              currency: "IDR",
              timezone_name: "Asia/Jakarta",
              account_status: 1,
            },
          ],
          paging: { next: "https://graph.facebook.com/page2?access_token=t" },
        },
      },
      {
        json: {
          data: [
            { id: "act_222", name: "B", currency: "USD", timezone_name: "UTC", account_status: 2 },
          ],
        },
      },
    ]);
    const r = await make(f.fetch).adAccounts(TOKEN);
    expect(r.map((a) => a.id)).toEqual(["111", "222"]);
    const u = new URL(f.calls[0]!.url);
    expect(u.pathname).toBe(`/${META_GRAPH_VERSION}/me/adaccounts`);
    expect(u.searchParams.get("access_token")).toBe(TOKEN);
    expect(u.searchParams.get("appsecret_proof")).toBe(proof);
    expect(u.searchParams.get("limit")).toBe("100");
    expect(f.calls[1]!.url).toBe("https://graph.facebook.com/page2?access_token=t");
  });

  it("follows two pages of insights and maps date_start", async () => {
    const row = (ad: string, d: string) => ({
      date_start: d,
      ad_id: ad,
      ad_name: "n",
      campaign_id: "c1",
      spend: "12000.50",
      account_currency: "IDR",
    });
    const f = seqFetch([
      { json: { data: [row("1", "2026-12-01")], paging: { next: "https://g/next" } } },
      { json: { data: [row("2", "2026-12-02")] } },
    ]);
    const r = await make(f.fetch).spend(TOKEN, "111", "2026-12-01", "2026-12-02");
    expect(r).toEqual([
      {
        date: "2026-12-01",
        ad_id: "1",
        ad_name: "n",
        adset_id: null,
        adset_name: null,
        campaign_id: "c1",
        campaign_name: null,
        spend: "12000.50",
        currency: "IDR",
      },
      {
        date: "2026-12-02",
        ad_id: "2",
        ad_name: "n",
        adset_id: null,
        adset_name: null,
        campaign_id: "c1",
        campaign_name: null,
        spend: "12000.50",
        currency: "IDR",
      },
    ]);
    const u = new URL(f.calls[0]!.url);
    expect(u.pathname).toBe(`/${META_GRAPH_VERSION}/act_111/insights`);
    expect(u.searchParams.get("level")).toBe("ad");
    expect(u.searchParams.get("time_increment")).toBe("1");
    expect(u.searchParams.get("time_range")).toBe('{"since":"2026-12-01","until":"2026-12-02"}');
    expect(u.searchParams.get("limit")).toBe("500");
    expect(u.searchParams.get("appsecret_proof")).toBe(proof);
  });

  it("throws MetaTokenError on 401 and on codes 190 and 102, without the token", async () => {
    for (const [status, json] of [
      [401, { error: { message: `bad ${TOKEN}` } }],
      [400, { error: { code: 190, message: `Invalid ${TOKEN}`, type: "OAuthException" } }],
      [400, { error: { code: 102, message: "session" } }],
    ] as const) {
      const f = seqFetch([{ status, json }]);
      const err = await make(f.fetch)
        .adAccounts(TOKEN)
        .catch((e) => e);
      expect(err).toBeInstanceOf(MetaTokenError);
      expect(err.message).not.toContain(TOKEN);
    }
  });

  it("throws MetaApiError on 500 and on non-token errors, capped and redacted", async () => {
    const f = seqFetch([{ status: 500, json: null }]);
    expect(
      await make(f.fetch)
        .adAccounts(TOKEN)
        .catch((e) => e)
    ).toBeInstanceOf(MetaApiError);
    const g = seqFetch([
      { status: 400, json: { error: { code: 100, message: `${TOKEN} ${"x".repeat(500)}` } } },
    ]);
    const err = await make(g.fetch)
      .spend(TOKEN, "1", "a", "b")
      .catch((e) => e);
    expect(err).toBeInstanceOf(MetaApiError);
    expect(err).not.toBeInstanceOf(MetaTokenError);
    expect(err.message).not.toContain(TOKEN);
    expect(err.message.length).toBeLessThanOrEqual(200);
  });

  it("does not leak the secret or token when exchanging a code fails", async () => {
    const f = seqFetch([{ status: 400, json: { error: { code: 100, message: `x ${SECRET}` } } }]);
    const err = await make(f.fetch)
      .exchangeCode("C", "r")
      .catch((e) => e);
    expect(err).toBeInstanceOf(MetaApiError);
    expect(err.message).not.toContain(SECRET);
  });

  it("never reads a 2xx that is not JSON, or has no data, as an empty result", async () => {
    const html = (async () =>
      new Response("<html>gateway</html>", { status: 200 })) as unknown as typeof fetch;
    expect(
      await make(html)
        .spend(TOKEN, "1", "a", "b")
        .catch((e) => e)
    ).toBeInstanceOf(MetaApiError);
    const noData = seqFetch([{ json: { paging: {} } }]);
    expect(
      await make(noData.fetch)
        .spend(TOKEN, "1", "a", "b")
        .catch((e) => e)
    ).toBeInstanceOf(MetaApiError);
  });

  it("drops insight rows that miss the day, the ad or the campaign", async () => {
    const ok = { date_start: "2026-12-01", ad_id: "1", campaign_id: "c", spend: "5" };
    const f = seqFetch([
      {
        json: {
          data: [
            ok,
            { ...ok, date_start: undefined },
            { ...ok, ad_id: undefined },
            { ...ok, campaign_id: undefined },
          ],
        },
      },
    ]);
    const r = await make(f.fetch).spend(TOKEN, "1", "a", "b");
    expect(r.map((x) => x.ad_id)).toEqual(["1"]);
  });

  it("turns a failed fetch into MetaApiError without the token", async () => {
    const boom = (async () => {
      throw new Error(`timeout calling /insights?access_token=${TOKEN}`);
    }) as unknown as typeof fetch;
    const err = await make(boom)
      .spend(TOKEN, "1", "a", "b")
      .catch((e) => e);
    expect(err).toBeInstanceOf(MetaApiError);
    expect(err.message).not.toContain(TOKEN);
  });

  it("stops after 50 pages with MetaApiError", async () => {
    const f = seqFetch([{ json: { data: [], paging: { next: "https://g/next" } } }]);
    const err = await make(f.fetch)
      .adAccounts(TOKEN)
      .catch((e) => e);
    expect(err).toBeInstanceOf(MetaApiError);
    expect(f.calls).toHaveLength(50);
  });
});
