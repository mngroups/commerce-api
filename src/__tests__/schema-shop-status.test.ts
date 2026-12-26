import { rmSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { MIGRATIONS, migrationsBefore } from "./migrations.js";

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
