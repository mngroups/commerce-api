import { readFile } from "node:fs/promises";
import { storefrontConfigSchema } from "@mono/commerce";
import { eq, sql } from "drizzle-orm";
import { seedShop } from "../../../__tests__/fixtures.js";
import { setupApp } from "../../../__tests__/harness.js";
import { SHOP_A, SHOP_B } from "../../../__tests__/helpers.js";
import { storefrontConfigs } from "../../../db/schema/index.js";
import { defaultFor } from "../service.js";

const h = setupApp({});
const MIGRATION = new URL("../../../db/migrations/0028_all_sections_drafts.sql", import.meta.url);
const migrate = async () => h().db.execute(sql.raw(await readFile(MIGRATION, "utf8")));

/** A draft as it was when only these sections came by default. */
const draftOf = (...ids: string[]) => {
  const c = defaultFor("Toko");
  return { ...c, home: { sections: c.home.sections.filter((s) => ids.includes(s.id)) } };
};
const save = async (shopId: string, draft: ReturnType<typeof draftOf>) => {
  await seedShop(h().db, shopId);
  await h()
    .db.insert(storefrontConfigs)
    .values({ shopId, draft, published: draft, updatedBy: "t" });
};
const row = async (shopId: string) =>
  (await h().db.select().from(storefrontConfigs).where(eq(storefrontConfigs.shopId, shopId)))[0]!;

describe("migration 0028: drafts with only the old default sections", () => {
  it("get every section, around the two they keep", async () => {
    const old = draftOf("hero", "new-arrivals");
    old.home.sections[0]!.model = "minimal" as never;
    await save(SHOP_A, old);
    await migrate();
    const { draft, published } = await row(SHOP_A);
    expect(storefrontConfigSchema.parse(draft)).toEqual(draft);
    const expected = defaultFor("Toko").home.sections;
    expect(draft.home.sections).toEqual([old.home.sections[0], ...expected.slice(1)]);
    expect(draft.theme).toEqual(old.theme);
    // What buyers see does not change.
    expect(published).toEqual(old);
    await migrate();
    expect((await row(SHOP_A)).draft).toEqual(draft);
  });

  it("leaves a homepage the seller arranged alone", async () => {
    const own = draftOf("hero", "new-arrivals", "contact");
    const fewer = draftOf("hero");
    await save(SHOP_A, own);
    await save(SHOP_B, fewer);
    await migrate();
    expect((await row(SHOP_A)).draft).toEqual(own);
    expect((await row(SHOP_B)).draft).toEqual(fewer);
  });
});
