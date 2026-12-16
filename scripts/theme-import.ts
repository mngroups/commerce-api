// Adds a custom theme (or a new version of it) from a JSON manifest, for one shop if asked.
// Usage: pnpm theme:import <file.json> [--grant <shop-slug>]
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createDb } from "../src/db/client.js";
import { loadEnv } from "../src/env.js";
import { importTheme } from "../src/features/themes/import.js";

const { values, positionals } = parseArgs({
  options: { grant: { type: "string" } },
  allowPositionals: true,
});
const [file] = positionals;
if (!file) {
  console.error("Pakai: pnpm theme:import <file.json> [--grant <shop-slug>]");
  process.exit(1);
}
const manifest: unknown = JSON.parse(readFileSync(file, "utf8"));
const env = loadEnv();
const { db, close } = createDb(env.DATABASE_URL, 1);
try {
  const r = await importTheme(db, manifest, { actor: "theme:import", grantSlug: values.grant });
  console.log(
    [
      `Tema ${r.id} versi ${r.version} tersimpan`,
      r.granted && `dibuka untuk toko ${values.grant}`,
      `${r.refreshed} toko disegarkan`,
    ]
      .filter(Boolean)
      .join(", ")
  );
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await close();
}
