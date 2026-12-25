import { eq } from "drizzle-orm";
import { seedOrgWide, seedShop, seedSubscription } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import {
  orgWideMembers,
  outbox,
  salesChannels,
  shopAccess,
  shops,
} from "../../../db/schema/index.js";
import { type AuthService, AuthServiceError } from "../../../integrations/auth-service.js";
import { MESSAGES_MULTI_SHOP } from "../../shop-access/multi-shop.js";

const auth = {
  listMembers: vi.fn<AuthService["listMembers"]>(),
  listRoles: vi.fn<AuthService["listRoles"]>(),
  listOrgs: vi.fn<AuthService["listOrgs"]>(),
  addMember: vi.fn<AuthService["addMember"]>(),
  setMemberLimit: vi.fn<AuthService["setMemberLimit"]>(),
};
const h = setupApp({}, { authService: auth as unknown as AuthService });
const OPERATOR = ["platform:all"];
const ORG = "00000000-0000-4000-8000-0000000000a0";
const ROLE = "00000000-0000-4000-8000-0000000000c1";
const OWNER_ROLE = {
  id: ROLE,
  name: "Pemilik Toko",
  description: "",
  permissions: ["shop.order:view"],
};
const person = (user_id: string, email = "budi@x.com") => ({
  user_id,
  name: "Budi",
  email,
  roles: [],
  active: true,
  can_reset_password: true,
});

beforeEach(() => {
  for (const fn of Object.values(auth)) fn.mockReset();
  auth.listRoles.mockResolvedValue([OWNER_ROLE]);
  auth.listMembers.mockResolvedValue([]);
  auth.setMemberLimit.mockResolvedValue({ used: 0 });
});

async function createShop(orgId: string, slug: string, extra: object = {}) {
  return h().app.inject({
    method: "POST",
    url: "/v1/platform/shops",
    headers: await h().as(OPERATOR),
    payload: { org_id: orgId, slug, name: `Toko ${slug}`, ...extra },
  });
}

describe("platform shops", () => {
  it("an operator creates a shop with its own-store and mall channels", async () => {
    const res = await createShop(ORG, "contoh");
    expect(res.statusCode).toBe(201);
    const shop = res.json().data;
    expect(shop).toMatchObject({ org_id: ORG, slug: "contoh", status: "active" });
    expect(shop.id).not.toBe(ORG);
    const channels = await h()
      .db.select()
      .from(salesChannels)
      .where(eq(salesChannels.shopId, shop.id));
    expect(channels.map((c) => c.type).sort()).toEqual(["mall", "own_store"]);
  });

  it("one org can own many shops, each with its own id", async () => {
    const one = (await createShop(ORG, "toko-satu")).json().data;
    const two = (await createShop(ORG, "toko-dua")).json().data;
    expect(one.id).not.toBe(two.id);
    const rows = await h().db.select().from(shops);
    expect(rows.map((r) => r.orgId)).toEqual([ORG, ORG]);
    const list = await h().app.inject({
      url: `/v1/platform/shops?org_id=${ORG}`,
      headers: await h().as(OPERATOR),
    });
    expect(list.json().data.total).toBe(2);
    const other = await h().app.inject({
      url: `/v1/platform/shops?org_id=${SHOP_B}`,
      headers: await h().as(OPERATOR),
    });
    expect(other.json().data).toMatchObject({ total: 0, items: [] });
  });

  it("needs an org id", async () => {
    const res = await h().app.inject({
      method: "POST",
      url: "/v1/platform/shops",
      headers: await h().as(OPERATOR),
      payload: { slug: "contoh", name: "Contoh" },
    });
    expect(res.statusCode).toBe(422);
  });

  it("refuses a duplicate slug", async () => {
    await createShop(ORG, "contoh");
    const dup = await createShop(SHOP_B, "contoh");
    expect(dup.statusCode).toBe(409);
    expect(dup.json().message).toBe("Toko sudah terdaftar");
  });

  it("rejects a slug that is not url-safe", async () => {
    expect((await createShop(SHOP_A, "Toko Saya")).statusCode).toBe(422);
  });

  it("refuses reserved slugs", async () => {
    for (const slug of ["www", "demo", "admin", "api", "mall"]) {
      const res = await createShop(SHOP_A, slug);
      expect(res.statusCode).toBe(422);
      expect(JSON.stringify(res.json())).toContain("Nama toko ini dicadangkan");
    }
  });

  it("is closed to sellers", async () => {
    const res = await h().app.inject({
      method: "POST",
      url: "/v1/platform/shops",
      headers: await h().as(["shop:all"]),
      payload: { org_id: SHOP_A, slug: "contoh", name: "Contoh" },
    });
    expect(res.statusCode).toBe(403);
  });

  it("lists shops for operators", async () => {
    await createShop(SHOP_A, "toko-a");
    await createShop(SHOP_B, "toko-b");
    const res = await h().app.inject({
      url: "/v1/platform/shops?page=1&page_size=1",
      headers: await h().as(OPERATOR),
    });
    expect(res.json().data.total).toBe(2);
    expect(res.json().data.items).toHaveLength(1);
  });

  it("an operator reads one shop; sellers cannot; unknown is 404", async () => {
    const id = (await createShop(SHOP_A, "toko-a")).json().data.id;
    const one = await h().app.inject({
      url: `/v1/platform/shops/${id}`,
      headers: await h().as(OPERATOR),
    });
    expect(one.statusCode).toBe(200);
    expect(one.json().data).toMatchObject({ id, org_id: SHOP_A, slug: "toko-a" });
    const seller = await h().app.inject({
      url: `/v1/platform/shops/${id}`,
      headers: await h().as(["shop:all"]),
    });
    expect(seller.statusCode).toBe(403);
    const unknown = await h().app.inject({
      url: `/v1/platform/shops/${SHOP_B}`,
      headers: await h().as(OPERATOR),
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().message).toBe("Toko tidak ditemukan");
  });

  it("an operator turns mode uji on and off; the storefront is told; sellers cannot", async () => {
    const SHOP = (await createShop(SHOP_A, "toko-a")).json().data.id as string;
    const sandbox = async (id: string, on: boolean, perms = OPERATOR) =>
      h().app.inject({
        method: "PUT",
        url: `/v1/platform/shops/${id}/sandbox`,
        headers: await h().as(perms),
        payload: { sandbox: on },
      });
    const on = await sandbox(SHOP, true);
    expect(on.statusCode).toBe(200);
    expect(on.json()).toMatchObject({ message: "Mode uji dinyalakan", data: { is_sandbox: true } });
    const events = await h().db.select().from(outbox).where(eq(outbox.topic, "storefront.changed"));
    expect(events.map((e) => e.shopId)).toEqual([SHOP]);
    await seedOrgWide(h().db, "user-1");
    const settings = await h().app.inject({
      url: "/v1/shop/settings",
      headers: await h().as(["shop.settings:manage"]),
    });
    expect(settings.json().data.is_sandbox).toBe(true);
    const off = await sandbox(SHOP, false);
    expect(off.json()).toMatchObject({
      message: "Mode uji dimatikan",
      data: { is_sandbox: false },
    });
    expect((await sandbox(SHOP, true, ["shop:all"])).statusCode).toBe(403);
    expect((await sandbox(SHOP_B, true)).statusCode).toBe(404);
  });
});

describe("shop settings", () => {
  beforeEach(async () => {
    await seedShop(h().db, SHOP_A);
    await seedShop(h().db, SHOP_B);
  });

  it("reads and updates only the caller's shop; the secret is write-only", async () => {
    const headers = await h().as(["shop.settings:manage"], { orgId: SHOP_B });
    const patch = await h().app.inject({
      method: "PATCH",
      url: "/v1/shop/settings",
      headers,
      payload: {
        name: "Toko B Baru",
        order_expiry_hours: 12,
        flat_shipping_cost: 15000,
        bank_transfer: { bank: "BCA", account_number: "123", account_name: "B" },
        storefront_revalidate_secret: "s3cret",
      },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().data).toMatchObject({
      id: SHOP_B,
      name: "Toko B Baru",
      order_expiry_hours: 12,
      flat_shipping_cost: 15000,
      has_revalidate_secret: true,
    });
    expect(JSON.stringify(patch.json())).not.toContain("s3cret");
    const a = await h().app.inject({
      url: "/v1/shop/settings",
      headers: await h().as(["shop.order:view"]),
    });
    expect(a.json().data).toMatchObject({
      id: SHOP_A,
      name: "Toko toko-a",
      has_revalidate_secret: false,
    });
  });

  it("lets the seller pick the shop's timezone, one of Indonesia's three", async () => {
    const headers = await h().as(["shop.settings:manage"]);
    const patch = (timezone: string) =>
      h().app.inject({ method: "PATCH", url: "/v1/shop/settings", headers, payload: { timezone } });
    const ok = await patch("Asia/Jakarta");
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.timezone).toBe("Asia/Jakarta");
    expect((await patch("Europe/Paris")).statusCode).toBe(422);
  });

  it("validates the expiry window", async () => {
    const res = await h().app.inject({
      method: "PATCH",
      url: "/v1/shop/settings",
      headers: await h().as(["shop.settings:manage"]),
      payload: { order_expiry_hours: 0 },
    });
    expect(res.statusCode).toBe(422);
  });

  it("answers 403 when the org has no shop yet or no org", async () => {
    const other = "00000000-0000-4000-8000-0000000000ff";
    const none = await h().app.inject({
      url: "/v1/shop/settings",
      headers: await h().as(["shop:all"], { orgId: other }),
    });
    expect(none.statusCode).toBe(403);
    expect(none.json().message).toBe("Belum ada toko untuk akun ini");
    const noOrg = await h().app.inject({
      url: "/v1/shop/settings",
      headers: await h().as(["shop:all"], { orgId: null }),
    });
    expect(noOrg.statusCode).toBe(403);
  });

  it("lists the caller's channels", async () => {
    const res = await h().app.inject({
      url: "/v1/shop/channels",
      headers: await h().as(["shop.order:view"]),
    });
    expect(
      res
        .json()
        .data.items.map((c: { type: string }) => c.type)
        .sort()
    ).toEqual(["mall", "own_store"]);
  });
});

describe("single-shop mode", () => {
  const single = setupApp({ SINGLE_SHOP_ID: SHOP_A });
  it("refuses to create more shops", async () => {
    const res = await single().app.inject({
      method: "POST",
      url: "/v1/platform/shops",
      headers: await single().as(OPERATOR),
      payload: { org_id: SHOP_B, slug: "toko-b", name: "B" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toBe("Tidak tersedia pada mode satu toko");
  });
});

describe("creating a shop with its owner", () => {
  const OWNER = { owner_email: "Budi@X.com", owner_name: "Budi" };
  const accessOf = async () => h().db.select().from(shopAccess);

  it("adds the owner to the org and grants only the new shop", async () => {
    auth.addMember.mockResolvedValue({
      member: person("user-9"),
      created: true,
      temporary_password: "Rahasia-1",
    });
    await seedShop(h().db, SHOP_B);
    const res = await createShop(ORG, "toko-baru", OWNER);
    expect(res.statusCode).toBe(201);
    const shop = res.json().data;
    expect(shop.owner_temporary_password).toBe("Rahasia-1");
    expect(auth.addMember).toHaveBeenCalledWith(ORG, "user-1", {
      email: "budi@x.com",
      name: "Budi",
      role_ids: [ROLE],
    });
    expect(await accessOf()).toMatchObject([
      { orgId: ORG, userId: "user-9", shopId: shop.id, createdBy: "user-1" },
    ]);
  });

  it("an owner already in the org only gets the new shop", async () => {
    auth.addMember.mockRejectedValue(
      new AuthServiceError("conflict", { status: 409, reason: "member_exists" })
    );
    auth.listMembers.mockResolvedValue([person("user-7", "budi@x.com")]);
    const res = await createShop(ORG, "toko-dua", OWNER);
    expect(res.statusCode).toBe(201);
    expect(res.json().data.owner_temporary_password).toBeUndefined();
    expect(await accessOf()).toMatchObject([{ userId: "user-7", shopId: res.json().data.id }]);
  });

  it("answers 422 and creates nothing when auth has no Pemilik Toko role", async () => {
    auth.listRoles.mockResolvedValue([]);
    const res = await createShop(ORG, "toko-baru", OWNER);
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe("Role Pemilik Toko belum ada di layanan akun");
    expect(await h().db.select().from(shops)).toHaveLength(0);
  });

  it("answers 503 and creates nothing when auth cannot be reached for the role", async () => {
    auth.listRoles.mockRejectedValue(new AuthServiceError("auth service unreachable"));
    const res = await createShop(ORG, "toko-baru", OWNER);
    expect(res.statusCode).toBe(503);
    expect(await h().db.select().from(shops)).toHaveLength(0);
  });

  it("answers 502 naming the shop when the owner cannot be added; the shop stays", async () => {
    auth.addMember.mockRejectedValue(
      new AuthServiceError("refused", { status: 422, publicMessage: "Email tidak valid" })
    );
    const res = await createShop(ORG, "toko-baru", OWNER);
    expect(res.statusCode).toBe(502);
    expect(res.json().message).toBe(
      "Toko dibuat, tetapi pemilik belum bisa ditambahkan: Email tidak valid"
    );
    const [row] = await h().db.select().from(shops);
    expect(res.json().data).toEqual({ shop_id: row?.id });
    expect(await accessOf()).toHaveLength(0);
  });

  it("answers 502 when the owner exists but cannot be found by email", async () => {
    auth.addMember.mockRejectedValue(
      new AuthServiceError("conflict", { status: 409, reason: "member_exists" })
    );
    auth.listMembers.mockResolvedValue([]);
    const res = await createShop(ORG, "toko-baru", OWNER);
    expect(res.statusCode).toBe(502);
  });

  describe("when the owner already exists in the org", () => {
    const holdExisting = async (plan: "mulai" | "multichannel", status: "active" | "past_due") => {
      await seedShop(h().db, SHOP_B);
      await h().db.update(shops).set({ orgId: ORG }).where(eq(shops.id, SHOP_B));
      await seedSubscription(h().db, SHOP_B, { plan, status });
      await h().db.insert(shopAccess).values({ orgId: ORG, userId: "user-7", shopId: SHOP_B });
      auth.listMembers.mockResolvedValue([person("user-7", "budi@x.com")]);
    };

    it("refuses 409 before inserting when the owner's other shop is not multichannel", async () => {
      await holdExisting("mulai", "active");
      const res = await createShop(ORG, "toko-baru", { ...OWNER, plan_code: "multichannel" });
      expect(res.statusCode).toBe(409);
      expect(res.json().message).toBe(MESSAGES_MULTI_SHOP.needsMultichannel("Budi"));
      expect(await h().db.select().from(shops)).toHaveLength(1);
    });

    it("allows a second multichannel shop while the first is past_due", async () => {
      await holdExisting("multichannel", "past_due");
      auth.addMember.mockRejectedValue(
        new AuthServiceError("conflict", { status: 409, reason: "member_exists" })
      );
      const res = await createShop(ORG, "toko-baru", { ...OWNER, plan_code: "multichannel" });
      expect(res.statusCode).toBe(201);
      const held = (await accessOf()).filter((a) => a.userId === "user-7").map((a) => a.shopId);
      expect(held.sort()).toEqual([SHOP_B, res.json().data.id].sort());
    });

    it("refuses an org-wide staff member with the exact copy and inserts nothing", async () => {
      await h().db.insert(orgWideMembers).values({ orgId: ORG, userId: "user-7" });
      auth.listMembers.mockResolvedValue([person("user-7", "budi@x.com")]);
      const res = await createShop(ORG, "toko-baru", OWNER);
      expect(res.statusCode).toBe(409);
      expect(res.json().message).toBe(
        "Orang ini staf dengan akses semua toko. Jadikan pemilik lewat detail toko."
      );
      expect(await h().db.select().from(shops)).toHaveLength(0);
    });

    it("answers 503 and inserts nothing when the member list cannot be read", async () => {
      auth.listMembers.mockRejectedValue(new AuthServiceError("auth service unreachable"));
      const res = await createShop(ORG, "toko-baru", OWNER);
      expect(res.statusCode).toBe(503);
      expect(await h().db.select().from(shops)).toHaveLength(0);
    });
  });

  it("needs the owner's name with the email", async () => {
    const res = await createShop(ORG, "toko-baru", { owner_email: "budi@x.com" });
    expect(res.statusCode).toBe(422);
    expect(auth.addMember).not.toHaveBeenCalled();
  });
});

describe("creating a shop queues the org's staff limit", () => {
  const limited = setupApp({ AUTH_STAFF_LIMITS: "on" });
  it("once per shop, naming the org", async () => {
    for (const slug of ["satu", "dua"]) {
      await limited().app.inject({
        method: "POST",
        url: "/v1/platform/shops",
        headers: await limited().as(OPERATOR),
        payload: { org_id: ORG, slug, name: slug },
      });
    }
    const events = await limited()
      .db.select()
      .from(outbox)
      .where(eq(outbox.topic, "staff_limit.changed"));
    expect(events.map((e) => e.payload)).toEqual([{ org_id: ORG }, { org_id: ORG }]);
  });
});

describe("a new shop's address", () => {
  const vercel = vi.fn<typeof fetch>();
  const v = setupApp(
    {
      PLATFORM_HOST_SUFFIX: ".omza.test",
      VERCEL_DOMAINS_TOKEN: "tok",
      VERCEL_STOREFRONT_PROJECT: "omza-storefront",
      CRON_SECRET: "test-cron-secret-0001",
    },
    { authService: auth as unknown as AuthService, fetch: vercel }
  );
  const create = async () =>
    v().app.inject({
      method: "POST",
      url: "/v1/platform/shops",
      headers: await v().as(OPERATOR),
      payload: { org_id: ORG, slug: "toko-baru", name: "Toko Baru" },
    });
  const drain = () =>
    v().app.inject({
      url: "/internal/cron/outbox",
      headers: { authorization: "Bearer test-cron-secret-0001" },
    });
  const event = async () =>
    (await v().db.select().from(outbox).where(eq(outbox.topic, "shop.domain_needed")))[0];

  beforeEach(() => {
    vercel.mockReset();
    vercel.mockImplementation(async () => new Response("{}", { status: 200 }));
  });

  it("is registered on Vercel as the shop is created", async () => {
    expect((await create()).statusCode).toBe(201);
    expect(vercel).toHaveBeenCalledWith(
      "https://api.vercel.com/v10/projects/omza-storefront/domains",
      expect.objectContaining({ body: JSON.stringify({ name: "toko-baru.omza.test" }) })
    );
  });

  it("is tried again from the outbox when Vercel fails, and the shop is still created", async () => {
    vercel.mockRejectedValue(new Error("down"));
    expect((await create()).statusCode).toBe(201);
    await drain();
    expect(await event()).toMatchObject({ attempts: 1, lastError: "down", doneAt: null });
    vercel.mockImplementation(async () => new Response("{}", { status: 200 }));
    await v()
      .db.update(outbox)
      .set({ availableAt: new Date(0) });
    await drain();
    expect((await event())?.doneAt).not.toBeNull();
  });

  it("queues nothing where Vercel is not set up", async () => {
    await createShop(ORG, "toko-lain");
    const rows = await h().db.select().from(outbox).where(eq(outbox.topic, "shop.domain_needed"));
    expect(rows).toEqual([]);
  });
});
