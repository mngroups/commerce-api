// Seeds the Omza showcase shop (slug "demo", is_demo) with a catalog and a published storefront.
// Usage: pnpm seed:showcase            creates what is missing (safe to run again)
//        pnpm seed:showcase --refresh  also uploads the photos and republishes the demo's look
import { presignerFromEnv } from "../src/app.js";
import { createDb } from "../src/db/client.js";
import { loadEnv } from "../src/env.js";
import { seedShowcase, uploader } from "./seed-showcase-lib.js";

const refresh = process.argv.includes("--refresh");
const env = loadEnv();
const { db, close } = createDb(env.DATABASE_URL, 1);
try {
  const { created } = await seedShowcase(db, { refresh, upload: uploader(presignerFromEnv(env)) });
  console.log(created.length ? `Dibuat: ${created.join(", ")}` : "Toko contoh sudah lengkap");
  if (refresh) console.log("Tampilan toko contoh diterbitkan ulang");
} finally {
  await close();
}
