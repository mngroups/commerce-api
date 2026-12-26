import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";

const MIGRATIONS = join(import.meta.dirname, "../db/migrations");

/** A copy of the migrations whose journal stops before entry `idx`: the database as it was. */
function migrationsBefore(idx: number): string {
  const dir = mkdtempSync(join(tmpdir(), "migrations-"));
  cpSync(MIGRATIONS, dir, { recursive: true });
  const journal = JSON.parse(readFileSync(join(dir, "meta/_journal.json"), "utf8"));
  journal.entries = journal.entries.filter((e: { idx: number }) => e.idx < idx);
  writeFileSync(join(dir, "meta/_journal.json"), JSON.stringify(journal));
  return dir;
}

describe("shop suspension backfill", () => {
  it("marks already suspended shops overdue and records it; active shops are untouched", async () => {
    const client = new PGlite();
    const db = drizzle(client);
    const old = migrationsBefore(59);
    try {
      await migrate(db, { migrationsFolder: old });
      await client.exec(`
        insert into shops (id, org_id, slug, name, status) values
          ('00000000-0000-4000-8000-00000000000a', gen_random_uuid(), 'a', 'A', 'suspended'),
          ('00000000-0000-4000-8000-00000000000b', gen_random_uuid(), 'b', 'B', 'active');
      `);
      await migrate(db, { migrationsFolder: MIGRATIONS });
      const shops = await client.query(
        "select slug, suspended_reason, suspended_at is not null as at from shops order by slug"
      );
      expect(shops.rows).toEqual([
        { slug: "a", suspended_reason: "overdue", at: true },
        { slug: "b", suspended_reason: null, at: false },
      ]);
      const events = await client.query(
        "select shop_id, status, reason, actor_user_id from shop_status_events"
      );
      expect(events.rows).toEqual([
        {
          shop_id: "00000000-0000-4000-8000-00000000000a",
          status: "suspended",
          reason: "overdue",
          actor_user_id: null,
        },
      ]);
    } finally {
      await client.close();
      rmSync(old, { recursive: true, force: true });
    }
  }, 120_000);
});
