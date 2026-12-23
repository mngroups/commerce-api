import { eq } from "drizzle-orm";
import { seedShop, seedSubscription } from "../../__tests__/fixtures.js";
import { setupApp } from "../../__tests__/harness.js";
import { SHOP_A } from "../../__tests__/helpers.js";
import { outbox } from "../../db/schema/index.js";

const URL_ = "https://store.test/api/revalidate";
const SECRET = "s".repeat(32);
const state = { status: 200, calls: [] as { url: string; auth: unknown; body: unknown }[] };

/** The storefront's revalidate hook; anything else this app fetches is not expected here. */
const fakeFetch = (async (input: string | URL, init: RequestInit = {}) => {
  state.calls.push({
    url: String(input),
    auth: (init.headers as Record<string, string>).authorization,
    body: JSON.parse(String(init.body)),
  });
  return new Response("{}", { status: state.status });
}) as typeof fetch;

const h = setupApp(
  { STOREFRONT_REVALIDATE_URL: URL_, STOREFRONT_REVALIDATE_SECRET: SECRET },
  { fetch: fakeFetch }
);

beforeEach(async () => {
  Object.assign(state, { status: 200, calls: [] });
  await seedShop(h().db, SHOP_A);
});

const send = async (method: "PATCH" | "PUT", url: string, payload: object, perms: string[]) =>
  h().app.inject({ method, url, payload, headers: await h().as(perms) });

const SAVES: [string, () => Promise<{ statusCode: number }>][] = [
  [
    "Pemasaran",
    () => send("PATCH", "/v1/shop/marketing", { ga4_id: "G-AB12CD34" }, ["shop.settings:manage"]),
  ],
  [
    "Info toko",
    async () => {
      await seedSubscription(h().db, SHOP_A, { plan: "tumbuh" });
      return send(
        "PUT",
        "/v1/shop/info",
        { story: "Sejak 2019.", shipping_policy: null, return_policy: null, faq: [] },
        ["shop.settings:manage"]
      );
    },
  ],
  [
    "mode uji",
    () => send("PUT", `/v1/platform/shops/${SHOP_A}/sandbox`, { sandbox: true }, ["platform:all"]),
  ],
];

describe("saving what the storefront shows revalidates it at once", () => {
  it.each(SAVES)("%s: tells the storefront before answering, outbox row kept", async (_, save) => {
    expect((await save()).statusCode).toBe(200);
    expect(state.calls).toEqual([
      { url: URL_, auth: `Bearer ${SECRET}`, body: { shop_id: SHOP_A, tags: ["config"] } },
    ]);
    const events = await h().db.select().from(outbox).where(eq(outbox.topic, "storefront.changed"));
    expect(events).toHaveLength(1);
  });

  it.each(SAVES)("%s: still saves when the storefront refuses", async (_, save) => {
    state.status = 500;
    expect((await save()).statusCode).toBe(200);
    expect(state.calls).toHaveLength(1);
  });
});
