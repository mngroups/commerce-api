// Seeds the Omza showcase shop (slug "demo", is_demo) with a catalog and a published storefront.
// Usage: pnpm seed:showcase  (idempotent: safe to run again)
import { createDb } from "../src/db/client.js";
import { loadEnv } from "../src/env.js";
import { seedShowcase } from "./seed-showcase-lib.js";

const env = loadEnv();
const { db, close } = createDb(env.DATABASE_URL, 1);
try {
  const { created } = await seedShowcase(db);
  console.log(created.length ? `Dibuat: ${created.join(", ")}` : "Toko contoh sudah lengkap");
} finally {
  await close();
}
