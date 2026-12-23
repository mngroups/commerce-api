import { defaultStorefrontConfig } from "@mono/commerce";
import { eq } from "drizzle-orm";
import { seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { orgWideMembers, shopAccess, shops, storefrontConfigs } from "../../../db/schema/index.js";

const ORG = "00000000-0000-4000-8000-0000000000f1";
const OTHER_ORG = "00000000-0000-4000-8000-0000000000f2";
const SHOP_C = "00000000-0000-4000-8000-00000000000c";
const SELLER = ["shop.settings:manage"];

const h = setupApp({ SHOP_ACCESS_ENFORCED: "true", MEDIA_BASE_URL: "https://cdn.test/" });

async function shopIn(id: string, slug: string, orgId: string) {
  await seedShop(h().db, id, slug);
  await h().db.update(shops).set({ orgId }).where(eq(shops.id, id));
}

/** Org ORG owns A and B; OTHER_ORG owns C. */
async function seedOrgs() {
  await shopIn(SHOP_A, "toko-a", ORG);
  await shopIn(SHOP_B, "toko-b", ORG);
  await shopIn(SHOP_C, "toko-c", OTHER_ORG);
}

const mine = async (sub: string, orgId: string | null = ORG) =>
  h().app.inject({
    method: "GET",
    url: "/v1/shop/mine",
    headers: await h().as([], { orgId, sub }),
  });

describe("GET /v1/shop/mine", () => {
  it("lists every shop of the org for an org-wide member, none of another org", async () => {
    await seedOrgs();
    await h().db.insert(orgWideMembers).values({ orgId: ORG, userId: "owner" });
    const config = defaultStorefrontConfig("Toko A");
    config.brand.logo_key = "logos/a.png";
    await h().db.insert(storefrontConfigs).values({
      shopId: SHOP_A,
      draft: config,
      published: config,
      updatedBy: "t",
    });
    const res = await mine("owner");
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({
      org_wide: true,
      items: [
        {
          id: SHOP_A,
          name: "Toko toko-a",
          slug: "toko-a",
          logo_url: "https://cdn.test/logos/a.png",
        },
        { id: SHOP_B, name: "Toko toko-b", slug: "toko-b", logo_url: null },
      ],
    });
  });

  it("answers a null logo for a legacy storefront config without a brand", async () => {
    await seedOrgs();
    await h().db.insert(orgWideMembers).values({ orgId: ORG, userId: "owner" });
    const { brand: _brand, ...legacy } = defaultStorefrontConfig("Toko A");
    await h()
      .db.insert(storefrontConfigs)
      .values({
        shopId: SHOP_A,
        draft: legacy as unknown as typeof storefrontConfigs.$inferInsert.draft,
        published: null,
        updatedBy: "t",
      });
    const res = await mine("owner");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.items[0]).toMatchObject({ id: SHOP_A, logo_url: null });
  });

  it("lists only the granted shop for a restricted member", async () => {
    await seedOrgs();
    await h().db.insert(shopAccess).values({ orgId: ORG, userId: "client", shopId: SHOP_B });
    const res = await mine("client");
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({
      org_wide: false,
      items: [{ id: SHOP_B, name: "Toko toko-b", slug: "toko-b", logo_url: null }],
    });
  });

  it("answers an empty list to a member with no shop, and 403 without an org", async () => {
    await seedOrgs();
    expect((await mine("nobody")).json().data).toEqual({ org_wide: false, items: [] });
    const noOrg = await mine("owner", null);
    expect(noOrg.statusCode).toBe(403);
    expect(noOrg.json().message).toBe("Organisasi aktif tidak ditemukan");
    const anonymous = await h().app.inject({ method: "GET", url: "/v1/shop/mine" });
    expect(anonymous.statusCode).toBe(401);
  });
});

describe("seller routes act in the X-Omza-Shop shop", () => {
  const settings = async (headers: Record<string, string>) =>
    h().app.inject({ method: "GET", url: "/v1/shop/settings", headers });

  it("answers shop B's data for X-Omza-Shop: B", async () => {
    await seedOrgs();
    await h().db.insert(orgWideMembers).values({ orgId: ORG, userId: "owner" });
    const auth = await h().as(SELLER, { orgId: ORG, sub: "owner" });
    const res = await settings({ ...auth, "x-omza-shop": SHOP_B });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ id: SHOP_B, slug: "toko-b" });

    const pick = await settings(auth);
    expect(pick.statusCode).toBe(400);
    expect(pick.json().message).toBe("Pilih toko terlebih dahulu");
  });

  it("refuses another org's shop and an ungranted one with the same 403", async () => {
    await seedOrgs();
    await h().db.insert(shopAccess).values({ orgId: ORG, userId: "client", shopId: SHOP_A });
    const auth = await h().as(SELLER, { orgId: ORG, sub: "client" });
    const other = await settings({ ...auth, "x-omza-shop": SHOP_C });
    const ungranted = await settings({ ...auth, "x-omza-shop": SHOP_B });
    expect(other.statusCode).toBe(403);
    expect(other.json().message).toBe("Anda tidak punya akses ke toko ini");
    expect(ungranted.statusCode).toBe(403);
    expect(ungranted.json().message).toBe(other.json().message);
    expect((await settings(auth)).json().data).toMatchObject({ id: SHOP_A });
  });
});
