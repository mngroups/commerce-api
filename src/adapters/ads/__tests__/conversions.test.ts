import { AdsRefused, createMetaCapi, createTikTokEvents } from "../conversions.js";

const TOKEN = "secret-token-value-123456";
type Call = { url: string; init: RequestInit };

function fakeFetch(status: number, json: unknown) {
  const calls: Call[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(json), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

describe("Meta Conversions API client", () => {
  it("posts the body with the token to the pixel's events endpoint", async () => {
    const f = fakeFetch(200, { events_received: 1 });
    await createMetaCapi({ fetch: f.fetch }).send({
      pixelId: "1234567890",
      token: TOKEN,
      body: { data: [{ event_name: "Purchase" }] },
    });
    expect(f.calls[0]?.url).toBe("https://graph.facebook.com/v21.0/1234567890/events");
    expect(f.calls[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(f.calls[0]?.init.body))).toEqual({
      data: [{ event_name: "Purchase" }],
      access_token: TOKEN,
    });
  });

  it("refuses on 4xx with a short message without the token", async () => {
    const f = fakeFetch(400, { error: { message: `Invalid OAuth access token ${TOKEN}` } });
    const err = await createMetaCapi({ fetch: f.fetch })
      .send({ pixelId: "1", token: TOKEN, body: {} })
      .catch((e) => e);
    expect(err).toBeInstanceOf(AdsRefused);
    expect(err.message).toBe("Meta 400: Invalid OAuth access token ***");
  });

  it("throws a retryable error on 5xx and 429, also without a JSON body", async () => {
    const f = fakeFetch(503, null);
    const err = await createMetaCapi({ fetch: f.fetch })
      .send({ pixelId: "1", token: TOKEN, body: {} })
      .catch((e) => e);
    expect(err).not.toBeInstanceOf(AdsRefused);
    expect(err.message).toBe("Meta 503: tanpa pesan");
    const busy = fakeFetch(429, { error: { message: "slow down" } });
    const e2 = await createMetaCapi({ fetch: busy.fetch, baseUrl: "https://meta.test/" })
      .send({ pixelId: "1", token: TOKEN, body: {} })
      .catch((e) => e);
    expect(e2).not.toBeInstanceOf(AdsRefused);
    expect(busy.calls[0]?.url).toBe("https://meta.test/1/events");
  });

  it("reads a non-JSON error body as no message", async () => {
    const fetch = (async () => new Response("<html>", { status: 400 })) as typeof globalThis.fetch;
    const err = await createMetaCapi({ fetch })
      .send({ pixelId: "1", token: TOKEN, body: {} })
      .catch((e) => e);
    expect(err.message).toBe("Meta 400: tanpa pesan");
  });
});

describe("TikTok Events API client", () => {
  it("posts with the Access-Token header and succeeds on code 0", async () => {
    const f = fakeFetch(200, { code: 0, message: "OK" });
    await createTikTokEvents({ fetch: f.fetch }).send({
      pixelId: "PIXEL",
      token: TOKEN,
      body: { event_source: "web" },
    });
    expect(f.calls[0]?.url).toBe("https://business-api.tiktok.com/open_api/v1.3/event/track/");
    expect(f.calls[0]?.init.headers).toMatchObject({ "Access-Token": TOKEN });
    expect(JSON.parse(String(f.calls[0]?.init.body))).toEqual({ event_source: "web" });
  });

  it("refuses a 4xxxx code, retries a 5xxxx code and rate limits", async () => {
    const bad = fakeFetch(200, { code: 40105, message: "Access token is incorrect" });
    const e1 = await createTikTokEvents({ fetch: bad.fetch })
      .send({ pixelId: "P", token: TOKEN, body: {} })
      .catch((e) => e);
    expect(e1).toBeInstanceOf(AdsRefused);
    expect(e1.message).toBe("TikTok 40105: Access token is incorrect");
    const down = fakeFetch(200, { code: 50000, message: "System error" });
    const e2 = await createTikTokEvents({ fetch: down.fetch })
      .send({ pixelId: "P", token: TOKEN, body: {} })
      .catch((e) => e);
    expect(e2).not.toBeInstanceOf(AdsRefused);
    const limited = fakeFetch(200, { code: 40100, message: "Too many requests" });
    const e3 = await createTikTokEvents({ fetch: limited.fetch })
      .send({ pixelId: "P", token: TOKEN, body: {} })
      .catch((e) => e);
    expect(e3).not.toBeInstanceOf(AdsRefused);
  });

  it("maps HTTP errors without a code by status", async () => {
    const e1 = await createTikTokEvents({ fetch: fakeFetch(401, {}).fetch })
      .send({ pixelId: "P", token: TOKEN, body: {} })
      .catch((e) => e);
    expect(e1).toBeInstanceOf(AdsRefused);
    expect(e1.message).toBe("TikTok 401: tanpa pesan");
    const e2 = await createTikTokEvents({
      fetch: fakeFetch(502, {}).fetch,
      baseUrl: "https://tt.test",
    })
      .send({ pixelId: "P", token: TOKEN, body: {} })
      .catch((e) => e);
    expect(e2).not.toBeInstanceOf(AdsRefused);
  });
});
