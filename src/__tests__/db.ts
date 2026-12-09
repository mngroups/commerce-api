import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema/index.js";

let migrated: Promise<File | Blob> | undefined;

/** Migrates once per worker, then hands out copies of that data directory. */
function migratedDump(): Promise<File | Blob> {
  migrated ??= (async () => {
    const client = new PGlite();
    await migrate(drizzle(client, { schema }), {
      migrationsFolder: new URL("../db/migrations", import.meta.url).pathname,
    });
    const dump = await client.dumpDataDir("none");
    await client.close();
    return dump;
  })();
  return migrated;
}

/** An in-process Postgres (PGlite) with the real migrations applied. */
export async function createTestDb(): Promise<{ db: Db; client: PGlite; close(): Promise<void> }> {
  const client = new PGlite({ loadDataDir: await migratedDump() });
  const db = drizzle(client, { schema });
  return { db: db as unknown as Db, client, close: () => client.close() };
}
