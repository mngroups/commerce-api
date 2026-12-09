// Seeds "Toko Contoh" (the dev issuer's org) with categories, products, stock and a voucher.
// Usage: pnpm seed:demo  (idempotent: safe to run again)
import { createDb } from "../src/db/client.js";
import { loadEnv } from "../src/env.js";
import { seedDemo } from "./seed-demo-lib.js";

const env = loadEnv();
const { db, close } = createDb(env.DATABASE_URL, 1);
try {
  const { created } = await seedDemo(db);
  console.log(created.length ? `Dibuat: ${created.join(", ")}` : "Data demo sudah lengkap");
} finally {
  await close();
}
