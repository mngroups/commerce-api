import { sql } from "drizzle-orm";
import { createTestDb } from "../../../__tests__/db.js";
import type { Db } from "../../../db/client.js";
import { SHOP_DELETE_ORDER, SHOP_MUST_BE_EMPTY } from "../delete.js";

let t: Awaited<ReturnType<typeof createTestDb>>;

beforeEach(async () => {
  t = await createTestDb();
});
afterEach(() => t.close());

/** Columns that name a shop but do not make the row the shop's own. */
const NOT_OWNED = [
  // The marketplace's id of the shop, not ours. The table is covered by its own `shop_id`.
  "channel_connections.external_shop_id",
  // The buyer's row: a delete clears the link and keeps the row.
  "buyer_businesses.linked_shop_id",
];
const DECIDED: readonly string[] = [...SHOP_DELETE_ORDER, ...SHOP_MUST_BE_EMPTY];

async function column(db: Db, query: ReturnType<typeof sql>): Promise<string[]> {
  const res = (await db.execute(query)) as unknown as { rows: { name: string }[] };
  return res.rows.map((r) => r.name);
}

/** Every base table with a column that names a shop. */
async function shopTables(db: Db): Promise<string[]> {
  const columns = await column(
    db,
    sql`select c.table_name || '.' || c.column_name as name
          from information_schema.columns c
          join information_schema.tables t using (table_schema, table_name)
         where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
           and c.column_name like '%shop_id'`
  );
  return [
    ...new Set(columns.filter((c) => !NOT_OWNED.includes(c)).map((c) => c.split(".")[0] as string)),
  ].sort();
}

describe("tables of a shop", () => {
  it("covers every shop table", async () => {
    expect(await shopTables(t.db)).toEqual([...DECIDED].sort());
  });

  it("lists no table twice", () => {
    expect(new Set(DECIDED).size).toBe(DECIDED.length);
  });

  it("a new table with a shop_id and no decision is caught", async () => {
    await t.client.exec("create table gift_payments (id uuid primary key, shop_id uuid not null)");
    const undecided = (await shopTables(t.db)).filter((name) => !DECIDED.includes(name));
    expect(undecided).toEqual(["gift_payments"]);
  });

  it("no table without a shop_id hangs from a shop's rows", async () => {
    const children = await column(
      t.db,
      sql`select distinct conrelid::regclass::text as name from pg_constraint
           where contype = 'f'
             and confrelid::regclass::text in ${["shops", ...DECIDED]}`
    );
    expect(children.filter((name) => !DECIDED.includes(name))).toEqual([]);
  });
});
