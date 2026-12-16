import { readFileSync } from "node:fs";
import { defaultStorefrontConfig, type ThemeManifest } from "@mono/commerce";
import { eq } from "drizzle-orm";
import { seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import {
  outbox,
  shops,
  shopThemes,
  storefrontConfigs,
  themeVersions,
} from "../../../db/schema/index.js";
import { signPreviewToken } from "../../../lib/preview-token.js";
import { createPlatformThemesService, MESSAGES_THEMES } from "../service.js";

const EXAMPLE: ThemeManifest = JSON.parse(
  readFileSync(new URL("../../../../scripts/fixtures/theme-example.json", import.meta.url), "utf8")
);
const ID = EXAMPLE.id;
const THEMES = "/v1/platform/themes";
const NOBODY = "00000000-0000-4000-8000-0000000000ff";
const h = setupApp({
  PLATFORM_HOST_SUFFIX: ".omza.mngroup.id",
  STOREFRONT_PREVIEW_SECRET: "p".repeat(32),
});

beforeEach(async () => {
  await seedShop(h().db, SHOP_A);
  await seedShop(h().db, SHOP_B);
});

type Method = "GET" | "PUT" | "POST" | "DELETE";
const call = async (method: Method, url: string, payload?: unknown, perms?: string[]) =>
  h().app.inject({
    method,
    url,
    payload: payload as object,
    headers: await h().as(perms ?? ["platform.shop:manage"]),
  });
const save = (manifest: unknown = EXAMPLE, base_version = 0) =>
  call("POST", THEMES, { manifest, base_version });
const check = async (manifest: unknown) =>
  (await call("POST", `${THEMES}/check`, { manifest })).json().data;
const grant = (shop = SHOP_A) => call("PUT", `${THEMES}/${ID}/shops/${shop}`);
const revoke = (shop = SHOP_A) => call("DELETE", `${THEMES}/${ID}/shops/${shop}`);
const detail = async () => (await call("GET", `${THEMES}/${ID}`)).json().data;
const previewToken = (body: unknown) => call("POST", `${THEMES}/preview-token`, body);
const store = async (token?: string) =>
  (
    await h().app.inject({
      method: "GET",
      url: "/store/v1/storefront",
      headers: {
        "x-shop-host": "toko-a.omza.mngroup.id",
        ...(token && { "x-preview-token": token }),
      },
    })
  ).json().data;

const look = (preset: string, title = "Judul") => {
  const c = defaultStorefrontConfig(title);
  return { ...c, theme: { ...c.theme, preset, brand_color: "#123456" } };
};
const configure = (shopId: string, draft: string, published: string | null) =>
  h()
    .db.insert(storefrontConfigs)
    .values({
      shopId,
      draft: look(draft, "Draf"),
      published: published ? look(published, "Terbit") : null,
      updatedBy: "test",
    });

describe("who may manage themes", () => {
  it("is the platform operator only", async () => {
    const seller = ["shop:all"];
    const calls: [Method, string, unknown?][] = [
      ["GET", THEMES],
      ["GET", `${THEMES}/${ID}`],
      ["POST", `${THEMES}/check`, { manifest: EXAMPLE }],
      ["POST", THEMES, { manifest: EXAMPLE, base_version: 0 }],
      ["POST", `${THEMES}/preview-token`, { shop_id: SHOP_A, manifest: EXAMPLE }],
      ["PUT", `${THEMES}/${ID}/shops/${SHOP_A}`],
      ["DELETE", `${THEMES}/${ID}/shops/${SHOP_A}`],
    ];
    for (const [method, url, body] of calls)
      expect((await call(method, url, body, seller)).statusCode, `${method} ${url}`).toBe(403);
  });
});

describe("checking a manifest", () => {
  it("describes a new theme and writes nothing", async () => {
    expect(await check(EXAMPLE)).toEqual({
      theme: {
        id: ID,
        name: EXAMPLE.name,
        description: EXAMPLE.description,
        brand_color: EXAMPLE.brand_color,
        palette: EXAMPLE.tokens.light,
      },
      issues: [],
      base_version: 0,
      live_shops: [],
    });
    expect(await h().db.select().from(themeVersions)).toEqual([]);
  });

  it("names the live stores a new version would change", async () => {
    await save();
    await configure(SHOP_A, "segar", ID);
    await configure(SHOP_B, ID, "segar"); // a draft only: buyers do not see it
    expect(await check(EXAMPLE)).toMatchObject({
      base_version: 1,
      live_shops: [{ id: SHOP_A, slug: "toko-a", name: "Toko toko-a" }],
    });
  });

  it("leaves suspended stores out: no buyer can open them", async () => {
    await save();
    await configure(SHOP_A, ID, ID);
    await h().db.update(shops).set({ status: "suspended" }).where(eq(shops.id, SHOP_A));
    expect((await check(EXAMPLE)).live_shops).toEqual([]);
  });

  it("refuses the id that is the admin's import page", async () => {
    expect((await check({ ...EXAMPLE, id: "impor" })).issues[0].path).toBe("id");
  });

  it("explains every problem in Indonesian, by field", async () => {
    const bad = structuredClone(EXAMPLE) as unknown as Record<string, never> & ThemeManifest;
    bad.tokens.light.text = "#eeeeee";
    bad.tokens.dark.line = "biru";
    (bad.layout as Record<string, string>).hero = "melayang";
    bad.name = "";
    bad.description = "x".repeat(161);
    const { theme, issues } = await check({ ...bad, css: "body{}" });
    expect(theme).toBeNull();
    const at = (path: string) =>
      issues
        .filter((i: { path: string }) => i.path === path)
        .map((i: { message: string }) => i.message);
    expect(at("tokens.light.text")).toContain("Kontras dengan background kurang dari 4,5:1");
    expect(at("tokens.dark.line")).toEqual(["Format warna harus #rrggbb"]);
    expect(at("layout.hero")).toEqual(["Pilih salah satu: bento, editorial, arch, wide"]);
    expect(at("name")).toEqual(["Wajib diisi"]);
    expect(at("description")).toEqual(["Maksimal 160 karakter"]);
    expect(at("")).toEqual(["Kolom tidak dikenal: css"]);
  });

  it("refuses a built-in id, a bad id, a missing field and something that is not a theme", async () => {
    expect((await check({ ...EXAMPLE, id: "segar" })).issues).toEqual([
      { path: "id", message: MESSAGES_THEMES.builtin("segar") },
    ]);
    expect((await check({ ...EXAMPLE, id: "Toko Ani" })).issues[0].message).toContain(
      "huruf kecil"
    );
    const { brand_color: _, ...missing } = EXAMPLE;
    expect((await check(missing)).issues).toEqual([
      { path: "brand_color", message: "Wajib diisi" },
    ]);
    expect((await check({ ...EXAMPLE, name: 5 })).issues).toEqual([
      { path: "name", message: "Jenis isian salah" },
    ]);
    for (const junk of [null, [], "tema"]) expect((await check(junk)).theme).toBeNull();
  });
});

describe("saving a theme", () => {
  it("adds a version, records who, and refreshes the live stores", async () => {
    const res = await save();
    expect(res.statusCode).toBe(201);
    expect(res.json().data).toEqual({ id: ID, version: 1, refreshed: 0 });
    await configure(SHOP_A, ID, ID);
    expect((await save({ ...EXAMPLE, name: "Samudra Dua" }, 1)).json().data).toEqual({
      id: ID,
      version: 2,
      refreshed: 1,
    });
    const events = await h().db.select().from(outbox).where(eq(outbox.topic, "storefront.changed"));
    expect(events.map((e) => e.shopId)).toEqual([SHOP_A]);
    const { look: shown, versions } = await detail();
    expect(shown.name).toBe("Samudra Dua");
    expect(versions.map((v: { version: number }) => v.version)).toEqual([2, 1]);
    expect(versions[0].imported_by).toBeTruthy();
  });

  it("refuses when someone else imported since the check", async () => {
    await save();
    const res = await save({ ...EXAMPLE, name: "Lain" }, 0);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toBe(MESSAGES_THEMES.stale);
    expect(await h().db.select().from(themeVersions)).toHaveLength(1);
  });

  it("refuses a broken manifest", async () => {
    expect((await save({ ...EXAMPLE, css: "x" })).statusCode).toBe(422);
    expect(await h().db.select().from(themeVersions)).toEqual([]);
  });
});

describe("previewing on a store", () => {
  it("swaps only the theme of the published look, and stores nothing", async () => {
    await configure(SHOP_A, "hangat", "elegan");
    const res = await previewToken({ shop_id: SHOP_A, manifest: EXAMPLE });
    expect(res.statusCode).toBe(200);
    const view = await store(res.json().data.token);
    expect(view.preview).toBe(true);
    expect(view.theme).toEqual(EXAMPLE);
    expect(view.config.theme).toMatchObject({ preset: ID, brand_color: "#123456" });
    expect(view.config.home).toEqual(look("elegan", "Terbit").home);
    expect((await store()).theme.id).toBe("elegan");
    expect(await h().db.select().from(themeVersions)).toEqual([]);
  });

  it("never shows the draft when the token's theme no longer parses", async () => {
    await configure(SHOP_A, "hangat", "elegan");
    const token = signPreviewToken("p".repeat(32), SHOP_A, new Date(), 900, { schema: 0 });
    expect(await store(token)).toMatchObject({ preview: true, theme: { id: "elegan" } });
  });

  it("works on a shop that never saved a look", async () => {
    const { token } = (await previewToken({ shop_id: SHOP_A, manifest: EXAMPLE })).json().data;
    expect((await store(token)).theme).toEqual(EXAMPLE);
  });

  it("previews the newest saved version by id", async () => {
    await save();
    await save({ ...EXAMPLE, name: "Dua" }, 1);
    const { token } = (await previewToken({ shop_id: SHOP_A, theme_id: ID })).json().data;
    expect((await store(token)).theme.name).toBe("Dua");
  });

  it("does nothing on another store", async () => {
    const { token } = (await previewToken({ shop_id: SHOP_B, manifest: EXAMPLE })).json().data;
    expect(await store(token)).toMatchObject({ preview: false, theme: { id: "segar" } });
  });

  it("refuses a broken manifest, an unknown theme and an unknown shop", async () => {
    expect(
      (await previewToken({ shop_id: SHOP_A, manifest: { ...EXAMPLE, css: "x" } })).statusCode
    ).toBe(422);
    expect((await previewToken({ shop_id: SHOP_A, theme_id: "tidak-ada" })).statusCode).toBe(404);
    expect((await previewToken({ shop_id: NOBODY, manifest: EXAMPLE })).statusCode).toBe(404);
  });

  it("is off without a secret", async () => {
    const service = createPlatformThemesService(h().db, {});
    await expect(
      service.previewToken({ shop_id: SHOP_A, manifest: EXAMPLE })
    ).rejects.toMatchObject({ code: 503 });
  });
});

describe("access", () => {
  it("is given and taken once, and lists the shop", async () => {
    await save();
    await grant();
    const given = await grant();
    expect(given.json().data.shops).toEqual([
      {
        id: SHOP_A,
        name: "Toko toko-a",
        slug: "toko-a",
        granted_by: expect.any(String),
        granted_at: expect.any(String),
        live: false,
        in_draft: false,
      },
    ]);
    expect((await call("GET", THEMES)).json().data.items).toMatchObject([
      { id: ID, version: 1, grants: 1, live_shops: 0, look: { name: EXAMPLE.name } },
    ]);
    expect((await revoke()).json().data.shops).toEqual([]);
    expect((await revoke()).statusCode).toBe(200);
    expect(await h().db.select().from(shopThemes)).toEqual([]);
  });

  it("keeps listing a store that still uses a revoked theme", async () => {
    await save();
    await grant();
    await configure(SHOP_A, ID, ID);
    await configure(SHOP_B, ID, null);
    const { shops } = (await revoke()).json().data;
    expect(shops).toMatchObject([
      { id: SHOP_A, granted_at: null, live: true, in_draft: true },
      { id: SHOP_B, granted_at: null, live: false, in_draft: true },
    ]);
    expect((await store()).theme).toEqual(EXAMPLE);
  });

  it("logs who took access away, once", async () => {
    const log = { info: vi.fn() };
    const service = createPlatformThemesService(h().db, { log });
    await save();
    await grant();
    await service.revoke(ID, SHOP_A, "user-1");
    await service.revoke(ID, SHOP_A, "user-2");
    expect(log.info.mock.calls).toEqual([
      [{ themeId: ID, shopId: SHOP_A, userId: "user-1" }, "theme access revoked"],
    ]);
  });

  it("answers 404 for an unknown theme or shop", async () => {
    expect((await grant()).statusCode).toBe(404);
    expect((await revoke()).statusCode).toBe(404);
    expect((await call("GET", `${THEMES}/${ID}`)).statusCode).toBe(404);
    await save();
    expect((await grant(NOBODY)).json().message).toBe(MESSAGES_THEMES.shopNotFound);
    expect((await revoke(NOBODY)).statusCode).toBe(404);
  });
});

describe("a stored manifest that no longer fits the schema", () => {
  it("is still listed, without a look, and cannot be previewed", async () => {
    await save();
    await h()
      .db.update(themeVersions)
      .set({ manifest: { ...EXAMPLE, layout: {} } as unknown as ThemeManifest });
    expect((await call("GET", THEMES)).json().data.items).toMatchObject([{ id: ID, look: null }]);
    expect((await detail()).look).toBeNull();
    const res = await previewToken({ shop_id: SHOP_A, theme_id: ID });
    expect(res.statusCode).toBe(422);
    expect(res.json().message).toBe(MESSAGES_THEMES.unreadable);
  });
});
