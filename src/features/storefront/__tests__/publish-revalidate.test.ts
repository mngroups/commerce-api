import { defaultStorefrontConfig } from "@mono/commerce";
import { eq } from "drizzle-orm";
import { seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A } from "../../../__tests__/helpers.js";
import { outbox } from "../../../db/schema/index.js";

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

const call = async (method: "PUT" | "POST", url: string, payload?: object) =>
  h().app.inject({
    method,
    url,
    payload,
    headers: await h().as(["shop.settings:manage"]),
  });

async function publish() {
  await call("PUT", "/v1/storefront/config", defaultStorefrontConfig("Toko toko-a"));
  return call("POST", "/v1/storefront/config/publish");
}

describe("publish revalidates the storefront at once", () => {
  it("tells the storefront before answering, and keeps the outbox row as the guarantee", async () => {
    const res = await publish();
    expect(res.statusCode).toBe(200);
    expect(state.calls).toEqual([
      { url: URL_, auth: `Bearer ${SECRET}`, body: { shop_id: SHOP_A, tags: ["config"] } },
    ]);
    const events = await h().db.select().from(outbox).where(eq(outbox.topic, "storefront.changed"));
    expect(events).toHaveLength(1);
  });

  it("still publishes when the storefront refuses: the outbox delivers later", async () => {
    state.status = 500;
    const res = await publish();
    expect(res.statusCode).toBe(200);
    expect(res.json().data.published).not.toBeNull();
    expect(state.calls).toHaveLength(1);
  });
});
